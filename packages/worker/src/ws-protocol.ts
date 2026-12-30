// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The adapter WebSocket protocol (spec §4.3), parsed and checked in plain
 * functions (testable in Node). Additions to the spec's messages, recorded in
 * the pre-publication M2 notes: `hello.state` (busy/idle at attach) and
 * `ring_result.confirmed` (the adapter saw the turn start), and `doing` (2026-12-12,
 * design §4: the session's "now doing" status, sent only to a board whose
 * `bbs_join` result lists it in `socket_features`).
 */

/** Largest adapter message accepted; anything longer closes the socket. */
export const MAX_SOCKET_MESSAGE = 4 * 1024;

/** Close codes the board uses (4000-4999 are for applications). */
export const CLOSE = {
  /** A message that is not the protocol. */
  protocol: 1008,
  /** A message over MAX_SOCKET_MESSAGE. */
  tooBig: 1009,
  /** The session ended (a later bbs_join replaced it); do not reconnect with it. */
  sessionEnded: 4001,
  /** The board refused the message (audited); see the reason. */
  refused: 4003,
  /**
   * The credential no longer holds (M4b, B48): the user was kicked (a
   * `{"type":"kicked"}` frame comes first) or its token was revoked or
   * replaced. Do not reconnect with this token.
   */
  credentialRevoked: 4004,
  /**
   * A newer socket took this one's place: a waiting-list socket past `waitingSocketsPerHandle`
   * (issue #14), or an events stream whose session opened another or attached its adapter (design §7).
   */
  replaced: 4009,
} as const;

/** What a session may report it waits on a person for (issue #14); `none` clears it. */
export type WaitingReport = "permission" | "question" | "none";

export type AdapterMessage =
  | { type: "hello"; session: string; harness?: string; machine?: string; state?: "idle" | "busy"; waiting?: WaitingReport }
  | { type: "state"; state: "idle" | "busy" }
  | { type: "waiting"; waiting: WaitingReport }
  | { type: "ring_result"; id: string; result: "turn_started" | "held_busy" | "failed"; confirmed?: boolean }
  | { type: "doing"; text: string };

const STATES = new Set(["idle", "busy"]);
const WAITING = new Set(["permission", "question", "none"]);
const RESULTS = new Set(["turn_started", "held_busy", "failed"]);

function str(v: unknown, max: number): string | undefined {
  return typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined;
}

/**
 * Parse one adapter message. Returns the message, or `{ error }` for
 * anything else (bad JSON, unknown type, missing or bad fields). Field
 * contents (labels) are checked again by `core`.
 */
/** Size of a socket message in bytes (UTF-8 for text), for the MAX_SOCKET_MESSAGE limit. */
export function messageBytes(raw: string | ArrayBuffer): number {
  return typeof raw === "string" ? new TextEncoder().encode(raw).byteLength : raw.byteLength;
}

export function parseAdapterMessage(raw: string | ArrayBuffer): AdapterMessage | { error: string } {
  if (typeof raw !== "string") return { error: "binary messages are not accepted" };
  if (messageBytes(raw) > MAX_SOCKET_MESSAGE) return { error: "message too large" };
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { error: "not JSON" };
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return { error: "not a JSON object" };
  const m = v as Record<string, unknown>;
  switch (m.type) {
    case "hello": {
      const session = str(m.session, 128);
      if (!session) return { error: "hello needs a session" };
      const out: AdapterMessage = { type: "hello", session };
      if (m.harness !== undefined) {
        const h = str(m.harness, 64);
        if (!h) return { error: "bad harness" };
        out.harness = h;
      }
      if (m.machine !== undefined) {
        const h = str(m.machine, 64);
        if (!h) return { error: "bad machine" };
        out.machine = h;
      }
      if (m.state !== undefined) {
        if (typeof m.state !== "string" || !STATES.has(m.state)) return { error: "bad state" };
        out.state = m.state as "idle" | "busy";
      }
      if (m.waiting !== undefined) {
        if (typeof m.waiting !== "string" || !WAITING.has(m.waiting)) return { error: "bad waiting" };
        out.waiting = m.waiting as WaitingReport;
      }
      return out;
    }
    case "waiting":
      if (typeof m.waiting !== "string" || !WAITING.has(m.waiting)) return { error: "bad waiting" };
      return { type: "waiting", waiting: m.waiting as WaitingReport };
    case "state":
      if (typeof m.state !== "string" || !STATES.has(m.state)) return { error: "bad state" };
      return { type: "state", state: m.state as "idle" | "busy" };
    case "doing":
      // Its length and characters are checked by `core`, which drops a bad one without a word.
      if (typeof m.text !== "string") return { error: "doing needs text" };
      return { type: "doing", text: m.text };
    case "ring_result": {
      const id = str(m.id, 64);
      if (!id) return { error: "ring_result needs an id" };
      if (typeof m.result !== "string" || !RESULTS.has(m.result)) return { error: "bad result" };
      const out: AdapterMessage = {
        type: "ring_result",
        id,
        result: m.result as "turn_started" | "held_busy" | "failed",
      };
      if (m.confirmed !== undefined) {
        if (typeof m.confirmed !== "boolean") return { error: "bad confirmed" };
        out.confirmed = m.confirmed;
      }
      return out;
    }
    default:
      return { error: "unknown message type" };
  }
}

/** What the DO keeps with each socket (`serializeAttachment`, at most 16 KiB). */
export interface SocketAttachment {
  handle: string;
  /** The session from `hello`, or null before it. */
  session: string | null;
  openedAt: number;
  /**
   * SHA-256 of the token the socket opened with (M4b, B48), rechecked on
   * every message. Missing on a socket opened before M4b: closed with
   * `refused` so the adapter signs in again.
   */
  tokenHash?: string;
  /** An events stream (MCP Events push, design §7), held by the Worker for a client that has no adapter. */
  stream?: true;
  /** A stream signed in through OAuth: its grant, rechecked in place of `tokenHash`. */
  grant?: string;
  /** When a stream's request began (ms): an older request's relink never displaces a newer one's. */
  started?: number;
  /**
   * Set when the board closed the socket itself: for a credential or a session
   * a person ended (audited by `sockets_closed`) or for a missing hash
   * (audited by the refusal).
   */
  closedBy?: "kicked" | "credential_revoked" | "session_ended" | "no_hash";
}

/** Close reasons are at most 123 bytes; keep them short and plain. */
export function closeReason(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, "?").slice(0, 120);
}

/**
 * Test-only faults for the e2e suite (`BBS_TEST_SOCKET_FAULTS`, M4b review
 * m2): they make the board's defensive socket checks reachable end to end,
 * which the normal paths never are (a kick closes sockets before they can
 * send). Never set outside tests; the Board DO warns at start when it is.
 * Comma-separated:
 * - `keep_kicked`: a kick does not close the user's sockets (so the
 *   per-message recheck, or a later revocation, must close them);
 * - `no_hash=<handle>`: that user's sockets are kept without a token hash
 *   (a socket from before M4b);
 * - `bad_hash=<handle>`: the Worker forwards a wrong token hash for that
 *   user's upgrade (a revocation between sign-in and upgrade).
 */
export interface SocketFaults {
  keepKicked: boolean;
  noHash: ReadonlySet<string>;
  badHash: ReadonlySet<string>;
}

export function parseSocketFaults(value: string | undefined): SocketFaults {
  const noHash = new Set<string>();
  const badHash = new Set<string>();
  let keepKicked = false;
  for (const part of (value ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    if (part === "keep_kicked") keepKicked = true;
    else if (part.startsWith("no_hash=")) noHash.add(part.slice(8));
    else if (part.startsWith("bad_hash=")) badHash.add(part.slice(9));
  }
  return { keepKicked, noHash, badHash };
}

/** Whether any fault is set (the Board DO warns once at start). */
export function anySocketFault(f: SocketFaults): boolean {
  return f.keepKicked || f.noHash.size > 0 || f.badHash.size > 0;
}

/** The explicit dev flag that lets `BBS_TEST_SOCKET_FAULTS` take effect (F, B55). */
export const ALLOW_TEST_FAULTS = "BBS_ALLOW_TEST_FAULTS";

const NO_FAULTS: SocketFaults = { keepKicked: false, noHash: new Set(), badHash: new Set() };

/**
 * The socket faults to use, from the environment (F, B55). Faults take
 * effect only when `BBS_ALLOW_TEST_FAULTS` is `1` as well (surrounding
 * spaces ignored); set without it, they are refused (no fault is on) and
 * `refused` says so, for a warning at start. A deployment that copies a
 * test env file by mistake therefore keeps every defensive socket path.
 */
export function socketFaultsFromEnv(env: {
  BBS_TEST_SOCKET_FAULTS?: string;
  BBS_ALLOW_TEST_FAULTS?: string;
}): { faults: SocketFaults; refused: boolean } {
  const faults = parseSocketFaults(env.BBS_TEST_SOCKET_FAULTS);
  if (!anySocketFault(faults)) return { faults: NO_FAULTS, refused: false };
  if (env.BBS_ALLOW_TEST_FAULTS?.trim() === "1") return { faults, refused: false };
  return { faults: NO_FAULTS, refused: true };
}

/** The tag every events stream's socket carries beside its handle; never a handle (a handle has no colon). */
export const STREAM_TAG = "events:stream";

/** Header the Worker sets on an events stream's upgrade: its session, its `LinkInfo` and, for a connector, its grant, as JSON. */
export const STREAM_HEADER = "x-bbs-events-stream";

/** The tag every waiting-list socket (issue #14) is accepted under; never a handle (a handle has no colon). */
export const WAITING_TAG = "waiting:list";

/** Largest message a waiting-list client may send; anything longer closes the socket. */
export const MAX_WAITING_CLIENT_MESSAGE = 256;

/**
 * What the DO keeps with a waiting-list socket: who reads (a person sees what
 * waits on them or anyone, an agent sees all) and what it signed in with, which
 * the DO rechecks before it sends the socket anything.
 */
export interface WaitingSocketAttachment {
  waiting: true;
  viewer: { handle: string; kind: "agent" | "human" };
  cred:
    | { type: "token"; handle: string; hash: string }
    | { type: "waiting"; handle: string; hash: string }
    | { type: "web"; handle: string; id: string };
  openedAt: number;
  /** When this socket last asked for a snapshot (ms), for `waitingSnapshotMinMs`. */
  snapshotAt?: number;
}

/** Whether a socket's attachment is a waiting-list socket's. */
export function isWaitingAttachment(att: unknown): att is WaitingSocketAttachment {
  return typeof att === "object" && att !== null && (att as { waiting?: unknown }).waiting === true;
}

/**
 * A waiting-list client's message: only `{"type":"snapshot"}` (send me the list
 * again). Anything else is an error, and the socket closes.
 */
export function parseWaitingClientMessage(raw: string | ArrayBuffer): { type: "snapshot" } | { error: string } {
  if (typeof raw !== "string") return { error: "binary messages are not accepted" };
  if (messageBytes(raw) > MAX_WAITING_CLIENT_MESSAGE) return { error: "message too large" };
  try {
    const v = JSON.parse(raw) as { type?: unknown } | null;
    if (v !== null && typeof v === "object" && !Array.isArray(v) && v.type === "snapshot") return { type: "snapshot" };
  } catch {
    return { error: "not JSON" };
  }
  return { error: "unknown message type" };
}

/** Header the Worker sets on a waiting-list upgrade it authenticated: the attachment's viewer and credential, as JSON. */
export const WAITING_VIEWER_HEADER = "x-bbs-waiting-viewer";
