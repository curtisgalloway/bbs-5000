// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { deliverReceiverStart, parseReceiverReport, receiverConfig } from "../src/cloud-receiver.ts";
import { encryptMcpEventDelivery } from "../src/mcp-events.ts";

const NOW = 1_795_000_000_000;
const START = "start-secret-".padEnd(48, "s");
const STATUS = "status-secret-".padEnd(48, "t");
const KEY = Buffer.alloc(32, 11).toString("base64");
const env = {
  BBS_CLOUD_RECEIVER_ENABLED: "1", BBS_CLOUD_RECEIVER_URL: "https://receiver.example.com/v1/start",
  BBS_CLOUD_RECEIVER_HANDLES: "coordinator", BBS_CLOUD_RECEIVER_START_SECRET: START,
  BBS_CLOUD_RECEIVER_STATUS_SECRET: STATUS, BBS_MCP_EVENTS_KEY: KEY,
};
const config = receiverConfig(env)!;
const report = { version: 1, attempt_id: "ca_test", handle: "coordinator", state: "PROMPTED", execution_id: "exec_1", session_id: null, error: null };

/** Independent Node implementation of the receiver's documented framing. */
function signed(secret: string, purpose: string, body: string, now = NOW, handle = "coordinator") {
  const timestamp = String(Math.floor(now / 1000));
  const parts = ["v1", purpose, timestamp, handle, "claude-managed-agents", body].flatMap(text => {
    const bytes = Buffer.from(text); const size = Buffer.alloc(4); size.writeUInt32BE(bytes.length); return [size, bytes];
  });
  const signature = createHmac("sha256", secret).update(Buffer.concat(parts)).digest("hex");
  return new Headers({ "bbs-signature-version": "v1", "bbs-timestamp": timestamp, "bbs-handle": handle, "bbs-transport": "claude-managed-agents", "bbs-signature": signature });
}
async function delivery() {
  return { subscriptionId: "receiver-sub", eventId: "ca_test", attemptId: "ca_test", doorbellId: "bell_test", handle: "coordinator", createdAt: NOW,
    encryptedDelivery: await encryptMcpEventDelivery({ url: config.url, secret: START }, "receiver-sub", KEY) };
}

describe("cloud receiver configuration", () => {
  it("requires explicit opt-in, a fixed public HTTPS endpoint and distinct long secrets", () => {
    expect(config.url).toBe(env.BBS_CLOUD_RECEIVER_URL);
    expect(receiverConfig({})).toBeNull();
    for (const patch of [
      { BBS_CLOUD_RECEIVER_ENABLED: "" }, { BBS_CLOUD_RECEIVER_START_SECRET: "short" },
      { BBS_CLOUD_RECEIVER_STATUS_SECRET: START }, { BBS_MCP_EVENTS_KEY: "" },
      { BBS_CLOUD_RECEIVER_HANDLES: "" }, { BBS_CLOUD_RECEIVER_HANDLES: "coordinator,*" },
      { BBS_CLOUD_RECEIVER_URL: "http://receiver.example.com/v1/start" },
      { BBS_CLOUD_RECEIVER_URL: "https://localhost/v1/start" },
      { BBS_CLOUD_RECEIVER_URL: "https://receiver.example.com/v1/start?redirect=other" },
      { BBS_CLOUD_RECEIVER_URL: "https://receiver.example.com/other" },
    ]) expect(receiverConfig({ ...env, ...patch }), JSON.stringify(Object.keys(patch))).toBeNull();
  });
});

describe("receiver status authentication", () => {
  it("accepts actual nullable fields and strips provider error text", async () => {
    const body = JSON.stringify({ ...report, state: "FAILED", error: "provider token=do-not-record" });
    const parsed = await parseReceiverReport(config, signed(STATUS, "status", body), Buffer.from(body), NOW);
    expect(parsed).toEqual({ attemptId: "ca_test", handle: "coordinator", state: "FAILED", executionId: "exec_1", error: "receiver_reported_error" });
    expect(JSON.stringify(parsed)).not.toContain("do-not-record");
  });
  it("verifies original bytes and rejects malformed UTF-8 and BOM normalization", async () => {
    const body = JSON.stringify({ ...report, error: "replacement:\ufffd" });
    const malformed = Buffer.from(body);
    const at = malformed.indexOf(Buffer.from("\ufffd"));
    const bytes = Buffer.concat([malformed.subarray(0, at), Buffer.from([0xff]), malformed.subarray(at + 3)]);
    expect(await parseReceiverReport(config, signed(STATUS, "status", body), bytes, NOW)).toBeNull();
    const normal = JSON.stringify(report);
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(normal)]);
    expect(await parseReceiverReport(config, signed(STATUS, "status", normal), bom, NOW)).toBeNull();
    expect(await parseReceiverReport(config, signed(STATUS, "status", "\ufeff" + normal), bom, NOW)).toBeNull();
  });
  it("accepts an identical authenticated replay for core's idempotent report ledger", async () => {
    const body = JSON.stringify(report), headers = signed(STATUS, "status", body);
    const first = await parseReceiverReport(config, headers, Buffer.from(body), NOW);
    expect(first).not.toBeNull();
    expect(await parseReceiverReport(config, headers, Buffer.from(body), NOW)).toEqual(first);
  });
  it("refuses cross-purpose/key signatures, stale timestamps, altered bodies and foreign handles", async () => {
    const body = JSON.stringify(report);
    for (const headers of [signed(START, "status", body), signed(STATUS, "start", body), signed(STATUS, "status", body, NOW - 301000),
      signed(STATUS, "status", body, NOW + 301000), signed(STATUS, "status", body, NOW, "other"), signed(STATUS, "status", body + " ")]) {
      expect(await parseReceiverReport(config, headers, Buffer.from(body), NOW)).toBeNull();
    }
  });
  it.each([{ extra: true }, { execution_id: null }, { session_id: {} }, { error: "x".repeat(4097) }, { state: "ACKED" }, { version: 2 }, { handle: "other" }])("refuses invalid authenticated report %j", async patch => {
    const body = JSON.stringify({ ...report, ...patch });
    expect(await parseReceiverReport(config, signed(STATUS, "status", body), Buffer.from(body), NOW)).toBeNull();
  });
});

describe("signed receiver dispatch", () => {
  it("uses the exact receiver signature and pointer-only body", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init), body = await request.text();
      expect(request.url).toBe(config.url);
      expect(init?.redirect).toBe("manual");
      expect(request.headers.get("bbs-signature")).toBe(signed(START, "start", body).get("bbs-signature"));
      expect(JSON.parse(body)).toEqual({ version: 1, attempt_id: "ca_test", handle: "coordinator", doorbell_id: "bell_test" });
      return new Response("{}", { status: 202 });
    });
    expect(await deliverReceiverStart(await delivery(), KEY, config, { beforeSend: () => true, fetch: fetcher, now: () => NOW })).toBe("delivered");
  });
  it.each([[200, "delivered"], [202, "delivered"], [204, "failed"], [302, "failed"], [401, "failed"], [429, "retry"], [503, "retry"]] as const)("classifies HTTP %i as %s without following redirects", async (status, result) => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status, headers: { location: "https://other.example.com/" } }));
    expect(await deliverReceiverStart(await delivery(), KEY, config, { beforeSend: () => true, fetch: fetcher })).toBe(result);
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it.each([0, 1, 2])("rechecks ownership at boundary %i before sending", async good => {
    let calls = 0; const fetcher = vi.fn<typeof fetch>();
    expect(await deliverReceiverStart(await delivery(), KEY, config, { beforeSend: () => calls++ < good, fetch: fetcher })).toBe("retry");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("rejects late acceptance after ownership changes", async () => {
    let allowed = true;
    const fetcher = vi.fn<typeof fetch>(async () => { allowed = false; return new Response("{}", { status: 202 }); });
    expect(await deliverReceiverStart(await delivery(), KEY, config, { beforeSend: () => allowed, fetch: fetcher })).toBe("retry");
  });
  it("refuses old registration credentials after deployment config rotation", async () => {
    const fetcher = vi.fn<typeof fetch>();
    for (const rotated of [{ ...config, url: "https://other.example.com/v1/start" }, { ...config, startSecret: "rotated".padEnd(48, "r") }]) {
      expect(await deliverReceiverStart(await delivery(), KEY, rotated, { beforeSend: () => true, fetch: fetcher })).toBe("failed");
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("bounds slow and oversized response bodies", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response("x".repeat(4097), { status: 202 }));
    expect(await deliverReceiverStart(await delivery(), KEY, config, { beforeSend: () => true, fetch: fetcher })).toBe("failed");
    const hanging = vi.fn<typeof fetch>(() => new Promise(() => undefined));
    expect(await deliverReceiverStart(await delivery(), KEY, config, { beforeSend: () => true, fetch: hanging, timeoutMs: 5 })).toBe("retry");
  });
});
