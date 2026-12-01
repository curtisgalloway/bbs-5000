// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The attempt state machine: at most one Managed Agents session per board
 * attempt, however many times the board (or a replay) asks.
 *
 *   RESERVED ──CAS──▶ CREATING ──create ok──▶ PROMPTED
 *                        │  └──definite error──▶ FAILED
 *                        └──timeout / 5xx / crash──▶ AMBIGUOUS
 *   AMBIGUOUS ──found by metadata──▶ PROMPTED
 *   AMBIGUOUS ──not found on 2 checks, 60 s apart──▶ FAILED_UNCONFIRMED
 *
 * Rules:
 * - The row moves to CREATING in a synchronous transaction before the first
 *   await on the provider, so a concurrent duplicate request sees CREATING
 *   and returns without creating.
 * - A create is attempted once per attempt, ever. After an ambiguous result
 *   the receiver only looks the session up; it never creates again. The
 *   board's own retry policy (a new attempt id) covers real failures.
 * - The prompt travels in the create call, so a created session is always
 *   prompted. There is no STARTED-but-not-PROMPTED state to recover.
 * - Status reports to the board are diagnostic. They are retried a few times
 *   and never change what the receiver does.
 *
 * All storage goes through `core`'s synchronous `Sql`, so the same code runs
 * on node:sqlite in tests and on Durable Object SQLite in the Worker.
 */

import type { Sql } from "@bbs-5000/core";
import { ProviderError, type HandleConfig, type SessionProvider } from "./provider.ts";
import { verify, type HeaderReader } from "./signature.ts";
import { parseStartRequest, wakePrompt } from "./start-request.ts";

export type AttemptState =
  | "RESERVED"
  | "CREATING"
  | "PROMPTED"
  | "AMBIGUOUS"
  | "FAILED_UNCONFIRMED"
  | "FAILED";

export interface AttemptRow {
  attempt_id: string;
  handle: string;
  doorbell_id: string | null;
  execution_id: string;
  state: AttemptState;
  session_id: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  create_started_at: number | null;
  next_check_at: number | null;
  checks_done: number;
  check_errors: number;
  reported_state: string | null;
  report_failures: number;
  next_report_at: number | null;
}

export interface StatusReport {
  attempt_id: string;
  handle: string;
  state: AttemptState;
  execution_id: string;
  session_id: string | null;
  error: string | null;
}

export interface StatusReporter {
  /** Returns true when the board accepted the report. Must not throw. */
  report(report: StatusReport): Promise<boolean>;
}

export interface ReceiverOptions {
  sql: Sql;
  provider: SessionProvider;
  reporter: StatusReporter;
  handles: Record<string, HandleConfig>;
  startSecret: string;
  now: () => number;
  newExecutionId: () => string;
  /** Ask the host to call `tick()` at this time (epoch ms). */
  setAlarm?: (atMs: number) => void | Promise<void>;
}

export interface HttpResult {
  status: number;
  body: Record<string, unknown>;
}

export interface StartOutcome extends HttpResult {
  /**
   * The create, still running. A Durable Object keeps running while it has
   * work, but correctness does not depend on that: if the instance dies, the
   * alarm armed before the create finds the CREATING row and reconciles it.
   */
  work?: Promise<void>;
}

export const RECONCILE_INTERVAL_MS = 60_000;
export const RECONCILE_CHECKS = 2;
export const MAX_CHECK_ERRORS = 5;
export const MAX_REPORT_FAILURES = 5;
/** A CREATING row this old, with no create in flight here, is a crash. */
export const CREATING_STALE_MS = 45_000;
/** Lookups start this far before the create began, for clock skew. */
export const LOOKUP_SKEW_MS = 120_000;
/**
 * Finished rows are the only guard against a second create for a re-sent
 * attempt id, so they are kept for a year (a few hundred bytes each, at most
 * a few wakes an hour).
 */
export const RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS receiver_attempts (
  attempt_id TEXT PRIMARY KEY,
  handle TEXT NOT NULL,
  doorbell_id TEXT,
  execution_id TEXT NOT NULL,
  state TEXT NOT NULL,
  session_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  create_started_at INTEGER,
  next_check_at INTEGER,
  checks_done INTEGER NOT NULL DEFAULT 0,
  check_errors INTEGER NOT NULL DEFAULT 0,
  reported_state TEXT,
  report_failures INTEGER NOT NULL DEFAULT 0,
  next_report_at INTEGER
)`;

const TERMINAL: ReadonlySet<AttemptState> = new Set(["PROMPTED", "FAILED_UNCONFIRMED", "FAILED"]);

function publicView(row: AttemptRow): Record<string, unknown> {
  return {
    attempt_id: row.attempt_id,
    state: row.state,
    session_id: row.session_id,
    ...(row.error !== null ? { error: row.error } : {}),
  };
}

export class Receiver {
  readonly #o: ReceiverOptions;
  /** Creates running in this instance; anything else in CREATING is a crash. */
  readonly #inFlight = new Set<string>();
  /** Reports being sent now, so an alarm and a create tail don't both send one. */
  readonly #reporting = new Set<string>();

  constructor(opts: ReceiverOptions) {
    this.#o = opts;
    opts.sql.exec(SCHEMA);
  }

  get(attemptId: string): AttemptRow | undefined {
    return this.#o.sql.one<AttemptRow>(
      "SELECT * FROM receiver_attempts WHERE attempt_id = ?",
      attemptId,
    );
  }

  /** Handle a start POST. Nothing is written unless the signature checks out. */
  async handleStart(headers: HeaderReader, body: Uint8Array): Promise<StartOutcome> {
    const v = await verify(this.#o.startSecret, "start", headers, body, this.#o.now());
    if (!v.ok) return { status: 401, body: { error: `unauthorized: ${v.reason}` } };
    const parsed = parseStartRequest(body);
    if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
    const req = parsed.request;
    if (req.handle !== v.handle) return { status: 400, body: { error: "handle mismatch" } };
    const config = this.#o.handles[req.handle];
    if (!config) return { status: 404, body: { error: "handle not configured" } };

    // From here to the provider call everything is synchronous, so a
    // duplicate request cannot interleave between the check and the CAS.
    const now = this.#o.now();
    const claimed = this.#o.sql.transaction(() => {
      const existing = this.get(req.attempt_id);
      if (existing) return { fresh: false as const, row: existing };
      this.#o.sql.exec(
        `INSERT INTO receiver_attempts
           (attempt_id, handle, doorbell_id, execution_id, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'RESERVED', ?, ?)`,
        req.attempt_id,
        req.handle,
        req.doorbell_id ?? null,
        this.#o.newExecutionId(),
        now,
        now,
      );
      this.#o.sql.exec(
        `UPDATE receiver_attempts
            SET state = 'CREATING', create_started_at = ?, updated_at = ?
          WHERE attempt_id = ? AND state = 'RESERVED'`,
        now,
        now,
        req.attempt_id,
      );
      return { fresh: true as const, row: this.get(req.attempt_id)! };
    });

    if (!claimed.fresh) {
      if (claimed.row.handle !== req.handle) {
        return { status: 409, body: { error: "attempt belongs to another handle" } };
      }
      return { status: 200, body: publicView(claimed.row) };
    }

    this.#inFlight.add(req.attempt_id);
    // Persist the crash-recovery wake before any provider side effect. The
    // in-memory set prevents duplicate creates while the storage await yields.
    try {
      await this.#o.setAlarm?.(this.nextWakeAt()!);
    } catch (error) {
      this.#inFlight.delete(req.attempt_id);
      throw error;
    }
    const work = this.#create(claimed.row, config).finally(() => {
      this.#inFlight.delete(req.attempt_id);
    });
    return { status: 202, body: publicView(claimed.row), work };
  }

  async #create(row: AttemptRow, config: HandleConfig): Promise<void> {
    const metadata: Record<string, string> = {
      bbs_attempt_id: row.attempt_id,
      bbs_execution_id: row.execution_id,
      bbs_handle: row.handle,
    };
    if (row.doorbell_id !== null) metadata["bbs_doorbell_id"] = row.doorbell_id;
    try {
      const { session_id } = await this.#o.provider.createSession({
        config,
        title: `BBS-5000 wake: ${row.handle}`,
        metadata,
        prompt: wakePrompt(row.attempt_id, row.execution_id),
      });
      this.#transition(row.attempt_id, "CREATING", "PROMPTED", { session_id });
    } catch (err) {
      const pe = err instanceof ProviderError ? err : new ProviderError("ambiguous", String(err));
      if (pe.kind === "definite") {
        this.#transition(row.attempt_id, "CREATING", "FAILED", { error: pe.message });
      } else {
        this.#toAmbiguous(row.attempt_id, pe.message);
      }
    }
    await this.#reportPending(row.attempt_id);
    await this.#armAlarm();
  }

  /** `checkAt` defaults to one reconcile interval from now. */
  #toAmbiguous(attemptId: string, error: string, checkAt?: number): void {
    const now = this.#o.now();
    this.#o.sql.exec(
      `UPDATE receiver_attempts
          SET state = 'AMBIGUOUS', error = ?, next_check_at = ?, updated_at = ?,
              report_failures = 0, next_report_at = NULL
        WHERE attempt_id = ? AND state = 'CREATING'`,
      error,
      checkAt ?? now + RECONCILE_INTERVAL_MS,
      now,
      attemptId,
    );
  }

  /** Compare-and-set; returns false if the row was not in `from`. */
  #transition(
    attemptId: string,
    from: AttemptState,
    to: AttemptState,
    fields: { session_id?: string; error?: string },
  ): boolean {
    return this.#o.sql.transaction(() => {
      const row = this.get(attemptId);
      if (!row || row.state !== from) return false;
      this.#o.sql.exec(
        `UPDATE receiver_attempts
            SET state = ?, session_id = COALESCE(?, session_id), error = COALESCE(?, error),
                next_check_at = NULL, updated_at = ?, report_failures = 0, next_report_at = NULL
          WHERE attempt_id = ?`,
        to,
        fields.session_id ?? null,
        fields.error ?? null,
        this.#o.now(),
        attemptId,
      );
      return true;
    });
  }

  /**
   * Alarm handler: demote CREATING rows whose create is not running here and
   * has gone stale, reconcile due AMBIGUOUS rows, retry unsent reports, and
   * prune old rows.
   */
  async tick(): Promise<void> {
    const now = this.#o.now();
    this.#demoteCreating(false);
    await this.#sweepDue(now);
  }

  /**
   * Call once when the host starts, before serving requests: every CREATING
   * row belongs to a dead instance. Uses storage only, so it is
   * safe inside a Durable Object's blockConcurrencyWhile; await the recovery
   * alarm persistence before opening the gate. The lookups and
   * reports it makes due run from the next alarm.
   */
  async recover(): Promise<void> {
    this.#demoteCreating(true);
    await this.#armAlarm();
  }

  #demoteCreating(afterRestart: boolean): void {
    const now = this.#o.now();
    for (const row of this.#o.sql.all<AttemptRow>(
      "SELECT * FROM receiver_attempts WHERE state = 'CREATING'",
    )) {
      if (this.#inFlight.has(row.attempt_id)) continue;
      const stale = (row.create_started_at ?? 0) + CREATING_STALE_MS <= now;
      if (afterRestart || stale) {
        // First lookup one interval after the create began, so a session
        // made just before the crash has time to show up in the list.
        const checkAt = Math.max(now, (row.create_started_at ?? now) + RECONCILE_INTERVAL_MS);
        this.#toAmbiguous(row.attempt_id, "receiver restarted during create", checkAt);
      }
    }
  }

  async #sweepDue(now: number): Promise<void> {
    // RESERVED rows only exist inside the start transaction; one left behind
    // never reached the provider, so it can fail definitely.
    for (const row of this.#o.sql.all<AttemptRow>(
      "SELECT * FROM receiver_attempts WHERE state = 'RESERVED'",
    )) {
      this.#transition(row.attempt_id, "RESERVED", "FAILED", { error: "never started" });
    }
    for (const row of this.#o.sql.all<AttemptRow>(
      "SELECT * FROM receiver_attempts WHERE state = 'AMBIGUOUS' AND next_check_at <= ?",
      now,
    )) {
      await this.#reconcile(row);
    }
    for (const row of this.#o.sql.all<AttemptRow>(
      `SELECT * FROM receiver_attempts
        WHERE (reported_state IS NULL OR reported_state <> state)
          AND state <> 'CREATING' AND report_failures < ?
          AND (next_report_at IS NULL OR next_report_at <= ?)`,
      MAX_REPORT_FAILURES,
      now,
    )) {
      await this.#reportPending(row.attempt_id);
    }
    this.#o.sql.exec(
      "DELETE FROM receiver_attempts WHERE updated_at < ? AND state IN ('PROMPTED','FAILED','FAILED_UNCONFIRMED')",
      now - RETENTION_MS,
    );
    await this.#armAlarm();
  }

  async #reconcile(row: AttemptRow): Promise<void> {
    const config = this.#o.handles[row.handle];
    let found: string | null = null;
    let lookupError: string | null = null;
    if (!config) {
      lookupError = "handle no longer configured";
    } else {
      try {
        found = await this.#o.provider.findSessionByAttempt({
          config,
          attempt_id: row.attempt_id,
          created_after_ms: (row.create_started_at ?? row.created_at) - LOOKUP_SKEW_MS,
        });
      } catch (err) {
        lookupError = err instanceof Error ? err.message : String(err);
      }
    }
    const now = this.#o.now();
    if (found !== null) {
      this.#transition(row.attempt_id, "AMBIGUOUS", "PROMPTED", { session_id: found });
    } else if (lookupError !== null) {
      const errors = row.check_errors + 1;
      if (errors >= MAX_CHECK_ERRORS) {
        this.#transition(row.attempt_id, "AMBIGUOUS", "FAILED_UNCONFIRMED", {
          error: `lookup failed: ${lookupError}`,
        });
      } else {
        this.#o.sql.exec(
          `UPDATE receiver_attempts SET check_errors = ?, next_check_at = ?, updated_at = ?
            WHERE attempt_id = ? AND state = 'AMBIGUOUS'`,
          errors,
          now + RECONCILE_INTERVAL_MS,
          now,
          row.attempt_id,
        );
      }
    } else {
      const checks = row.checks_done + 1;
      if (checks >= RECONCILE_CHECKS) {
        this.#transition(row.attempt_id, "AMBIGUOUS", "FAILED_UNCONFIRMED", {
          error: "no session found for attempt",
        });
      } else {
        this.#o.sql.exec(
          `UPDATE receiver_attempts SET checks_done = ?, next_check_at = ?, updated_at = ?
            WHERE attempt_id = ? AND state = 'AMBIGUOUS'`,
          checks,
          now + RECONCILE_INTERVAL_MS,
          now,
          row.attempt_id,
        );
      }
    }
    await this.#reportPending(row.attempt_id);
  }

  async #reportPending(attemptId: string): Promise<void> {
    if (this.#reporting.has(attemptId)) return;
    const row = this.get(attemptId);
    if (!row || row.state === "CREATING" || row.reported_state === row.state) return;
    if (row.report_failures >= MAX_REPORT_FAILURES) return;
    this.#reporting.add(attemptId);
    let ok = false;
    try {
      ok = await this.#o.reporter.report({
        attempt_id: row.attempt_id,
        handle: row.handle,
        state: row.state,
        execution_id: row.execution_id,
        session_id: row.session_id,
        error: row.error,
      });
    } catch {
      ok = false;
    } finally {
      this.#reporting.delete(attemptId);
    }
    // Only record against the state that was reported; a newer state gets
    // its own report.
    if (ok) {
      this.#o.sql.exec(
        `UPDATE receiver_attempts SET reported_state = ?, report_failures = 0, next_report_at = NULL
          WHERE attempt_id = ? AND state = ?`,
        row.state,
        attemptId,
        row.state,
      );
    } else {
      this.#o.sql.exec(
        `UPDATE receiver_attempts
            SET report_failures = report_failures + 1, next_report_at = ?
          WHERE attempt_id = ? AND state = ?`,
        this.#o.now() + RECONCILE_INTERVAL_MS,
        attemptId,
        row.state,
      );
    }
  }

  /** The next time `tick()` has something to do, or undefined. */
  nextWakeAt(): number | undefined {
    const now = this.#o.now();
    const times: number[] = [];
    const due = this.#o.sql.one<{ t: number | null }>(
      "SELECT MIN(next_check_at) AS t FROM receiver_attempts WHERE state = 'AMBIGUOUS'",
    );
    if (due?.t != null) times.push(due.t);
    // Keep a crash-recovery alarm even while create is in flight. If it fires
    // early, move it forward instead of scheduling an immediate hot loop.
    for (const row of this.#o.sql.all<{ attempt_id: string; create_started_at: number | null }>(
      "SELECT attempt_id, create_started_at FROM receiver_attempts WHERE state = 'CREATING'",
    )) {
      times.push(this.#inFlight.has(row.attempt_id)
        ? Math.max(now + CREATING_STALE_MS, (row.create_started_at ?? now) + CREATING_STALE_MS)
        : (row.create_started_at ?? now) + CREATING_STALE_MS);
    }
    const unreported = this.#o.sql.one<{ t: number | null; n: number }>(
      `SELECT MIN(COALESCE(next_report_at, ?)) AS t, COUNT(*) AS n FROM receiver_attempts
        WHERE (reported_state IS NULL OR reported_state <> state)
          AND state <> 'CREATING' AND report_failures < ?`,
      now,
      MAX_REPORT_FAILURES,
    );
    if ((unreported?.n ?? 0) > 0 && unreported?.t != null) times.push(unreported.t);
    return times.length ? Math.max(now, Math.min(...times)) : undefined;
  }

  async #armAlarm(): Promise<void> {
    const at = this.nextWakeAt();
    if (at !== undefined) await this.#o.setAlarm?.(at);
  }

  /** True when the row will not change again (used by tests and status reads). */
  static isTerminal(state: AttemptState): boolean {
    return TERMINAL.has(state);
  }
}
