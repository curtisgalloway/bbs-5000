// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Push delivery of `bbs.inbox_ready` (MCP Events, `events/stream`; design §7).
 *
 * A local client has no address the board could call, so it holds one request
 * open and the board writes events on the answer. The Worker holds that
 * request, not the Board Durable Object: it opens a hibernating WebSocket to
 * the object (as an adapter does) and turns each doorbell into an event. The
 * object sleeps between doorbells, and heartbeats never reach it (the ping is
 * answered by its automatic response).
 *
 * The board side is the adapter's: the same doorbell, debounce and wake
 * budget. An event carries counts and names, never message text.
 */
import { ProtocolError } from "@modelcontextprotocol/server";
import { MCP_INBOX_EVENT_NAME, parseMcpInboxStream } from "./mcp-events.ts";
import { CLOSE } from "./ws-protocol.ts";

/** MCP Events error codes (SEP-3415). */
export const EVENTS_ERROR = { notFound: -32023, forbidden: -32024, unsupported: -32026 } as const;

const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";
/** Proxies commonly close an idle connection after 60 to 100 seconds. */
const HEARTBEAT = { min: 5_000, default: 30_000, max: 55_000 } as const;
const RECONNECT_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
/** A link that lasted this long was healthy: the next reconnect starts at the first delay again. */
const STABLE_LINK_MS = 60_000;

/** Close codes that end the subscription, and what the client is told. Any other is an outage: link again. */
const ENDED: Readonly<Record<number, string>> = {
  [CLOSE.sessionEnded]: "This board session has ended. Call bbs_join, then subscribe again with the new session.",
  [CLOSE.credentialRevoked]: "Access to the board was revoked.",
  [CLOSE.replaced]: "A newer subscription or this session's adapter now wakes it; this subscription is no longer needed.",
};

/** The part of a WebSocket the bridge uses. */
export interface BridgeSocket {
  /** Start receiving; frames sent before it are kept. */
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { code: number }) => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

/** What a link says about its request, so the board can tell a relink from a new subscription. */
export interface LinkInfo {
  /** When the request began: a link of an older request never displaces a newer request's. */
  started: number;
  /** Not the request's first link. Only these are refused for a newer request: Workers' clocks differ a little. */
  relink?: true;
  /** The last doorbell the client has from this request; the board does not ring it again. */
  have?: string;
}

/** `ok: false` is final and ends the subscription; a failure that may pass is thrown, and tried again. */
export type BridgeConnect = (session: string, link: LinkInfo) => Promise<{ ok: true; socket: BridgeSocket } | { ok: false; message: string }>;

export interface StreamRequest {
  /** The JSON-RPC id of the `events/stream` request; it names the subscription. */
  id: string | number;
  notify(method: string, params: Record<string, unknown>): Promise<void>;
  /** Aborted when the client goes away or cancels. */
  signal: AbortSignal;
}

function grantedHeartbeat(asked: number | undefined): number {
  return Math.min(HEARTBEAT.max, Math.max(HEARTBEAT.min, asked ?? HEARTBEAT.default));
}

interface Doorbell { id: string; text: string; handle: string; explicitAck: boolean }

function doorbellFrame(data: unknown): Doorbell | undefined {
  if (typeof data !== "string") return undefined;
  try {
    const f = JSON.parse(data) as Record<string, unknown> | null;
    if (f?.type !== "doorbell" || typeof f.id !== "string" || typeof f.text !== "string" || typeof f.handle !== "string") return undefined;
    return { id: f.id, text: f.text, handle: f.handle, explicitAck: f.explicit_ack === true };
  } catch {
    return undefined;
  }
}

/** The doorbell line names `bbs_inbox`, which a handle in explicit-acknowledgment mode may not call. */
function summaryOf(bell: Doorbell): string {
  return bell.explicitAck
    ? bell.text.replace(/ Call bbs_inbox now.*$/, ' Claim it with bbs_inbox_claim, attempt_id "local".')
    : bell.text;
}

/** Serve one `events/stream` request until the client leaves or the subscription ends. */
export async function serveInboxStream(
  params: unknown,
  connect: BridgeConnect,
  req: StreamRequest,
): Promise<{ _meta: Record<string, unknown> }> {
  const { ownerSessionId: session, heartbeatMs: asked } = parseMcpInboxStream(params);
  const heartbeatMs = grantedHeartbeat(asked);
  const _meta = { [SUBSCRIPTION_ID]: req.id };
  const notify = (kind: string, body: Record<string, unknown>) => req.notify(`notifications/events/${kind}`, { ...body, _meta });

  const started = Date.now();
  /** The last doorbell written to this stream. */
  let delivered: string | undefined;
  /** The open board link; undefined while the board cannot be reached. */
  let socket: BridgeSocket | undefined;
  let beat: ReturnType<typeof setInterval> | undefined;
  /** Aborted when the client is gone: its request was aborted, or a write to it failed. */
  const gone = new AbortController();
  const leave = () => gone.abort();
  req.signal.addEventListener("abort", leave, { once: true });
  if (req.signal.aborted) leave();
  try {
    const first = await connect(session, { started });
    if (!first.ok) throw new ProtocolError(EVENTS_ERROR.forbidden, first.message);
    socket = first.socket;
    if (gone.signal.aborted) return { _meta };
    await notify("active", { cursor: null, truncated: false, heartbeatMs });
    // One timer for the whole request: the client hears from us while the board is away too.
    beat = setInterval(() => void notify("heartbeat", { cursor: null }).catch(leave), heartbeatMs);

    let failures = 0;
    while (!gone.signal.aborted) {
      if (socket) {
        const linked = Date.now();
        const code = await serveLink(socket);
        socket = undefined;
        if (gone.signal.aborted) break;
        const ended = ENDED[code];
        if (ended !== undefined) {
          await end(ended);
          break;
        }
        if (Date.now() - linked >= STABLE_LINK_MS) failures = 0;
      }
      await pause(RECONNECT_MS[Math.min(failures++, RECONNECT_MS.length - 1)]!);
      if (gone.signal.aborted) break;
      try {
        const next = await connect(session, { started, relink: true, ...(delivered !== undefined ? { have: delivered } : {}) });
        if (!next.ok) {
          await end(next.message);
          break;
        }
        socket = next.socket;
      } catch {
        // The board is restarting: try again after the next delay.
      }
    }
    return { _meta };
  } finally {
    if (beat !== undefined) clearInterval(beat);
    req.signal.removeEventListener("abort", leave);
    // Still set only on an early way out, before it was served: one never accepted cannot be closed.
    if (socket) {
      socket.accept();
      hangUp(socket);
    }
  }

  async function end(message: string): Promise<void> {
    await notify("terminated", { error: { code: EVENTS_ERROR.forbidden, message } }).catch(() => undefined);
  }

  function hangUp(link: BridgeSocket): void {
    try { link.close(1000, "events stream closed"); } catch { /* already closed */ }
  }

  function pause(ms: number): Promise<void> {
    return new Promise((done) => {
      const finish = () => {
        clearTimeout(timer);
        gone.signal.removeEventListener("abort", finish);
        done();
      };
      const timer = setTimeout(finish, ms * (1 + Math.random() * 0.2));
      gone.signal.addEventListener("abort", finish, { once: true });
    });
  }

  /** Relay one board link until it closes; answers its close code. */
  function serveLink(link: BridgeSocket): Promise<number> {
    return new Promise((done) => {
      let ponged = true;
      let over = false;
      const finish = (code: number, close = false) => {
        if (over) return;
        over = true;
        clearInterval(ping);
        gone.signal.removeEventListener("abort", stop);
        if (close) hangUp(link);
        done(code);
      };
      const stop = () => finish(1000, true);
      const ping = setInterval(() => {
        if (!ponged) return finish(1006, true);
        ponged = false;
        try { link.send('{"type":"ping"}'); } catch { finish(1006); }
      }, heartbeatMs);
      gone.signal.addEventListener("abort", stop, { once: true });
      if (gone.signal.aborted) return stop();
      link.addEventListener("close", (event) => finish(event.code));
      link.addEventListener("error", () => finish(1006));
      link.addEventListener("message", (event) => {
        if (event.data === '{"type":"pong"}') { ponged = true; return; }
        const bell = doorbellFrame(event.data);
        if (!bell) return;
        void deliver(bell).then(() => {
          // Unconfirmed: the write may never have reached the client. The board then rings
          // again when this session's next stream opens, unless the inbox was read meanwhile.
          try {
            link.send(JSON.stringify({ type: "ring_result", id: bell.id, result: "turn_started", confirmed: false }));
          } catch { finish(1006); }
        }, leave);
      });
      link.accept();
    });
  }

  async function deliver(bell: Doorbell): Promise<void> {
    // Rung again only when the report of its delivery was lost with the last link.
    if (bell.id === delivered) return;
    await notify("event", {
      // The same id means the same news, so a client may drop a copy: news added to a
      // doorbell already delivered gives it a new id (`addEvent` in core's notify.ts).
      eventId: bell.id,
      name: MCP_INBOX_EVENT_NAME,
      timestamp: new Date().toISOString(),
      data: { handle: bell.handle, doorbell_id: bell.id, ...(bell.explicitAck ? { attempt_id: "local" } : {}), summary: summaryOf(bell) },
      cursor: null,
    });
    delivered = bell.id;
  }
}
