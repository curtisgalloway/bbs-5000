// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { HEADERS, REPLAY_WINDOW_SECONDS, signedHeaders, signingInput, verify } from "../src/index.ts";

const enc = new TextEncoder();
const NOW = 1_800_000_000_000;

async function headersFor(body: Uint8Array, purpose: "start" | "status" = "start", now = NOW) {
  return new Headers(await signedHeaders("s3cret", { purpose, handle: "coordinator", body }, now));
}

describe("signatures", () => {
  it("accepts a correctly signed request", async () => {
    const b = enc.encode('{"x":1}');
    const r = await verify("s3cret", "start", await headersFor(b), b, NOW);
    expect(r).toEqual({ ok: true, handle: "coordinator" });
  });

  it("refuses a changed body, handle, purpose or secret", async () => {
    const b = enc.encode('{"x":1}');
    const h = await headersFor(b);
    expect((await verify("s3cret", "start", h, enc.encode('{"x":2}'), NOW)).ok).toBe(false);
    expect((await verify("other", "start", h, b, NOW)).ok).toBe(false);
    expect((await verify("s3cret", "status", h, b, NOW)).ok).toBe(false);
    const h2 = new Headers(h);
    h2.set(HEADERS.handle, "someone-else");
    expect(await verify("s3cret", "start", h2, b, NOW)).toEqual({ ok: false, reason: "signature" });
  });

  it("refuses stale and future timestamps outside the replay window", async () => {
    const b = enc.encode("{}");
    const old = await headersFor(b, "start", NOW - (REPLAY_WINDOW_SECONDS + 1) * 1000);
    expect(await verify("s3cret", "start", old, b, NOW)).toEqual({ ok: false, reason: "stale" });
    const future = await headersFor(b, "start", NOW + (REPLAY_WINDOW_SECONDS + 1) * 1000);
    expect(await verify("s3cret", "start", future, b, NOW)).toEqual({ ok: false, reason: "stale" });
    const edge = await headersFor(b, "start", NOW - REPLAY_WINDOW_SECONDS * 1000);
    expect((await verify("s3cret", "start", edge, b, NOW)).ok).toBe(true);
  });

  it("refuses missing headers, bad versions, transports and signatures, and an empty secret", async () => {
    const b = enc.encode("{}");
    const good = await headersFor(b);
    for (const name of Object.values(HEADERS)) {
      const h = new Headers(good);
      h.delete(name);
      expect(await verify("s3cret", "start", h, b, NOW)).toEqual({ ok: false, reason: "missing" });
    }
    const v = new Headers(good);
    v.set(HEADERS.version, "v2");
    expect((await verify("s3cret", "start", v, b, NOW)).ok).toBe(false);
    const t = new Headers(good);
    t.set(HEADERS.transport, "chatgpt");
    expect((await verify("s3cret", "start", t, b, NOW)).ok).toBe(false);
    const s = new Headers(good);
    s.set(HEADERS.signature, "zz");
    expect(await verify("s3cret", "start", s, b, NOW)).toEqual({ ok: false, reason: "signature" });
    expect(await verify("", "start", good, b, NOW)).toEqual({ ok: false, reason: "missing" });
  });

  it("length-frames fields so moving bytes between them changes the input", () => {
    const a = signingInput({ purpose: "start", timestamp: "1", handle: "ab", transport: "c", body: enc.encode("d") });
    const b = signingInput({ purpose: "start", timestamp: "1", handle: "a", transport: "bc", body: enc.encode("d") });
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });
});
