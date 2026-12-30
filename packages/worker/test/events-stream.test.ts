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
  accept(): void {}
  send(data: string): void {
    this.sent.push(data);
    if (data === '{"type":"ping"}' && this.answersPings) this.emit("message", { data: '{"type":"pong"}' });
  }
  close(code?: number): void { this.closed = code; }
  emit(type: string, event: unknown = {}): void { for (const fn of this.#on[type] ?? []) fn(event); }
  ring(id: string): void { this.emit("message", { data: JSON.stringify({ type: "doorbell", id, text: "1 new", handle: "a", explicit_ack: false }) }); }
}

const params = { name: "bbs.inbox_ready", arguments: { session: "s_1" }, heartbeatMs: 10_000 };

function start(connects: (() => Awaited<ReturnType<BridgeConnect>>)[], input: unknown = params) {
  const out: { kind: string; body: any }[] = [];
  const abort = new AbortController();
  const state = { failWrites: false, connected: 0 };
  const result = serveInboxStream(input, async () => {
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

  it.each([[CLOSE.sessionEnded, "bbs_join"], [CLOSE.credentialRevoked, "revoked"]])("ends the subscription on close %i", async (code, text) => {
    const a = new FakeSocket();
    const s = start([link(a)]);
    await settle();
    a.emit("close", { code });
    await s.result;
    expect(s.out.at(-1)).toMatchObject({ kind: "terminated", body: { error: { code: -32024, message: expect.stringContaining(text) } } });
  });

  it("ends quietly when a newer stream took over, and with the reason when a relink is refused", async () => {
    const a = new FakeSocket();
    const s = start([link(a)]);
    await settle();
    a.emit("close", { code: CLOSE.replaced });
    await s.result;
    expect(s.kinds()).toEqual(["active"]);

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
