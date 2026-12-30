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

export type BridgeConnect = (session: string) => Promise<{ ok: true; socket: BridgeSocket } | { ok: false; message: string }>;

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

  const first = await connect(session);
  if (!first.ok) throw new ProtocolError(EVENTS_ERROR.forbidden, first.message);
  /** The open board link; undefined while the board cannot be reached. */
  let socket: BridgeSocket | undefined = first.socket;
  await notify("active", { cursor: null, truncated: false, heartbeatMs });

  /** The last doorbell written to this stream: a relinked board offers it again, the client has it. */
  let delivered: string | undefined;
  let failures = 0;
  /** A write failed: the client is gone even if its request was never aborted. */
  let gone = false;
  while (!req.signal.aborted && !gone) {
    if (socket) {
      const started = Date.now();
      const code = await serveLink(socket);
      socket = undefined;
      if (req.signal.aborted || gone || code === CLOSE.replaced) break;
      if (code === CLOSE.sessionEnded || code === CLOSE.credentialRevoked) {
        await end(code === CLOSE.sessionEnded
          ? "This board session has ended. Call bbs_join, then subscribe again with the new session."
          : "Access to the board was revoked.");
        break;
      }
      if (Date.now() - started >= STABLE_LINK_MS) failures = 0;
    }
    await pause(RECONNECT_MS[Math.min(failures++, RECONNECT_MS.length - 1)]!);
    if (req.signal.aborted || gone) break;
    try {
      const next = await connect(session);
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

  async function end(message: string): Promise<void> {
    await notify("terminated", { error: { code: EVENTS_ERROR.forbidden, message } }).catch(() => undefined);
  }

  function pause(ms: number): Promise<void> {
    return new Promise((done) => {
      const finish = () => {
        clearTimeout(timer);
        clearInterval(beat);
        req.signal.removeEventListener("abort", finish);
        done();
      };
      const timer = setTimeout(finish, ms * (1 + Math.random() * 0.2));
      // The client still hears from us while the board is away.
      const beat = setInterval(() => void notify("heartbeat", { cursor: null }).catch(() => { gone = true; finish(); }), heartbeatMs);
      req.signal.addEventListener("abort", finish, { once: true });
    });
  }

  /** Relay one board link until it closes; answers its close code. */
  function serveLink(socket: BridgeSocket): Promise<number> {
    return new Promise((done) => {
      let ponged = true;
      let over = false;
      const finish = (code: number, close?: number) => {
        if (over) return;
        over = true;
        clearInterval(beat);
        req.signal.removeEventListener("abort", leave);
        if (close !== undefined) {
          try { socket.close(close, "events stream closed"); } catch { /* already closed */ }
        }
        done(code);
      };
      const leave = () => finish(1000, 1000);
      const lost = () => { gone = true; leave(); };
      const beat = setInterval(() => {
        if (!ponged) return finish(1006, 1000);
        ponged = false;
        try { socket.send('{"type":"ping"}'); } catch { return finish(1006); }
        notify("heartbeat", { cursor: null }).catch(lost);
      }, heartbeatMs);
      req.signal.addEventListener("abort", leave, { once: true });
      if (req.signal.aborted) return leave();
      socket.addEventListener("close", (event) => finish(event.code));
      socket.addEventListener("error", () => finish(1006));
      socket.addEventListener("message", (event) => {
        if (event.data === '{"type":"pong"}') { ponged = true; return; }
        const bell = doorbellFrame(event.data);
        if (!bell) return;
        void deliver(bell).then(() => {
          // Unconfirmed: the write may never have reached the client. The board then rings
          // again when this session's next stream opens, unless the inbox was read meanwhile.
          try {
            socket.send(JSON.stringify({ type: "ring_result", id: bell.id, result: "turn_started", confirmed: false }));
          } catch { finish(1006); }
        }, lost);
      });
      socket.accept();
    });
  }

  async function deliver(bell: Doorbell): Promise<void> {
    if (bell.id === delivered) return;
    await notify("event", {
      // Stable across a reconnect, so a client drops the copy of one it already has.
      eventId: bell.id,
      name: MCP_INBOX_EVENT_NAME,
      timestamp: new Date().toISOString(),
      data: { handle: bell.handle, doorbell_id: bell.id, ...(bell.explicitAck ? { attempt_id: "local" } : {}), summary: bell.text },
      cursor: null,
    });
    delivered = bell.id;
  }
}
