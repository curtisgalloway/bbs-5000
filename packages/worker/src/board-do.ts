// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The Board Durable Object: the only place `core` runs (design §3). One
 * instance, named "board". The Worker calls it by RPC; each method is one
 * synchronous `core` call, so every board write is single-threaded.
 */

import { DurableObject } from "cloudflare:workers";
import { createHash } from "node:crypto";
import {
  Board,
  callToolWithCold,
  DEFAULT_CONFIG,
  exportColdTopics,
  type ColdStore,
  exportAudit,
  type AuditSink,
  validateConfig,
  type AuthResult,
  type CallContext,
  type ErrorCode,
  type OAuthFailure,
  type OAuthTokenParams,
  type OAuthTokenResult,
  type ActResult,
  type RingNotification,
  type Surface,
  type ToolResult,
  type Via,
  type WaitingItem,
  type WaitingViewer,
  waitingFor,
  waitingFrame,
  waitingUpdateFor,
} from "@bbs-5000/core";
import { DoSql } from "./do-sql.ts";
import { decryptMcpEventDelivery, sendMcpEvent, validateMcpEventEncryptionKey, MCP_TEST_EVENT_NAME } from "./mcp-events.ts";
import { deliverInboxEvent } from "./inbox-events.ts";
import type { AlertsAnswer } from "./alert-intake.ts";
import type { DeliverAnswer } from "./github-relay.ts";
import { DISCORD_FETCH_TIMEOUT_MS, runDiscordMirror, type DiscordRunResult } from "./discord-mirror.ts";
import { ZULIP_FETCH_TIMEOUT_MS, runZulipMirror, type ZulipRunResult } from "./zulip-mirror.ts";
import { deliverReceiverStart, receiverConfig, type ReceiverEnv } from "./cloud-receiver.ts";
import { approvalFromEnv } from "./http.ts";
import { R2ColdStore } from "./r2-cold-store.ts";
import { RELAY_BACKOFF_MS, RELAY_POLL_MS, relayConfig, runShoephoneRelay, SHOEPHONE_FETCH_TIMEOUT_MS } from "./shoephone-relay.ts";
import { auditSinkFromEnv, MAX_LEASE_MS, MIN_LEASE_MS, spansFromEnv, type AuditEnv } from "./env.ts";
import {
  ALLOW_TEST_FAULTS,
  anySocketFault,
  CLOSE,
  closeReason,
  MAX_SOCKET_MESSAGE,
  messageBytes,
  parseAdapterMessage,
  socketFaultsFromEnv,
  type SocketAttachment,
  type SocketFaults,
  isWaitingAttachment,
  parseWaitingClientMessage,
  STREAM_HEADER,
  STREAM_TAG,
  WAITING_TAG,
  WAITING_VIEWER_HEADER,
  type WaitingSocketAttachment,
} from "./ws-protocol.ts";
import type { LinkInfo } from "./events-stream.ts";

/** Internal headers the Worker sets when it forwards an authenticated `/ws` upgrade. */
export const WS_HANDLE_HEADER = "x-bbs-ws-handle";
export const WS_REQUEST_HEADER = "x-bbs-request-id";
/** SHA-256 of the token the upgrade was authenticated with (M4b, B48). */
export const WS_TOKEN_HASH_HEADER = "x-bbs-ws-token-sha256";

export interface Env extends AuditEnv, ReceiverEnv {
  /** Isolated test deployment only; never enabled by the normal setup command. */
  BBS_MCP_EVENTS_TEST?: string;
  /** Opt-in inbox wake transport; explicit-ack handles are enabled separately by a human admin. */
  BBS_MCP_INBOX_EVENTS?: string;
  BBS_CLOUD_CLAIM_DEADLINE_MS?: string;
  BBS_CLOUD_LEASE_MS?: string;
  BBS_CLOUD_HARD_CAP_MS?: string;
  BBS_CLOUD_RETRY_FIRST_MS?: string;
  BBS_CLOUD_RETRY_SECOND_MS?: string;
  /** Base64 AES-256 key, stored as a deployment secret. */
  BBS_MCP_EVENTS_KEY?: string;
  /** Exact trusted HTTPS callback hostnames, comma separated. No wildcard domains. */
  BBS_MCP_EVENTS_CALLBACK_HOSTS?: string;
  BOARD: DurableObjectNamespace<BoardDO>;
  /** The web view's static files (wrangler.jsonc `assets.binding`); the Worker serves them itself. */
  ASSETS: Fetcher;
  /** Build id `npm run setup` writes into the deploy config; `/health` reports it. Not a secret. */
  BBS_BUILD_ID?: string;
  /** Full commit of the checkout `npm run setup` deployed (`-dirty` after it when tracked files differed); `/health` and `bbs_whoami` report it. Not a secret. */
  BBS_GIT_COMMIT?: string;
  /**
   * `1`: the board requires a passkey's approval for the gated human-only actions
   * (design §12). Written by `npm run setup -- --require-approval`; absent means off.
   * Read once at start; no tool changes it. Not a secret.
   */
  BBS_REQUIRE_APPROVAL?: string;
  /**
   * The alert intake's shared secret (design D16), 32 to 256 UTF-8 bytes; a Worker secret.
   * Unset or of another length, `/alerts/*` is a 404.
   */
  BBS_ALERTS_SECRET?: string;
  /** The topic alerts go to when none matches (default `alerts`); set as a Worker secret so setup keeps it. */
  BBS_ALERTS_DEFAULT_TOPIC?: string;
  /** `1`: a passkey that syncs between devices may approve too (a stopgap; needs `BBS_REQUIRE_APPROVAL`). */
  BBS_APPROVER_ALLOW_SYNCED?: string;
  /** Shoephone approval (design §12 item 18): the daemon's origin and the pinned approver keys (JSON). */
  BBS_SHOEPHONE_ORIGIN?: string;
  BBS_SHOEPHONE_APPROVERS?: string;
  /**
   * The Cloudflare Access service token in front of the Shoephone daemon (design §12 item 19):
   * with both set, the board relays agents' admin requests to the phone. The secret is a Worker secret.
   */
  BBS_SHOEPHONE_ACCESS_ID?: string;
  BBS_SHOEPHONE_ACCESS_SECRET?: string;
  /**
   * The native app's ids (`TEAMID.bundle.id`, comma-separated) that may use the web view's
   * passkeys, served at `/.well-known/apple-app-site-association` on the web host. Not a secret.
   */
  BBS_APPLE_APP_IDS?: string;
  /** Handle of the static local human admin (spec §4.2, Q1). */
  BBS_HUMAN_HANDLE?: string;
  /** SHA-256 (lowercase hex) of the human credential; never the token itself. */
  BBS_HUMAN_TOKEN_SHA256?: string;
  /**
   * Task lease in milliseconds (design §8; default 2 hours). A tunable,
   * read once at start; the e2e suite sets a short one to watch a lease run
   * out through the real alarm.
   */
  BBS_TASK_LEASE_MS?: string;
  /**
   * Lobby rate window and Lobby mute length in milliseconds (design §10;
   * defaults 10 minutes and 1 hour). Tunables read once at start, with the
   * same bounds as the lease; the e2e suite sets short ones to walk a Lobby
   * flood to a kick.
   */
  BBS_LOBBY_WINDOW_MS?: string;
  BBS_LOBBY_MUTE_MS?: string;
  /** Audit export span and hot period in milliseconds (design §13; e2e shortens them). */
  BBS_AUDIT_EXPORT_INTERVAL_MS?: string;
  BBS_AUDIT_HOT_MS?: string;
  /** Doorbell debounce in milliseconds (design §6; default 5 s). The e2e suite sets a short one. */
  BBS_DOORBELL_DEBOUNCE_MS?: string;
  /** Wake budget window in milliseconds and doorbells per window (design §6; 1 hour, 20). */
  BBS_WAKE_BUDGET_WINDOW_MS?: string;
  BBS_WAKE_BUDGET?: string;
  /** Per-role wake budgets (design §6; 60 and 20): a role gets at least `BBS_WAKE_BUDGET`. */
  BBS_WAKE_BUDGET_MODERATOR?: string;
  BBS_WAKE_BUDGET_COORDINATOR?: string;
  /** Test only (e2e): see `parseSocketFaults` in ws-protocol.ts. Never set outside tests. */
  BBS_TEST_SOCKET_FAULTS?: string;
  /** Test only: `1` lets `BBS_TEST_SOCKET_FAULTS` take effect (F, B55); otherwise it is refused. */
  BBS_ALLOW_TEST_FAULTS?: string;
  /**
   * Test only (e2e): `1` lets a client metadata document be fetched from a local
   * port over plain http. Honored only for a request that arrived on a loopback
   * hostname (`loopbackClientsAllowed`), so a deployed board ignores it.
   */
  BBS_TEST_OAUTH_LOOPBACK_CLIENTS?: string;
  /**
   * Topic cold storage (M6b, design §14): the R2 binding archived topics are
   * exported to. Local R2 under `wrangler dev`. Unset: topics stay archived.
   */
  COLD?: R2Bucket;
  /** Archive idle span, notice span, scan interval, cold age and cold retry (e2e shortens them). */
  BBS_ARCHIVE_IDLE_MS?: string;
  BBS_ARCHIVE_NOTICE_MS?: string;
  BBS_ARCHIVE_SCAN_MS?: string;
  BBS_COLD_AFTER_MS?: string;
  BBS_COLD_RETRY_MS?: string;
  /** A replaced refresh token's grace in milliseconds (design §9 step 8; default 60 s). The e2e suite shortens it. */
  BBS_OAUTH_REFRESH_GRACE_MS?: string;
  /** Pairs one refresh token may produce (design §9 step 8; default 5). */
  BBS_OAUTH_REFRESH_MAX_SUCCESSORS?: string;
}

/** After an export run, the next one waits at least this long (no alarm loop). */
const EXPORT_MIN_GAP_MS = 1_000;
/** The key-value storage key of the waiting list's last version and digest (issue #14). */
const WAITING_STORE_KEY = "waiting:version";

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const sha256Bytes = (d: Uint8Array): string => createHash("sha256").update(d).digest("hex");

export class BoardDO extends DurableObject<Env> {
  readonly #board: Board;
  /** The alarm time this instance last set (undefined: not yet known). */
  #armed: number | null | undefined;
  /** Where audit batches go (M6a); null: export off, rows stay in SQLite. */
  readonly #sink: AuditSink | null;
  /** Test-only socket faults (e2e); none in normal use. */
  readonly #faults: SocketFaults;
  /** No export run before this time (set after each run). */
  #exportNotBefore = 0;
  /** Where cold topics go (M6b); null: archived topics stay archived. */
  readonly #cold: ColdStore | null;
  /** No cold export run before this time (set after each run). */
  #coldNotBefore = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Test-only faults take effect only with the explicit dev flag (F, B55).
    const faults = socketFaultsFromEnv(env);
    this.#faults = faults.faults;
    if (faults.refused) console.warn(`BBS_TEST_SOCKET_FAULTS refused: test-only; set ${ALLOW_TEST_FAULTS}=1 only in tests`);
    else if (anySocketFault(this.#faults)) console.warn("BBS_TEST_SOCKET_FAULTS is set: test-only socket faults are on");
    const spans = spansFromEnv(env);
    for (const name of spans.ignored) {
      console.warn(
        name === "BBS_WAKE_BUDGET" || name === "BBS_WAKE_BUDGET_MODERATOR" || name === "BBS_WAKE_BUDGET_COORDINATOR"
          ? `${name} ignored: needs a whole number from 1 to 10000`
          : `${name} ignored: needs an integer from ${MIN_LEASE_MS} to ${MAX_LEASE_MS}`,
      );
    }
    // Overrides that would break the config's own rules (validateConfig) are
    // dropped as a whole, with a warning, rather than failing the board.
    const problem = validateConfig({ ...DEFAULT_CONFIG, ...spans.config });
    if (problem) console.warn(`span overrides ignored: ${problem}`);
    const audit = auditSinkFromEnv(env);
    // Once per start, and only when export was asked for but cannot run.
    if (audit.problem) console.info(audit.problem);
    this.#sink = audit.sink;
    this.#board = new Board({
      sql: new DoSql(ctx.storage),
      now: Date.now,
      sha256,
      sha256Bytes,
      // The waiting list's version outlives hibernation in key-value storage (issue #14).
      waitingStore: {
        load: () => ctx.storage.kv.get<{ digest: string; version: number }>(WAITING_STORE_KEY),
        save: (v) => ctx.storage.kv.put(WAITING_STORE_KEY, v),
      },
      config: problem ? {} : spans.config,
      server: { build: env.BBS_BUILD_ID, commit: env.BBS_GIT_COMMIT },
      approval: approvalFromEnv(env),
      // What only this object knows, for bbs_admin_status (G5): its open
      // adapter sockets (hibernated ones included) and whether a sink is set.
      runtime: {
        openSockets: (handle) => this.#openSockets(handle),
        auditExportConfigured: () => this.#sink !== null,
      },
    });
    this.#cold = env.COLD ? new R2ColdStore(env.COLD) : null;
    const handle = env.BBS_HUMAN_HANDLE?.trim();
    const hash = env.BBS_HUMAN_TOKEN_SHA256?.trim().toLowerCase();
    if (handle && hash) {
      // No-op when already current; creation or rotation is audited by core.
      const r = this.#board.bootstrapHuman(handle, hash);
      if (!r.ok) console.error(`human bootstrap refused: ${r.error.code}`);
    } else {
      console.warn("no human credential configured (BBS_HUMAN_HANDLE, BBS_HUMAN_TOKEN_SHA256)");
    }
    // A waiting-list client's keepalive (issue #14) is answered without waking this object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
    // A rotated or retired credential closes sockets bound to it (B48).
    this.#closeRevokedSockets();
    this.#detachLostSessions();
    // The archive scan timer (M6b): started once per board, audited; it re-arms itself.
    this.#board.ensureArchiveScan();
    // Timers survive restarts in SQLite; make sure the alarm matches them.
    void ctx.blockConcurrencyWhile(() => this.#syncAlarm());
  }

  /**
   * A restart can drop sockets without their close handler (a crash, a deploy).
   * Their sessions would read as wakeable for good, and a connector's would never
   * idle out. Hibernated sockets are still listed, so waking up finds none.
   */
  #detachLostSessions(): void {
    const recorded = this.#board.attachedSessions();
    if (recorded.length === 0) return;
    const held = new Set(this.ctx.getWebSockets().map((ws) => (ws.deserializeAttachment() as { session?: string | null } | null)?.session));
    for (const s of recorded) {
      if (!held.has(s.id)) this.#board.socketsClosed(s.handle, "lost_in_restart", 0, 1006, undefined, s.id);
    }
  }

  /**
   * Keep the one Durable Object alarm at the earliest timer (or none). Only
   * calls storage when the wanted time differs from what this instance last
   * set; a new instance reads the stored alarm first.
   */
  async #syncAlarm(): Promise<void> {
    // Every path that may have changed the board ends here: tell the waiting-list sockets first (issue #14).
    this.#publishWaiting();
    const want = this.#nextAlarm();
    if (this.#armed === undefined) this.#armed = await this.ctx.storage.getAlarm();
    if (want === this.#armed) return;
    if (want === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(want);
    this.#armed = want;
  }

  /** The earliest of the next timer and, with a sink, the next audit export or prune. */
  #nextAlarm(): number | null {
    const ordinary = this.#board.nextTimerDue();
    const events = this.#eventsEnabled() ? this.#board.eventsNextDue() : null;
    const cold = this.#nextColdDue();
    const earliest = (a: number | null, b: number | null): number | null =>
      a === null ? b : b === null ? a : Math.min(a, b);
    const cloud = this.#inboxEventsEnabled() ? this.#board.cloudNextDue("mcp") : null;
    const receiver = receiverConfig(this.env) ? this.#board.cloudNextDue("receiver") : null;
    // The relay's next round is fixed once set, so frequent requests do not keep pushing it back.
    if (relayConfig(this.env) && this.#board.relayOpen().length > 0) this.#relayDue ??= Date.now() + RELAY_POLL_MS;
    else this.#relayDue = null;
    const relay = this.#relayDue;
    // An item that leaves the list only by time passing (an approval's expiry) still reaches the sockets (issue #14).
    const waitingOpen = this.ctx.getWebSockets(WAITING_TAG).some((ws) => ws.readyState === WebSocket.OPEN);
    const waitingDue = waitingOpen ? this.#board.waitingNextExpiry() : null;
    const timer = earliest(earliest(earliest(earliest(ordinary, events), earliest(cloud, receiver)), relay), waitingDue);
    if (!this.#sink) return earliest(timer, cold);
    let exp = this.#board.nextAuditExportDue();
    if (exp !== null) exp = Math.max(exp, this.#exportNotBefore);
    return earliest(earliest(timer, exp), cold);
  }

  /** With a cold store, when the next archived topic goes cold (M6b). */
  #nextColdDue(): number | null {
    if (!this.#cold) return null;
    const due = this.#board.nextColdExportDue();
    return due === null ? null : Math.max(due, this.#coldNotBefore);
  }

  /** Move due archived topics to the cold store (M6b); failures are recorded by core and retried. */
  async #exportCold(): Promise<void> {
    if (!this.#cold) return;
    try {
      const run = await exportColdTopics(this.#board, this.#cold);
      for (const f of run.failed) console.warn(`cold export of #${f.topic} failed: ${f.error}`);
    } catch (err) {
      console.error(`cold export error: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.#coldNotBefore = Date.now() + EXPORT_MIN_GAP_MS;
  }

  /** Write due audit batches through the sink (M6a); failures are recorded by core and retried. */
  async #exportAudit(): Promise<void> {
    if (!this.#sink) return;
    try {
      // Notification work (the export-failure notice) is for M2's doorbells.
      const run = await exportAudit(this.#board, this.#sink);
      if (run.failed) console.warn(`audit export of ${run.failed.first}-${run.failed.last} failed: ${run.failed.error}`);
    } catch (err) {
      console.error(`audit export error: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.#exportNotBefore = Date.now() + EXPORT_MIN_GAP_MS;
  }

  /** The alarm: run the due timers (lease checks, Lobby unmutes), then re-arm for the next one. */
  override async alarm(): Promise<void> {
    // The alarm that fired is spent: treat none as set, so the next one is
    // always written (even for the same time, when timers are left over).
    this.#armed = null;
    this.#runTimersAndRing();
    this.#closeRevokedSockets();
    // Failed sign-in windows that ended are written out here too (B5).
    this.#board.flushAuthWindows();
    // A scan timer dropped after a failed run is started again (M6b).
    this.#board.ensureArchiveScan();
    // Audit export last: it awaits the sink.
    await this.#exportAudit();
    await this.#exportCold();
    await this.#deliverEvents();
    await this.#deliverInboxEvents();
    await this.#deliverReceiverEvents();
    await this.#relayShoephone();
    await this.#syncAlarm();
  }

  /** When the Shoephone relay's next round is due; null when nothing is open (or not yet set in this instance). */
  #relayDue: number | null = null;

  /** Agents' admin requests to and from the person's phone (design §12 item 19); see `shoephone-relay.ts`. */
  async #relayShoephone(): Promise<void> {
    const cfg = relayConfig(this.env);
    if (!cfg) return;
    if (this.#relayDue !== null && this.#relayDue > Date.now()) return;
    this.#relayDue = null;
    try {
      const run = await runShoephoneRelay(cfg, {
        open: () => this.#board.relayOpen(),
        update: (params) => {
          const r = this.#board.relayUpdate(params);
          if (r.ok) this.#sendRings([r]);
          else console.warn(`shoephone relay update refused: ${r.error.code}`);
        },
        approved: async (info) => {
          const r = await this.#board.relayApproved(info);
          if (r.ok) this.#sendRings([r]);
          return r.ok ? { ok: true } : { ok: false, why: r.error.message.slice(0, 120) };
        },
        fetch: (url, init) =>
          fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(SHOEPHONE_FETCH_TIMEOUT_MS) }),
        log: (line) => console.warn(line),
      });
      if (run.refused) this.#relayDue = Date.now() + RELAY_BACKOFF_MS;
    } catch (err) {
      console.error(`shoephone relay error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  #eventsEnabled(): boolean {
    return this.env.BBS_MCP_EVENTS_TEST === "1" && validateMcpEventEncryptionKey(this.env.BBS_MCP_EVENTS_KEY);
  }

  #inboxEventsEnabled(): boolean {
    return this.env.BBS_MCP_INBOX_EVENTS === "1" && validateMcpEventEncryptionKey(this.env.BBS_MCP_EVENTS_KEY);
  }

  async cloudSubscribe(ctx: CallContext, params: Parameters<Board["cloudSubscribe"]>[1]) {
    if (!this.#inboxEventsEnabled()) throw new Error("MCP inbox events are disabled");
    const result = this.#board.cloudSubscribe(ctx, params);
    await this.#syncAlarm();
    return result;
  }

  async cloudUnsubscribe(ctx: CallContext, params: Parameters<Board["cloudUnsubscribe"]>[1]) {
    if (!this.#inboxEventsEnabled()) throw new Error("MCP inbox events are disabled");
    const result = this.#board.cloudUnsubscribe(ctx, params);
    await this.#syncAlarm();
    return result;
  }

  async cloudRegisterReceiver(ctx: CallContext, params: Parameters<Board["cloudRegisterReceiver"]>[1]) {
    const config = receiverConfig(this.env);
    if (!config || !config.handles.has(params.handle)) throw new Error("Cloud receiver is disabled for this handle");
    const result = this.#board.cloudRegisterReceiver(ctx, params);
    await this.#syncAlarm();
    return result;
  }

  async cloudReceiverReport(params: Parameters<Board["cloudReceiverReport"]>[0]) {
    const config = receiverConfig(this.env);
    if (!config || !config.handles.has(params.handle)) throw new Error("Cloud receiver is disabled for this handle");
    // Called by the Worker only after authenticating the purpose-bound HMAC.
    const result = this.#board.cloudReceiverReport(params);
    await this.#syncAlarm();
    return result;
  }

  async #deliverReceiverEvents(): Promise<void> {
    const config = receiverConfig(this.env);
    if (!config) return;
    const claimed = this.#board.cloudClaimDeliveries({ transport: "receiver" });
    await this.#syncAlarm();
    if (!claimed?.ok) return;
    await Promise.all(claimed.value.deliveries.map(async (delivery) => {
      const status = await deliverReceiverStart(delivery, this.env.BBS_MCP_EVENTS_KEY!, config, {
        beforeSend: () => this.#board.cloudSubscriptionAllowed(delivery),
      });
      this.#board.cloudFinishDelivery({ id: delivery.id, attempt: delivery.attempt, status });
    }));
  }

  /** The GitHub relay (design D13): the topic of an unexpired setup link. A read. */
  async githubSetupTopic(state: string): Promise<string | undefined> {
    return this.#board.githubSetupTopic(state);
  }

  /** The GitHub relay: keep the App GitHub handed over. */
  async githubConnect(input: Parameters<Board["githubRelayConnect"]>[0]): Promise<{ ok: boolean; message?: string }> {
    const r = this.#board.githubRelayConnect(input);
    await this.#syncAlarm();
    return r.ok ? { ok: true } : { ok: false, message: r.error.message };
  }

  /** The GitHub relay's webhook secret, for the Worker's signature check; undefined with no App. */
  async githubSecret(): Promise<string | undefined> {
    return this.#board.githubRelaySecret();
  }

  /** The GitHub relay: one delivery whose signature the Worker has checked. */
  async githubDeliver(input: Parameters<Board["githubRelayDeliver"]>[0]): Promise<DeliverAnswer> {
    const r = this.#board.githubRelayDeliver(input);
    if (r.ok && r.auditSeq !== undefined) {
      this.#sendRings([r]);
      await this.#syncAlarm();
    }
    return r.ok
      ? { ok: true, value: r.value as Record<string, unknown> }
      : { ok: false, status: r.error.code === "bad_request" ? 400 : 409, message: r.error.message };
  }

  /** The alert intake (design D16): one authenticated delivery, normalized by the Worker. */
  async alertsDeliver(input: Parameters<Board["alertIntakeDeliver"]>[0]): Promise<AlertsAnswer> {
    const r = this.#board.alertIntakeDeliver(input);
    if (r.ok && r.auditSeq !== undefined) {
      this.#sendRings([r]);
      await this.#syncAlarm();
    }
    return r.ok
      ? { ok: true, value: r.value as unknown as Record<string, unknown> }
      : { ok: false, status: r.error.code === "bad_request" ? 400 : 503, message: r.error.message };
  }

  /** True while a Discord mirror run is sending; the next cron tick then does nothing. */
  #mirroring = false;

  /**
   * The Discord mirror (design D14), run by the Worker's cron trigger once a
   * minute. Idle (mirror off, or nothing new) is one read and no write. A run
   * awaits Discord, and this object takes other calls meanwhile, so a run in
   * progress makes the next tick return at once.
   */
  async mirrorDiscord(): Promise<DiscordRunResult> {
    if (this.#mirroring || !this.#board.discordMirrorDue()) return { status: "idle", posted: 0, skipped: 0 };
    this.#mirroring = true;
    try {
      const result = await runDiscordMirror({
        pending: (limit) => this.#board.discordMirrorPending(limit),
        finish: (input) => {
          const done = this.#board.discordMirrorFinish(input);
          // Cursors did not move: the same posts would go out again. Log the code only.
          if (!done.ok) console.error(`discord-mirror: finish refused: ${done.error.code}`);
        },
        fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(DISCORD_FETCH_TIMEOUT_MS) }),
        sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
        log: (line) => console.log(line),
      });
      // The finish wrote an audit row, which may bring an export forward.
      await this.#syncAlarm();
      return result;
    } finally {
      this.#mirroring = false;
    }
  }

  /** True while a Zulip mirror run is sending; the next cron tick then does nothing. */
  #mirroringZulip = false;

  /** The Zulip mirror (design D15), run like the Discord one: once a minute, one run at a time. */
  async mirrorZulip(): Promise<ZulipRunResult> {
    if (this.#mirroringZulip || !this.#board.zulipMirrorDue()) return { status: "idle", posted: 0, skipped: 0 };
    this.#mirroringZulip = true;
    try {
      const result = await runZulipMirror({
        pending: (limit) => this.#board.zulipMirrorPending(limit),
        finish: (input) => {
          const done = this.#board.zulipMirrorFinish(input);
          if (!done.ok) console.error(`zulip-mirror: finish refused: ${done.error.code}`);
        },
        fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(ZULIP_FETCH_TIMEOUT_MS) }),
        sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
        log: (line) => console.log(line),
      });
      await this.#syncAlarm();
      return result;
    } finally {
      this.#mirroringZulip = false;
    }
  }

  /** Core reserves starts and owns recovery; a successful webhook only records delivery. */
  async #deliverInboxEvents(): Promise<void> {
    if (!this.#inboxEventsEnabled()) return;
    const claimed = this.#board.cloudClaimDeliveries({ transport: "mcp" });
    // This call also advances due recovery deadlines, even when no delivery is returned.
    await this.#syncAlarm();
    if (!claimed?.ok) return;
    await Promise.all(claimed.value.deliveries.map(async (delivery) => {
      const status = await deliverInboxEvent(delivery, this.env.BBS_MCP_EVENTS_KEY!, {
        callbackHosts: this.env.BBS_MCP_EVENTS_CALLBACK_HOSTS,
        beforeSend: () => this.#board.cloudSubscriptionAllowed(delivery),
      });
      this.#board.cloudFinishDelivery({ id: delivery.id, attempt: delivery.attempt, status });
    }));
  }

  #requireEvents(): void {
    if (!this.#eventsEnabled()) throw new Error("MCP Events test is disabled");
  }

  async eventsSubscribe(ctx: CallContext, params: Parameters<Board["eventsSubscribe"]>[1]) {
    this.#requireEvents();
    const result = this.#board.eventsSubscribe(ctx, params);
    await this.#syncAlarm();
    return result;
  }

  async eventsUnsubscribe(ctx: CallContext, params: Parameters<Board["eventsUnsubscribe"]>[1]) {
    this.#requireEvents();
    const result = this.#board.eventsUnsubscribe(ctx, params);
    await this.#syncAlarm();
    return result;
  }

  async eventsTrigger(ctx: CallContext, params: Parameters<Board["eventsTrigger"]>[1]) {
    this.#requireEvents();
    const result = this.#board.eventsTrigger(ctx, params);
    await this.#syncAlarm();
    return result;
  }

  eventsStatus(ctx: CallContext) {
    this.#requireEvents();
    return this.#board.eventsStatus(ctx);
  }

  /** Persistent claims, bounded concurrency, and a fresh authorization check before sending. */
  async #deliverEvents(): Promise<void> {
    if (!this.#eventsEnabled()) return;
    const claimed = this.#board.eventsClaimDeliveries();
    if (!claimed?.ok) return;
    // Persist the claim-lease wakeup before awaiting outbound I/O. A restart
    // or interrupted request must not leave unattended deliveries stranded.
    await this.#syncAlarm();
    await Promise.all(claimed.value.deliveries.map(async (delivery) => {
      let status: "delivered" | "retry" | "failed" = "failed";
      try {
        const target = await decryptMcpEventDelivery(delivery.encryptedDelivery, delivery.subscriptionId, this.env.BBS_MCP_EVENTS_KEY!);
        if (this.#board.eventsSubscriptionAllowed(delivery)) {
          const result = await sendMcpEvent(target, delivery.subscriptionId, {
            eventId: delivery.eventId,
            name: MCP_TEST_EVENT_NAME,
            timestamp: new Date(delivery.createdAt).toISOString(),
            data: { test_id: delivery.testId },
            cursor: null,
          }, {
            callbackHosts: this.env.BBS_MCP_EVENTS_CALLBACK_HOSTS,
            beforeSend: () => this.#board.eventsSubscriptionAllowed(delivery),
          });
          status = result.accepted ? "delivered" : result.retryable ? "retry" : "failed";
        } else status = "retry"; // Core cancels revoked claims; rotation retries with the current ciphertext.
      } catch {
        // Configuration and decryption errors are terminal; never log their inputs.
      }
      this.#board.eventsFinishDelivery({ id: delivery.id, attempt: delivery.attempt, status });
    }));
  }

  /**
   * The alarm's timer step: run the due timers (leases, unmutes, doorbell
   * debounce) and send the doorbells they ring (M2). The only alarm code M2
   * adds, so other alarm work can sit beside it.
   */
  #runTimersAndRing(): void {
    this.#sendRings(this.#board.runDueTimers());
  }

  async authenticate(
    token: string | undefined,
    info: {
      via: Via;
      requestId: string;
      endpoint: string;
      source: string;
      detail?: Record<string, unknown>;
      /** `/mcp` only: also accept a connector's OAuth access token (issue #55). */
      accessToken?: boolean;
      /** `/api/waiting` and its WebSocket only: also accept a person's waiting-list token (issue #14). */
      waitingToken?: boolean;
    },
  ): Promise<AuthResult> {
    const result = this.#board.authenticate(token, info);
    // A refusal can add audit rows (B44), which may bring the row-count export
    // forward; re-arm the alarm for them, as after a tool call. A valid
    // sign-in writes none of its own. The check is cheap when nothing changed.
    if (!result.ok) await this.#syncAlarm();
    return result;
  }

  /** A browser asks for a web sign-in pairing (issue #47); see `Board.webPairStart`. */
  async webPairStart(info: {
    source: string;
    label: string;
    requestId: string;
  }): Promise<ActResult<{ code: string; poll_secret: string; expires_in_ms: number }>> {
    const result = this.#board.webPairStart(info);
    // The call may have armed the prune timer or added audit rows.
    await this.#syncAlarm();
    return result;
  }

  /** The browser polls its pairing, and an approved one makes its session; see `Board.webPairClaim`. */
  async webPairClaim(info: {
    pollSecret: string | undefined;
    source: string;
    requestId: string;
  }): Promise<ActResult<Record<string, unknown>>> {
    const result = this.#board.webPairClaim(info);
    await this.#syncAlarm();
    return result;
  }

  /** A person in a web session asks to register a passkey (issue #54); see `Board.passkeyRegisterStart`. */
  async passkeyRegisterStart(ctx: CallContext, info: { rpId: string; origin: string; source: string; authenticator?: unknown }): Promise<ActResult> {
    const result = this.#board.passkeyRegisterStart(ctx, info);
    // The call may have armed the prune timer or added audit rows.
    await this.#syncAlarm();
    return result;
  }

  /** The browser's registration answer; see `Board.passkeyRegisterFinish`. */
  async passkeyRegisterFinish(
    ctx: CallContext,
    info: { rpId: string; origin: string; credential: unknown; label?: unknown },
  ): Promise<ActResult> {
    const result = await this.#board.passkeyRegisterFinish(ctx, info);
    await this.#syncAlarm();
    return result;
  }

  /** A browser with no session asks to sign in with a passkey; see `Board.passkeySigninStart`. */
  async passkeySigninStart(info: {
    rpId: string;
    origin: string;
    source: string;
    requestId: string;
  }): Promise<ActResult<Record<string, unknown>>> {
    const result = this.#board.passkeySigninStart(info);
    await this.#syncAlarm();
    return result;
  }

  /** The browser's sign-in answer, which makes a web session; see `Board.passkeySigninFinish`. */
  async passkeySigninFinish(info: {
    rpId: string;
    origin: string;
    credential: unknown;
    label: string;
    source: string;
    requestId: string;
  }): Promise<ActResult<Record<string, unknown>>> {
    const result = await this.#board.passkeySigninFinish(info);
    await this.#syncAlarm();
    return result;
  }

  /** A browser opens an approval request (issue #54); see `Board.approvalStart`. */
  async approvalStart(info: {
    approval: string | undefined;
    rpId: string;
    origin: string;
    source: string;
    requestId: string;
  }): Promise<ActResult<Record<string, unknown>>> {
    const result = this.#board.approvalStart(info);
    // A refusal adds an audit row, like a refused sign-in.
    await this.#syncAlarm();
    return result;
  }

  /** The browser's assertion for an approval; see `Board.approvalFinish`. */
  async approvalFinish(info: {
    approval: string | undefined;
    rpId: string;
    origin: string;
    credential: unknown;
    source: string;
    requestId: string;
  }): Promise<ActResult<Record<string, unknown>>> {
    const result = await this.#board.approvalFinish(info);
    await this.#syncAlarm();
    return result;
  }

  /** The Shoephone app's assertion for an approval (item 18); see `Board.approvalShoephone`. */
  async approvalShoephone(info: {
    approval: string | undefined;
    nonce: unknown;
    assertion: unknown;
    source: string;
    requestId: string;
  }): Promise<ActResult<Record<string, unknown>>> {
    const result = await this.#board.approvalShoephone(info);
    await this.#syncAlarm();
    return result;
  }

  /** A person declines an approval request (issue #18); see `Board.approvalDecline`. */
  async approvalDecline(info: {
    approval: string | undefined;
    source: string;
    requestId: string;
  }): Promise<ActResult<Record<string, unknown>>> {
    const result = this.#board.approvalDecline(info);
    await this.#syncAlarm();
    return result;
  }

  /** Resolve a session cookie value to its person; see `Board.authenticateWebSession`. */
  async authenticateWebSession(
    cookie: string,
    info: { requestId: string; endpoint: string; source: string },
  ): Promise<AuthResult> {
    const result = this.#board.authenticateWebSession(cookie, info);
    // A refusal or a renewal adds audit rows, like a refused bearer sign-in.
    await this.#syncAlarm();
    return result;
  }

  /** Whether the board holds a fresh copy of a client's metadata document (issue #55); see `Board.oauthClientFresh`. */
  async oauthClientFresh(clientId: string): Promise<boolean> {
    return this.#board.oauthClientFresh(clientId);
  }

  /** The consent page's first call (issue #55); see `Board.oauthRequest`. */
  async oauthRequest(ctx: CallContext, params: unknown): Promise<ActResult> {
    const result = this.#board.oauthRequest(ctx, params);
    // The call may have armed the prune timer or added audit rows.
    await this.#syncAlarm();
    return result;
  }

  /** The consent page's second call (issue #55); see `Board.oauthDecide`. */
  async oauthDecide(ctx: CallContext, params: unknown): Promise<ActResult> {
    const result = this.#board.oauthDecide(ctx, params);
    await this.#syncAlarm();
    return result;
  }

  /**
   * `POST /oauth/token` (issue #55): authenticate the client (`Board.authenticateOAuthClient`,
   * the one `await`: it verifies a signed assertion), then `Board.oauthToken`, which is synchronous.
   */
  async oauthToken(info: {
    params: OAuthTokenParams;
    resource: string;
    audiences: string[];
    keysRefetched?: boolean;
    source: string;
    requestId: string;
  }): Promise<OAuthTokenResult> {
    const auth = await this.#board.authenticateOAuthClient({
      clientId: info.params.client_id,
      assertionType: info.params.client_assertion_type,
      assertion: info.params.client_assertion,
      audiences: info.audiences,
      endpoint: "/oauth/token",
      keysRefetched: info.keysRefetched,
      source: info.source,
      requestId: info.requestId,
    });
    const result: OAuthTokenResult = auth.ok
      ? this.#board.oauthToken({
          params: info.params,
          resource: info.resource,
          clientAuth: auth.auth,
          source: info.source,
          requestId: info.requestId,
        })
      : auth;
    // A replayed code or refresh token ends its grant here.
    this.#closeRevokedSockets(info.requestId);
    await this.#syncAlarm();
    return result;
  }

  /** `POST /oauth/revoke` (issue #55): authenticate the client, then `Board.oauthRevoke`. */
  async oauthRevoke(info: {
    token: string | undefined;
    clientId: string | undefined;
    clientAssertionType: string | undefined;
    clientAssertion: string | undefined;
    audiences: string[];
    keysRefetched?: boolean;
    source: string;
    requestId: string;
  }): Promise<{ ok: true } | OAuthFailure> {
    const auth = await this.#board.authenticateOAuthClient({
      clientId: info.clientId,
      assertionType: info.clientAssertionType,
      assertion: info.clientAssertion,
      audiences: info.audiences,
      endpoint: "/oauth/revoke",
      keysRefetched: info.keysRefetched,
      source: info.source,
      requestId: info.requestId,
    });
    const result = auth.ok
      ? this.#board.oauthRevoke({
          token: info.token,
          clientId: info.clientId,
          clientAuth: auth.auth,
          source: info.source,
          requestId: info.requestId,
        })
      : auth;
    this.#closeRevokedSockets(info.requestId);
    await this.#syncAlarm();
    return result;
  }

  /** Whether the Worker may fetch a client's key set again, and from where; see `Board.oauthClaimKeyRefetch`. */
  async oauthClaimKeyRefetch(clientId: string, requestId: string): Promise<string | null> {
    const uri = this.#board.oauthClaimKeyRefetch(clientId, requestId);
    await this.#syncAlarm();
    return uri;
  }

  /** Store a key set the Worker fetched; see `Board.oauthStoreKeys`. */
  async oauthStoreKeys(clientId: string, jwks: unknown, requestId: string): Promise<boolean> {
    const stored = this.#board.oauthStoreKeys(clientId, jwks, requestId);
    await this.#syncAlarm();
    return stored;
  }

  /** A raw attachment upload from the Worker's `/api/attachment/upload` (issue #61). */
  async attachmentUpload(ctx: CallContext, file: { filename: string; contentType?: string | undefined; data: Uint8Array }): Promise<ActResult> {
    const result = this.#board.attachmentUpload(ctx, file);
    this.#closeRevokedSockets(ctx.requestId);
    await this.#syncAlarm();
    return result;
  }

  /** A raw attachment download for the Worker's `/api/attachment/download` (issue #61). */
  async attachmentDownload(ctx: CallContext, params: unknown): Promise<ReturnType<Board["attachmentDownload"]>> {
    const result = this.#board.attachmentDownload(ctx, params);
    await this.#syncAlarm();
    return result;
  }

  async callTool(
    ctx: CallContext,
    name: string,
    args: unknown,
    surface: Surface,
  ): Promise<ToolResult> {
    // callTool, except that unarchiving a cold topic reads its object first (M6b).
    const result = await callToolWithCold(this.#board, this.#cold, ctx, name, args, surface);
    if (name === "bbs_join" && !result.isError) this.#closeEndedSessions(ctx.handle);
    // A kick (a Lobby flood's follow-up) or a revoked credential closes the
    // user's sockets in this same request (M4b, B48).
    this.#closeRevokedSockets(ctx.requestId);
    // An action may have added, moved or removed a timer (lease, doorbell).
    await this.#syncAlarm();
    return result;
  }

  /**
   * The Worker forwards an authenticated agent's `/ws` upgrade here (it set
   * WS_HANDLE_HEADER after checking the token and kind). The socket is
   * accepted for hibernation, tagged with the handle, and its facts kept in
   * its attachment; everything else lives in SQLite.
   */
  override async fetch(request: Request): Promise<Response> {
    const viewerHeader = request.headers.get(WAITING_VIEWER_HEADER);
    if (viewerHeader !== null) return this.#acceptWaiting(request, viewerHeader);
    const streamHeader = request.headers.get(STREAM_HEADER);
    if (streamHeader !== null) return this.#acceptStream(request, streamHeader);
    const handle = request.headers.get(WS_HANDLE_HEADER);
    const requestId = request.headers.get(WS_REQUEST_HEADER) ?? crypto.randomUUID();
    const tokenHash = request.headers.get(WS_TOKEN_HASH_HEADER);
    if (!handle || !tokenHash || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("not found", { status: 404 });
    }
    // The Worker's sign-in and this upgrade are two calls: a kick or a
    // revocation between them refuses the socket here (B48).
    const credential = this.#board.socketCredential(handle, tokenHash);
    const opened =
      credential === "ok"
        ? this.#board.socketAct({ handle, via: "ws", requestId }, "socket_open", {})
        : this.#board.refuse({ handle, via: "ws", requestId }, "socket_open", `credential ${credential}`, {
            credential,
          }, "unauthorized");
    if (!opened.ok) return new Response(JSON.stringify({ ok: false, error: opened.error }), { status: 403 });
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, [handle]);
    const attachment: SocketAttachment = this.#faults.noHash.has(handle)
      ? { handle, session: null, openedAt: Date.now() }
      : { handle, session: null, openedAt: Date.now(), tokenHash };
    server.serializeAttachment(attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * An events stream the Worker holds for an authenticated agent (MCP Events
   * push, design §7): an adapter socket in all but its client. It says no
   * `hello` of its own; the upgrade names the session, so a refusal is this
   * answer and no socket opens. One stream per session: a newer one replaces
   * the older, whose client may be long gone. A session its adapter already
   * wakes gets none, or each doorbell would start two turns.
   */
  async #acceptStream(request: Request, header: string): Promise<Response> {
    const handle = request.headers.get(WS_HANDLE_HEADER);
    const requestId = request.headers.get(WS_REQUEST_HEADER) ?? crypto.randomUUID();
    const tokenHash = request.headers.get(WS_TOKEN_HASH_HEADER) ?? undefined;
    const { session, grant, started, relink, have } = JSON.parse(header) as { session: string; grant?: string } & LinkInfo;
    if (!handle || (tokenHash === undefined) === (grant === undefined) || !this.#inboxEventsEnabled()) {
      return new Response("not found", { status: 404 });
    }
    const refusal = (error: { code: string; message: string }) =>
      // 403 ends the subscription; a failure that may pass is 503, and the Worker tries again.
      new Response(JSON.stringify({ ok: false, error }), { status: error.code === "rate_limited" || error.code === "internal" ? 503 : 403 });
    const att: SocketAttachment = {
      handle, session: null, openedAt: Date.now(), stream: true, started,
      ...(tokenHash !== undefined ? { tokenHash } : {}), ...(grant !== undefined ? { grant } : {}),
    };
    const ctx = this.#socketCtx(att, requestId);
    try {
      const credential = this.#credentialOf(att);
      if (credential !== "ok") {
        return refusal(this.refuse(ctx, "socket_open", `credential ${credential}`, { credential, transport: "events" }, "unauthorized"));
      }
      const others = this.ctx.getWebSockets(handle).flatMap((ws) => {
        const a = ws.deserializeAttachment() as SocketAttachment | null;
        return a?.session === session && !a.closedBy && ws.readyState === WebSocket.OPEN ? [{ ws, a }] : [];
      });
      if (others.some(({ a }) => !a.stream)) {
        return refusal(this.refuse(ctx, "socket_open", "this session's adapter already wakes it; no event subscription is needed", {
          transport: "events",
        }, "conflict"));
      }
      if (relink && others.some(({ a }) => (a.started ?? 0) > started)) {
        return refusal(this.refuse(ctx, "socket_open", "a newer subscription for this session replaced this one", { transport: "events" }, "conflict"));
      }
      const opened = this.#board.socketAct(ctx, "socket_open", {});
      if (!opened.ok) return refusal(opened.error);
      const hello = this.#board.socketAct({ ...ctx, session }, "socket_hello", { transport: "events", ...(have !== undefined ? { have } : {}) });
      if (!hello.ok) {
        this.#board.socketAct(ctx, "socket_close", { session: null, code: CLOSE.refused });
        return refusal(hello.error);
      }
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.ctx.acceptWebSocket(server, [handle, STREAM_TAG]);
      server.serializeAttachment({ ...att, session } satisfies SocketAttachment);
      for (const { ws } of others) {
        try {
          ws.close(CLOSE.replaced, "replaced by a newer events stream");
        } catch {
          // Already closed.
        }
      }
      this.#sendRings([hello]);
      return new Response(null, { status: 101, webSocket: client });
    } finally {
      this.#closeRevokedSockets(requestId);
      await this.#syncAlarm();
    }
  }

  /** The caller a socket's calls are made as: its handle, and the grant a connector's stream signed in with. */
  #socketCtx(att: SocketAttachment, requestId: string, session?: string | null): CallContext {
    return {
      handle: att.handle, via: "ws", requestId,
      ...(session != null ? { session } : {}),
      ...(att.grant !== undefined ? { oauthGrant: att.grant } : {}),
    };
  }

  /** Whether what a socket signed in with still holds (B48). */
  #credentialOf(att: SocketAttachment): "ok" | "kicked" | "revoked" {
    return att.grant !== undefined
      ? this.#board.grantCredential(att.handle, att.grant)
      : this.#board.socketCredential(att.handle, att.tokenHash ?? "");
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const raw = ws.deserializeAttachment() as unknown;
    if (isWaitingAttachment(raw)) {
      this.#onWaitingMessage(ws, raw, message);
      return;
    }
    const requestId = crypto.randomUUID();
    try {
      this.#onSocketMessage(ws, message, requestId);
    } finally {
      // Every call ends by applying closings, early returns included
      // (orchestrator review n4).
      this.#closeRevokedSockets(requestId);
      // A session's report may have changed what waits on a person (issue #14).
      this.#publishWaiting();
    }
  }

  #onSocketMessage(ws: WebSocket, message: string | ArrayBuffer, requestId: string): void {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (!att) {
      ws.close(CLOSE.protocol, "no attachment");
      return;
    }
    // A socket the board already closed for its credential takes nothing more.
    if (att.closedBy) return;
    // A socket opened before M4b carries no token hash: refused, so its
    // adapter signs in again (close 4003) and the new socket carries one.
    if (att.tokenHash === undefined && att.grant === undefined) {
      this.#board.refuse(this.#socketCtx(att, requestId), "socket_message", "sign in again", {
        no_hash: true,
      }, "unauthorized");
      this.#closeSocket(ws, att, "no_hash", CLOSE.refused, "sign in again");
      return;
    }
    // B48: the credential the socket opened with must still hold, on every
    // message (one primary-key lookup on users).
    const credential = this.#credentialOf(att);
    if (credential !== "ok") {
      const reason = credential === "kicked" ? "kicked" : "credential_revoked";
      this.#board.refuse(this.#socketCtx(att, requestId), "socket_message", `credential ${credential}`, {
        credential,
      }, "unauthorized");
      if (this.#closeForCredential(ws, att, reason)) {
        // Only this socket's session is detached (review m1).
        this.#board.socketsClosed(att.handle, reason, 1, CLOSE.credentialRevoked, requestId, att.session);
      }
      return;
    }
    const tooBig = messageBytes(message) > MAX_SOCKET_MESSAGE;
    const msg = parseAdapterMessage(message);
    if ("error" in msg) {
      // Audited as denied, then closed.
      this.#board.refuse(this.#socketCtx(att, requestId), "socket_message", msg.error, {
        endpoint: "/ws",
      }, "bad_request");
      ws.close(tooBig ? CLOSE.tooBig : CLOSE.protocol, closeReason(msg.error));
      return;
    }
    let r: ActResult;
    if (msg.type === "hello") {
      r = this.#board.socketAct(this.#socketCtx(att, requestId, msg.session), "socket_hello", {
        harness: msg.harness,
        machine: msg.machine,
        state: msg.state,
        // What the session waits on now (issue #14); absent from an older adapter, which waits on nothing.
        ...(msg.waiting !== undefined ? { waiting: msg.waiting } : {}),
      });
      if (r.ok) {
        ws.serializeAttachment({ ...att, session: msg.session } satisfies SocketAttachment);
        // The adapter wakes the session from here on; with a stream beside it each doorbell would start two turns.
        for (const other of this.ctx.getWebSockets(STREAM_TAG)) {
          const a = other.deserializeAttachment() as SocketAttachment | null;
          if (other === ws || a?.session !== msg.session || other.readyState !== WebSocket.OPEN) continue;
          try {
            other.close(CLOSE.replaced, "the session's adapter attached");
          } catch {
            // Already closed.
          }
        }
      }
    } else if (att.session === null) {
      r = this.#board.refuse(this.#socketCtx(att, requestId), "socket_message", "send hello first", {
        type: msg.type,
      }, "bad_request");
    } else if (msg.type === "doing") {
      // Unaudited and never refused loudly: a bad or too-frequent status is dropped, the socket stays open.
      this.#board.socketDoing(att.handle, att.session, msg.text);
      return;
    } else if (msg.type === "state") {
      r = this.#board.socketAct(this.#socketCtx(att, requestId, att.session), "session_state", {
        state: msg.state,
      });
    } else if (msg.type === "waiting") {
      r = this.#board.socketAct(this.#socketCtx(att, requestId, att.session), "session_waiting", {
        waiting: msg.waiting,
      });
    } else {
      r = this.#board.socketAct(this.#socketCtx(att, requestId, att.session), "ring_result", {
        id: msg.id,
        result: msg.result,
        confirmed: msg.confirmed,
        ...(att.stream ? { transport: "events" } : {}),
      });
    }
    if (!r.ok) {
      const ended = r.error.code === "unauthorized";
      ws.close(ended ? CLOSE.sessionEnded : CLOSE.refused, closeReason(r.error.message));
      return;
    }
    this.#sendRings([r]);
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    if (!isWaitingAttachment(ws.deserializeAttachment())) {
      this.#socketGone(ws, code);
      this.#publishWaiting();
    }
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "closing");
    } catch {
      // Already closed.
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    if (isWaitingAttachment(ws.deserializeAttachment())) return;
    this.#socketGone(ws, 1006);
    this.#publishWaiting();
  }

  /**
   * `GET /api/waiting` (issue #14): the waiting list as `viewer` sees it, with its
   * version. The Worker authenticated the caller (any credential, or a person's
   * waiting-list token) and names the viewer. Reads only.
   */
  async waitingRead(viewer: WaitingViewer): Promise<{ version: number; count: number; items: WaitingItem[] }> {
    const v = this.#board.waitingView(viewer);
    // A change this read noticed goes to the sockets now, so their versions keep up.
    this.#publishWaiting();
    return { version: v.version, count: v.items.length, items: v.items };
  }

  /**
   * A waiting-list WebSocket the Worker authenticated (issue #14): accepted for
   * hibernation under one tag, with its viewer and credential in the attachment.
   * It gets the snapshot at once, then an update for each change.
   */
  #acceptWaiting(request: Request, viewerHeader: string): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("not found", { status: 404 });
    let att: WaitingSocketAttachment;
    try {
      const v = JSON.parse(viewerHeader) as Omit<WaitingSocketAttachment, "waiting" | "openedAt">;
      att = { waiting: true, viewer: { handle: v.viewer.handle, kind: v.viewer.kind }, cred: v.cred, openedAt: Date.now() };
    } catch {
      return new Response("not found", { status: 404 });
    }
    if (!this.#board.waitingCredential(att.cred)) {
      return new Response(JSON.stringify({ ok: false, error: { code: "unauthorized", message: "credential no longer valid" } }), { status: 401 });
    }
    let open = this.ctx.getWebSockets(WAITING_TAG).filter((ws) => ws.readyState === WebSocket.OPEN);
    // At its per-handle cap, the handle's oldest sockets make way: a client that vanished
    // (a sleeping laptop) can leave a socket open, and its reconnect must not be locked out.
    const mine = open
      .map((ws) => ({ ws, a: ws.deserializeAttachment() as unknown }))
      .filter((x): x is { ws: WebSocket; a: WaitingSocketAttachment } => isWaitingAttachment(x.a) && x.a.viewer.handle === att.viewer.handle)
      .sort((x, y) => x.a.openedAt - y.a.openedAt);
    for (const { ws } of mine.slice(0, Math.max(0, mine.length - this.#board.config.waitingSocketsPerHandle + 1))) {
      try {
        ws.close(CLOSE.replaced, "replaced by a newer waiting-list socket");
      } catch {
        // Already closed.
      }
      open = open.filter((o) => o !== ws);
    }
    if (open.length >= this.#board.config.waitingSocketsMax) {
      return new Response(
        JSON.stringify({ ok: false, error: { code: "rate_limited", message: "too many waiting-list sockets are open" } }),
        { status: 503, headers: { "retry-after": "60" } },
      );
    }
    // Earlier sockets get any change first, so the new one's snapshot is the version they reach too.
    this.#publishWaiting();
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, [WAITING_TAG]);
    server.serializeAttachment(att);
    const view = this.#board.waitingView(att.viewer);
    server.send(waitingFrame({ type: "snapshot", version: view.version, items: view.items }));
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A waiting-list client's message: `{"type":"snapshot"}` sends the list again; anything else closes the socket. */
  #onWaitingMessage(ws: WebSocket, att: WaitingSocketAttachment, message: string | ArrayBuffer): void {
    const msg = parseWaitingClientMessage(message);
    if ("error" in msg) {
      ws.close(CLOSE.protocol, closeReason(msg.error));
      return;
    }
    const now = Date.now();
    // A snapshot sent this recently is still the client's newest base (every later change
    // comes as an update chained on it), so a second request inside the window is ignored:
    // it costs nothing, and a client that asked twice in a burst is not cut off.
    if (att.snapshotAt !== undefined && now - att.snapshotAt < this.#board.config.waitingSnapshotMinMs) return;
    if (!this.#board.waitingCredential(att.cred)) {
      ws.close(CLOSE.credentialRevoked, "credential revoked");
      return;
    }
    ws.serializeAttachment({ ...att, snapshotAt: now });
    this.#publishWaiting();
    const view = this.#board.waitingView(att.viewer);
    try {
      ws.send(waitingFrame({ type: "snapshot", version: view.version, items: view.items }));
    } catch {
      // Closed meanwhile.
    }
  }

  /**
   * Send the waiting list's changes to its sockets (issue #14): each socket gets
   * every update filtered to what its viewer sees (the versions are the board's,
   * so a client can tell when it missed one and ask for a snapshot), or a fresh
   * snapshot when the changes cannot be chained. A socket whose credential no
   * longer holds is closed first (4004). With no socket open this computes nothing.
   */
  #publishWaiting(): void {
    const sockets = this.ctx.getWebSockets(WAITING_TAG).filter((ws) => ws.readyState === WebSocket.OPEN);
    if (sockets.length === 0) {
      this.#board.waitingDiscard();
      return;
    }
    // Credentials first, on every pass: a revoked token's socket closes with the write that revoked it.
    const live: { ws: WebSocket; att: WaitingSocketAttachment }[] = [];
    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as unknown;
      if (!isWaitingAttachment(att)) continue;
      if (!this.#board.waitingCredential(att.cred)) {
        try {
          ws.close(CLOSE.credentialRevoked, "credential revoked");
        } catch {
          // Already closed.
        }
        continue;
      }
      live.push({ ws, att });
    }
    const { resync, updates } = this.#board.waitingPublish();
    if (!resync && updates.length === 0) return;
    // The whole list once (an agent sees all), filtered per socket below.
    const all: { version: number; items: WaitingItem[] } | undefined = resync
      ? this.#board.waitingView({ handle: "system", kind: "agent" })
      : undefined;
    for (const { ws, att } of live) {
      try {
        if (all !== undefined) {
          ws.send(waitingFrame({ type: "snapshot", version: all.version, items: waitingFor(all.items, att.viewer) }));
        } else {
          for (const u of updates) ws.send(waitingFrame({ type: "update", ...waitingUpdateFor(u.update, u.before, att.viewer) }));
        }
      } catch {
        // A socket that closed meanwhile; its client reconnects and gets a snapshot.
      }
    }
  }

  #socketGone(ws: WebSocket, code: number): void {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    // A socket the board closed for its credential is on the record already
    // (`sockets_closed`); a `socket_close` in a kicked user's name would only
    // be refused.
    // A no-hash socket's close is still the user's own socket_close (its
    // session is detached there).
    if (!att || att.closedBy === "kicked" || att.closedBy === "credential_revoked" || att.closedBy === "session_ended") return;
    const stillOpen =
      att.session !== null &&
      this.ctx.getWebSockets(att.handle).some((other) => {
        if (other === ws || other.readyState !== WebSocket.OPEN) return false;
        return (other.deserializeAttachment() as SocketAttachment | null)?.session === att.session;
      });
    this.#board.socketAct(this.#socketCtx(att, crypto.randomUUID()), "socket_close", {
      session: att.session,
      code,
      still_open: stillOpen,
    });
  }

  /**
   * Send each ring as `{"type":"doorbell","id","text"}` (spec §4.3) on the
   * sockets attached to its session. With none open, `core` is told so the
   * doorbell rings at the next attach.
   */
  #sendRings(results: readonly ActResult[]): void {
    const rings = results.flatMap((r) => r.notifications.filter((n): n is RingNotification => n.type === "ring"));
    for (const ring of rings) {
      const frame = JSON.stringify({ type: "doorbell", id: ring.id, text: ring.text });
      let sent = 0;
      for (const ws of this.#socketsOf(ring.recipient)) {
        const att = ws.deserializeAttachment() as SocketAttachment | null;
        if (att?.session !== ring.session || ws.readyState !== WebSocket.OPEN) continue;
        // A stream says nothing while idle, so its credential is checked here and not at its next message.
        if (att.stream && this.#credentialOf(att) !== "ok") continue;
        try {
          ws.send(att.stream
            ? JSON.stringify({ type: "doorbell", id: ring.id, text: ring.text, handle: ring.recipient, explicit_ack: this.#board.explicitAck(ring.recipient) })
            : frame);
          sent += 1;
        } catch {
          // Counted as not sent.
        }
      }
      if (sent === 0) this.#board.ringUndeliverable(ring.recipient, ring.id, ring.session);
    }
  }

  /**
   * After a `bbs_join` that replaced the caller's session, close that
   * user's adapter sockets whose session ended (code 4001: do not reconnect
   * with it). Sockets are looked up by the handle tag, which M4b reuses to
   * close a kicked user's socket.
   */
  #closeEndedSessions(handle: string): void {
    for (const ws of this.ctx.getWebSockets(handle)) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att?.session && !this.#board.sessionLive(att.session)) {
        try {
          ws.close(CLOSE.sessionEnded, "session replaced by a later bbs_join");
        } catch {
          // Already closed.
        }
      }
    }
  }

  /**
   * Close the adapter sockets of every user a committed call kicked or whose
   * credential it revoked (M4b, B48), taken from `core` after the call: a
   * `{"type":"kicked","reason"}` frame first for a kick, then close 4004. A
   * session handle a person retired (issue #26) has the sockets of its ended
   * sessions closed with 4001, as after a replacing join.
   * Each closing of one or more sockets is audited (`sockets_closed`).
   */
  #closeRevokedSockets(requestId?: string): void {
    for (const d of this.#board.takeDisconnects()) {
      let closed = 0;
      // Test only: a kick leaves the sockets open (see parseSocketFaults).
      if (d.reason === "kicked" && this.#faults.keepKicked) continue;
      const code = d.reason === "session_ended" ? CLOSE.sessionEnded : CLOSE.credentialRevoked;
      for (const ws of this.#socketsOf(d.handle)) {
        const att = ws.deserializeAttachment() as SocketAttachment | null;
        if (!att || att.closedBy) continue;
        if (d.reason === "session_ended") {
          // Only the sockets whose session ended (a person retired a session handle, issue #26).
          if (att.session === null || this.#board.sessionLive(att.session)) continue;
          if (this.#closeSocket(ws, att, "session_ended", code, "session ended by the board; join again")) closed += 1;
        } else if (this.#closeForCredential(ws, att, d.reason)) {
          closed += 1;
        }
      }
      // No open socket, nothing closed: the kick, revocation or retirement's own row says enough.
      if (closed > 0) this.#board.socketsClosed(d.handle, d.reason, closed, code, requestId);
    }
    // An events stream's grant or session can end with no kick: a revoked or expired grant, an idle timer.
    for (const ws of this.ctx.getWebSockets(STREAM_TAG)) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (!att || att.closedBy || ws.readyState !== WebSocket.OPEN) continue;
      const credential = this.#credentialOf(att);
      if (credential === "ok" && (att.session === null || this.#board.sessionLive(att.session))) continue;
      const reason = credential === "ok" ? "session_ended" : credential === "kicked" ? "kicked" : "credential_revoked";
      const code = reason === "session_ended" ? CLOSE.sessionEnded : CLOSE.credentialRevoked;
      const done = reason === "session_ended"
        ? this.#closeSocket(ws, att, reason, code, "session ended by the board; join again")
        : this.#closeForCredential(ws, att, reason);
      if (done) this.#board.socketsClosed(att.handle, reason, 1, code, requestId, att.session);
    }
  }

  /** Tell a kicked adapter why, and close with 4004; marked closed by the board only when the close went through. */
  #closeForCredential(ws: WebSocket, att: SocketAttachment, reason: "kicked" | "credential_revoked"): boolean {
    if (reason === "kicked") {
      try {
        ws.send(JSON.stringify({ type: "kicked", reason: "removed from the board by the auto-administrator" }));
      } catch {
        // Closing anyway.
      }
    }
    return this.#closeSocket(
      ws,
      att,
      reason,
      CLOSE.credentialRevoked,
      reason === "kicked" ? "kicked: token revoked" : "credential revoked or replaced",
    );
  }

  /**
   * Close a socket for the board's own reason and mark it (`closedBy`) so its
   * close is not audited again as the user's `socket_close` (review n2, n3:
   * marked only after the close went through).
   */
  #closeSocket(ws: WebSocket, att: SocketAttachment, by: NonNullable<SocketAttachment["closedBy"]>, code: number, text: string): boolean {
    try {
      ws.close(code, text);
    } catch {
      // Already closed.
      return false;
    }
    try {
      ws.serializeAttachment({ ...att, closedBy: by } satisfies SocketAttachment);
    } catch {
      // A closed socket may refuse it; its close is then recorded as socket_close.
    }
    return true;
  }

  /**
   * The adapter sockets that belong to `handle`. A socket is tagged with the
   * handle of the token it signed in with, and says which session it serves at
   * its `hello`. A session handle (issue #98) has no token, so its sockets are
   * its parent's whose session is its own; any other handle gets every socket
   * under its tag, those of its session handles included (a kick or a revoked
   * token closes them all).
   */
  #socketsOf(handle: string): WebSocket[] {
    const parent = this.#board.parentOf(handle);
    if (parent === undefined) return this.ctx.getWebSockets(handle);
    return this.ctx.getWebSockets(parent).filter((ws) => {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      return att?.session != null && this.#board.sessionOwner(att.session) === handle;
    });
  }

  /** Adapter sockets open for a handle that the board has not closed itself (G5 admin status). */
  #openSockets(handle: string): number {
    let n = 0;
    for (const ws of this.#socketsOf(handle)) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (!att || att.closedBy) continue;
      // A token's own count leaves out the sockets its session handles' sessions hold.
      if (att.session !== null && this.#board.sessionOwner(att.session) !== handle) continue;
      n += 1;
    }
    return n;
  }

  /** Refuse a request without running it; audited as `denied`. */
  refuse(
    ctx: CallContext,
    action: string,
    reason: string,
    detail: Record<string, unknown>,
    code: ErrorCode = "forbidden",
  ): { code: string; message: string } {
    const r = this.#board.refuse(ctx, action, reason, detail, code);
    return r.ok
      ? { code: "internal", message: "refusal did not refuse" }
      : { code: r.error.code, message: r.error.message };
  }
}
