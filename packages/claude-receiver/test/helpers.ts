// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { NodeSqliteSql } from "@bbs-5000/core/node-sqlite";
import {
  ProviderError,
  Receiver,
  signedHeaders,
  type CreateSessionInput,
  type FindSessionInput,
  type HandleConfig,
  type SessionProvider,
  type StatusReport,
  type StatusReporter,
} from "../src/index.ts";

export const SECRET = "test-start-secret";
export const T0 = 1_800_000_000_000;

export const CONFIG: HandleConfig = {
  agent: "agent_test",
  environment_id: "env_test",
  vault_ids: ["vlt_test"],
  budget_cents: 50,
};

type CreateBehavior =
  | { kind: "ok" }
  | { kind: "definite" }
  | { kind: "ambiguous"; actuallyCreated: boolean }
  | { kind: "hang" };

/** A fake Managed Agents: records every create and keeps the sessions it made. */
export class FakeProvider implements SessionProvider {
  creates: CreateSessionInput[] = [];
  finds: FindSessionInput[] = [];
  sessions = new Map<string, { metadata: Record<string, string>; created_at: number }>();
  /** The fake's own clock for session creation times. */
  now: () => number = () => T0;
  next: CreateBehavior = { kind: "ok" };
  findFails = false;
  #gate: Promise<void> | undefined;
  #open: (() => void) | undefined;

  /** Hold every create until `release()`. */
  hold(): void {
    this.#gate = new Promise((r) => (this.#open = r));
  }
  release(): void {
    this.#open?.();
    this.#gate = undefined;
  }

  async createSession(input: CreateSessionInput): Promise<{ session_id: string }> {
    this.creates.push(input);
    const behavior = this.next;
    if (this.#gate) await this.#gate;
    if (behavior.kind === "hang") return new Promise(() => {});
    if (behavior.kind === "definite") throw new ProviderError("definite", "HTTP 400");
    const id = `sesn_${this.creates.length}`;
    if (behavior.kind === "ambiguous") {
      if (behavior.actuallyCreated) this.sessions.set(id, { metadata: input.metadata, created_at: this.now() });
      throw new ProviderError("ambiguous", "timeout");
    }
    this.sessions.set(id, { metadata: input.metadata, created_at: this.now() });
    return { session_id: id };
  }

  async findSessionByAttempt(input: FindSessionInput): Promise<string | null> {
    this.finds.push(input);
    if (this.findFails) throw new Error("list failed");
    // Like the real list: only sessions created inside the window are seen.
    for (const [id, s] of this.sessions) {
      if (s.created_at < input.created_after_ms) continue;
      if (s.metadata["bbs_attempt_id"] === input.attempt_id) return id;
    }
    return null;
  }
}

export class FakeReporter implements StatusReporter {
  reports: StatusReport[] = [];
  fail = false;
  async report(r: StatusReport): Promise<boolean> {
    if (this.fail) return false;
    this.reports.push(r);
    return true;
  }
}

export class Clock {
  t = T0;
  now = (): number => this.t;
  advance(ms: number): void {
    this.t += ms;
  }
}

export function makeReceiver(
  opts: { sql?: NodeSqliteSql; provider?: FakeProvider; clock?: Clock; reporter?: FakeReporter; setAlarm?: (at: number) => void | Promise<void> } = {},
) {
  const sql = opts.sql ?? new NodeSqliteSql();
  const clock = opts.clock ?? new Clock();
  const provider = opts.provider ?? new FakeProvider();
  provider.now = clock.now;
  const reporter = opts.reporter ?? new FakeReporter();
  let n = 0;
  const alarms: number[] = [];
  const receiver = new Receiver({
    sql,
    provider,
    reporter,
    handles: { coordinator: CONFIG },
    startSecret: SECRET,
    now: clock.now,
    newExecutionId: () => `exe_${++n}`,
    setAlarm: (at) => { alarms.push(at); return opts.setAlarm?.(at); },
  });
  return { sql, provider, clock, reporter, receiver, alarms };
}

export function body(fields: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(fields));
}

export function startBody(attemptId: string, extra: Record<string, unknown> = {}): Uint8Array {
  return body({ version: 1, attempt_id: attemptId, handle: "coordinator", ...extra });
}

export async function signed(
  b: Uint8Array,
  nowMs: number,
  opts: { secret?: string; handle?: string } = {},
): Promise<Headers> {
  return new Headers(
    await signedHeaders(
      opts.secret ?? SECRET,
      { purpose: "start", handle: opts.handle ?? "coordinator", body: b },
      nowMs,
    ),
  );
}

export function rowCount(sql: NodeSqliteSql): number {
  return sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM receiver_attempts")!.n;
}
