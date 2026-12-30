// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serveInboxStream, type BridgeConnect } from "../src/events-stream.ts";
import { CLOSE } from "../src/ws-protocol.ts";

class FakeSocket {
  readonly sent: string[] = [];
  closed: number | undefined;
  answersPings = true;
  readonly #on: Record<string, ((e: any) => void)[]> = {};
  addEventListener(type: string, fn: (e: any) => void): void { (this.#on[type] ??= []).push(fn); }
  #accepted = false;
  accept(): void { this.#accepted = true; }
  send(data: string): void {
    this.sent.push(data);
    if (data === '{"type":"ping"}' && this.answersPings) this.emit("message", { data: '{"type":"pong"}' });
  }
  close(code?: number): void {
    // As workerd does; the bridge would swallow it and leave the socket open.
    if (!this.#accepted) throw new TypeError("You must call accept() first");
    this.closed = code;
  }
  emit(type: string, event: unknown = {}): void { for (const fn of this.#on[type] ?? []) fn(event); }
  ring(id: string): void { this.emit("message", { data: JSON.stringify({ type: "doorbell", id, text: "1 new", handle: "a", explicit_ack: false }) }); }
}

const params = { name: "bbs.inbox_ready", arguments: { session: "s_1" }, heartbeatMs: 10_000 };

function start(connects: (() => Awaited<ReturnType<BridgeConnect>>)[], input: unknown = params) {
  const out: { kind: string; body: any }[] = [];
  const abort = new AbortController();
  const state = { failWrites: false, connected: 0, links: [] as unknown[] };
  const result = serveInboxStream(input, async (_session, info) => {
    state.links.push(info);
    const next = connects[state.connected++];
    if (!next) throw new Error("board away");
    return next();
  }, {
    id: 3,
    signal: abort.signal,
    notify: async (method, body) => {
      if (state.failWrites) throw new Error("client gone");
      out.push({ kind: method.replace("notifications/events/", ""), body });
    },
  });
  result.catch(() => undefined);
  return { out, abort, result, state, kinds: () => out.map((m) => m.kind) };
}
const link = (socket: FakeSocket) => () => ({ ok: true as const, socket: socket as any });
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("events/stream bridge", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("relinks to a restarted board without the client noticing, and does not repeat a doorbell it has", async () => {
    const [a, b] = [new FakeSocket(), new FakeSocket()];
    const s = start([link(a), () => { throw new Error("restarting"); }, link(b)]);
    await settle();
    a.ring("d_1");
    await settle();
    expect(JSON.parse(a.sent[0]!)).toEqual({ type: "ring_result", id: "d_1", result: "turn_started", confirmed: false });
    a.emit("close", { code: 1006 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.state.connected).toBe(3);
    b.ring("d_1");
    b.ring("d_2");
    await settle();
    expect(s.out.filter((m) => m.kind === "event").map((m) => m.body.eventId)).toEqual(["d_1", "d_2"]);
    expect(b.sent).toHaveLength(2);
    // The relink says when the request began and what the client has, so the board need not ring that again.
    expect(s.state.links).toEqual([{ started: 0 }, { started: 0, relink: true, have: "d_1" }, { started: 0, relink: true, have: "d_1" }].map((l) => ({ ...l, started: expect.any(Number) })));
    expect(new Set(s.state.links.map((l) => (l as { started: number }).started)).size).toBe(1);
    expect(s.kinds()).not.toContain("terminated");
    s.abort.abort();
    await expect(s.result).resolves.toEqual({ _meta: { "io.modelcontextprotocol/subscriptionId": 3 } });
    expect(b.closed).toBe(1000);
  });

  it("sends heartbeats at the granted interval and drops a link that stops answering", async () => {
    const [a, b] = [new FakeSocket(), new FakeSocket()];
    const s = start([link(a), link(b)], { ...params, heartbeatMs: 1 });
    await settle();
    expect(s.out[0]).toMatchObject({ kind: "active", body: { heartbeatMs: 5_000 } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.kinds()).toEqual(["active", "heartbeat", "heartbeat"]);
    a.answersPings = false;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(a.closed).toBe(1000);
    expect(s.state.connected).toBe(2);
    s.abort.abort();
    await s.result;
  });

  it("stops, and frees the board's socket, when a write to the client fails", async () => {
    const a = new FakeSocket();
    const s = start([link(a)]);
    await settle();
    s.state.failWrites = true;
    a.ring("d_1");
    await s.result;
    // Not reported as delivered, so the board still holds the doorbell.
    expect(a.sent).toEqual([]);
    expect(a.closed).toBe(1000);
    expect(s.state.connected).toBe(1);
  });

  it.each([[CLOSE.sessionEnded, "bbs_join"], [CLOSE.credentialRevoked, "revoked"], [CLOSE.replaced, "newer subscription"]])("ends the subscription on close %i", async (code, text) => {
    const a = new FakeSocket();
    const s = start([link(a)]);
    await settle();
    a.emit("close", { code });
    await s.result;
    expect(s.out.at(-1)).toMatchObject({ kind: "terminated", body: { error: { code: -32024, message: expect.stringContaining(text) } } });
  });

  it("keeps the granted heartbeat through a long board outage, at the longest interval too", async () => {
    const a = new FakeSocket();
    const s = start([link(a)], { ...params, heartbeatMs: 55_000 });
    await settle();
    a.emit("close", { code: 1006 });
    await vi.advanceTimersByTimeAsync(10 * 55_000);
    expect(s.kinds().filter((k) => k === "heartbeat")).toHaveLength(10);
    s.state.failWrites = true;
    await vi.advanceTimersByTimeAsync(55_000);
    await s.result;
  });

  it("frees a board socket that opens after the client left, or whose first write fails", async () => {
    const a = new FakeSocket();
    const s = start([link(a)]);
    s.abort.abort();
    await s.result;
    expect(a.closed).toBe(1000);

    const [b, late] = [new FakeSocket(), new FakeSocket()];
    let open!: () => void;
    const t = start([link(b), (() => new Promise((r) => { open = () => r(link(late)()); })) as any]);
    await settle();
    b.emit("close", { code: 1006 });
    await vi.advanceTimersByTimeAsync(2_000);
    t.abort.abort();
    open();
    await t.result;
    expect(late.closed).toBe(1000);

    const c = new FakeSocket();
    const u = start([link(c)]);
    u.state.failWrites = true;
    await expect(u.result).rejects.toThrow("client gone");
    expect(c.closed).toBe(1000);
  });

  it("points an explicit-acknowledgment handle at the claim, not at bbs_inbox", async () => {
    const a = new FakeSocket();
    const s = start([link(a)]);
    await settle();
    a.emit("message", { data: JSON.stringify({ type: "doorbell", id: "d_1", text: "BBS-5000: 1 new in #x. Call bbs_inbox now, then continue your task.", handle: "a", explicit_ack: true }) });
    await settle();
    expect(s.out.at(-1)!.body.data).toMatchObject({ attempt_id: "local", summary: 'BBS-5000: 1 new in #x. Claim it with bbs_inbox_claim, attempt_id "local".' });
    s.abort.abort();
    await s.result;
  });

  it("ends with the reason when a relink is refused", async () => {
    const b = new FakeSocket();
    const t = start([link(b), () => ({ ok: false, message: "no longer yours" })]);
    await settle();
    b.emit("close", { code: 1006 });
    await vi.advanceTimersByTimeAsync(2_000);
    await t.result;
    expect(t.out.at(-1)).toMatchObject({ kind: "terminated", body: { error: { message: "no longer yours" } } });
  });

  it("answers a refusal or bad params with an error, before any stream opens", async () => {
    const s = start([() => ({ ok: false, message: "not yours" })]);
    await expect(s.result).rejects.toMatchObject({ code: -32024, message: "not yours" });
    expect(s.out).toEqual([]);
    for (const bad of [{ ...params, cursor: "x" }, { ...params, arguments: {} }, { ...params, heartbeatMs: "soon" }]) {
      await expect(start([], bad).result).rejects.toThrow();
    }
  });
});
