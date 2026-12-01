// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  MCP_TEST_EVENT_DEFINITION,
  MCP_TEST_EVENT_NAME,
  McpEventInputError,
  decryptMcpEventDelivery,
  encryptMcpEventDelivery,
  parseMcpEventSubscribe,
  parseMcpEventUnsubscribe,
  sendMcpEvent,
  validateMcpEventCallbackUrl,
  validateMcpEventEncryptionKey,
  verifyMcpEventCallback,
  type McpTestEvent,
} from "../src/mcp-events.ts";

const HOSTS = " receiver.example.net, CALLBACK.EXAMPLE.COM ";
const SIGNED_AT = 1_794_000_000_123;
const KEY = Buffer.alloc(32, 3).toString("base64");
const SUBSCRIPTION = "sub_test";
const DELIVERY = { url: "https://callback.example.com/webhook?nonce=sample", secret: secretFor(32) };
const EVENT: McpTestEvent = {
  eventId: "evt_123",
  name: MCP_TEST_EVENT_NAME,
  timestamp: "2026-10-01T12:05:00.000Z",
  data: { test_id: "tést 123 🔎" },
  cursor: null,
};

function secretFor(bytes: number): string {
  return `whsec_${Buffer.alloc(bytes, 97).toString("base64")}`;
}

function subscribeParams(overrides: Record<string, unknown> = {}) {
  return {
    name: MCP_TEST_EVENT_NAME,
    arguments: EVENT.data,
    delivery: { mode: "webhook", ...DELIVERY },
    cursor: null,
    ...overrides,
  };
}

function receiver(run: (request: Request, body: string) => Response | Promise<Response>) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init);
    return run(request, await request.text());
  });
}

function signature(request: Request, body: string): string {
  const id = request.headers.get("webhook-id");
  const timestamp = request.headers.get("webhook-timestamp");
  const key = Buffer.from(DELIVERY.secret.slice("whsec_".length), "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

describe("MCP event parameters", () => {
  it("advertises and parses the webhook filter and accepts an optional TTL", () => {
    expect(MCP_TEST_EVENT_DEFINITION).toMatchObject({
      name: "bbs.test_requested",
      delivery: ["webhook"],
      inputSchema: { required: ["test_id"], additionalProperties: false },
      payloadSchema: { required: ["test_id"], additionalProperties: false },
    });
    expect(parseMcpEventSubscribe(subscribeParams(), HOSTS)).toEqual({ testId: EVENT.data.test_id, delivery: DELIVERY });
    for (const ttlMs of [null, 0, 120_000, Number.MAX_SAFE_INTEGER]) {
      expect(parseMcpEventSubscribe(subscribeParams({ ttlMs }), HOSTS).ttlMs).toBe(ttlMs);
    }
  });

  it.each([
    { name: "another.event" },
    { arguments: { test_id: "x", extra: true } },
    { arguments: { test_id: "" } },
    { arguments: { test_id: "a".repeat(129) } },
    { arguments: { test_id: "a\u202eb" } },
    { arguments: ["x"] },
    { delivery: { mode: "poll", ...DELIVERY } },
    { cursor: "old-position" },
    { ttlMs: -1 },
    { ttlMs: 1.5 },
    { ttlMs: "1000" },
    { ttlMs: Number.MAX_SAFE_INTEGER + 1 },
  ])("refuses invalid parameters %#", (overrides) => {
    expect(() => parseMcpEventSubscribe(subscribeParams(overrides), HOSTS)).toThrow(McpEventInputError);
  });

  it("accepts valid signing keys from 24 through 64 bytes", () => {
    for (const secret of [secretFor(24), secretFor(25).replace(/=+$/, ""), secretFor(64)]) {
      const delivery = { mode: "webhook", ...DELIVERY, secret };
      expect(parseMcpEventSubscribe(subscribeParams({ delivery }), HOSTS).delivery.secret).toBe(secret);
    }
  });

  it.each([
    secretFor(23), secretFor(65), secretFor(25).replace(/Q==$/, "R=="), secretFor(25).slice(0, -1),
    `oops_${secretFor(32).slice(6)}`, `${secretFor(32)}\n`, "whsec_$some-key", undefined,
  ])("refuses invalid signing key %# without echoing it", (secret) => {
    const delivery = { mode: "webhook", ...DELIVERY, secret };
    expect(() => parseMcpEventSubscribe(subscribeParams({ delivery }), HOSTS)).toThrow(/24 to 64/);
  });

  it("canonicalizes an unsubscribe URL for an existing subscription without using the allowlist or a key", () => {
    const delivery = { mode: "webhook", url: "HTTPS://CALLBACK.EXAMPLE.COM:443/a/../webhook?nonce=sample" };
    expect(parseMcpEventUnsubscribe(subscribeParams({ delivery }))).toEqual({
      testId: EVENT.data.test_id, url: DELIVERY.url,
    });
  });
});

describe("callback host restrictions", () => {
  it("normalizes the hostname and default port, and leaves callback query data intact", () => {
    expect(validateMcpEventCallbackUrl("HTTPS://CALLBACK.EXAMPLE.COM:443/webhook?nonce=sample", HOSTS)).toBe(DELIVERY.url);
  });

  it.each([
    "http://callback.example.com/webhook",
    "https://callback.example.com:444/webhook",
    "https://user:pwd@callback.example.com/webhook",
    "https://@callback.example.com/webhook",
    "https://callback.example.com/webhook#",
    "https://callback.example.com/webhook#part",
    "https://callback.example.com\\@receiver.example.net/",
    "https://callback.\nexample.com/webhook",
    "https://callback.example.com./webhook",
    "https://callback.example.com.other.net/webhook",
    "https://nested.callback.example.com/webhook",
  ])("rejects a disallowed URL %#", (url) => {
    expect(() => validateMcpEventCallbackUrl(url, HOSTS)).toThrow();
  });

  it.each(["127.0.0.1", "0x7f000001", "[::1]", "localhost", "test.localhost", "example.local", "example.internal"])(
    "rejects an IP literal or local name even when configured (%#)",
    (hostname) => expect(() => validateMcpEventCallbackUrl(`https://${hostname}/`, hostname)).toThrow(),
  );

  it("reports only the denied hostname so the operator can configure the exact receiver", () => {
    expect(() => validateMcpEventCallbackUrl(DELIVERY.url, undefined))
      .toThrow(/^Callback host is not allowed: callback\.example\.com$/);
    expect(() => validateMcpEventCallbackUrl(DELIVERY.url, "*.example.com"))
      .toThrow(/^Callback host is not allowed: callback\.example\.com$/);
  });
});

describe("delivery encryption", () => {
  it("requires a 32-byte deployment key in base64", () => {
    expect(validateMcpEventEncryptionKey(KEY)).toBe(true);
    expect(validateMcpEventEncryptionKey(KEY.replace(/=+$/, ""))).toBe(true);
    for (const key of [undefined, "", KEY.trimEnd() + "\n", Buffer.alloc(31).toString("base64"), secretFor(32)]) {
      expect(validateMcpEventEncryptionKey(key)).toBe(false);
    }
  });

  it("encrypts both secrets, uses a fresh IV, and binds the record to the subscription", async () => {
    const sealed = await encryptMcpEventDelivery(DELIVERY, SUBSCRIPTION, KEY);
    const again = await encryptMcpEventDelivery(DELIVERY, SUBSCRIPTION, KEY);
    const [version, iv, ciphertext] = sealed.split(".");
    expect(version).toBe("v1");
    expect(iv).not.toBe(again.split(".")[1]);
    expect(sealed).not.toContain(DELIVERY.url);
    expect(sealed).not.toContain(DELIVERY.secret);
    expect(await decryptMcpEventDelivery(sealed, SUBSCRIPTION, KEY)).toEqual(DELIVERY);

    const changed = `${version}.${iv}.${ciphertext?.startsWith("A") ? "B" : "A"}${ciphertext?.slice(1)}`;
    for (const [blob, id, key] of [
      [sealed, "sub_another", KEY],
      [sealed, SUBSCRIPTION, Buffer.alloc(32, 4).toString("base64")],
      [sealed.replace(/^v1\./, "v2."), SUBSCRIPTION, KEY],
      [changed, SUBSCRIPTION, KEY],
    ] as const) {
      await expect(decryptMcpEventDelivery(blob, id, key)).rejects.toThrow(/^MCP Events delivery could not be decrypted\.$/);
    }
  });
});

describe("callback verification", () => {
  it("signs a unique single-use challenge and accepts its exact echo", async () => {
    const subscription = "sub_single_use";
    let now = SIGNED_AT;
    const ids = new Set<string | null>();
    const challenges = new Set<string>();
    const fetch = receiver((request, body) => {
      const json = JSON.parse(body) as { type: string; challenge: string };
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("manual");
      expect(request.url).toBe(DELIVERY.url);
      expect(request.headers.get("webhook-id")).toMatch(/^msg_verification_/);
      expect(request.headers.get("x-mcp-subscription-id")).toBe(subscription);
      expect(request.headers.get("webhook-signature")).toBe(signature(request, body));
      expect(json.type).toBe("verification");
      ids.add(request.headers.get("webhook-id"));
      challenges.add(json.challenge);
      return Response.json({ challenge: json.challenge });
    });
    const options = { callbackHosts: HOSTS, fetch, now: () => now };
    await verifyMcpEventCallback(DELIVERY, subscription, options);
    now += 59_999;
    await verifyMcpEventCallback(DELIVERY, subscription, options);
    expect(fetch).toHaveBeenCalledOnce();
    now++;
    await verifyMcpEventCallback(DELIVERY, subscription, options);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(ids.size).toBe(2);
    expect(challenges.size).toBe(2);
  });

  it("binds cached verification to the subscription, exact callback URL, and the signing key", async () => {
    const subscription = "sub_cache_isolation";
    const fetch = receiver((_request, body) => Response.json({ challenge: JSON.parse(body).challenge }));
    const options = { callbackHosts: HOSTS, fetch };
    await verifyMcpEventCallback(DELIVERY, subscription, options);
    await verifyMcpEventCallback(DELIVERY, subscription, options);
    expect(fetch).toHaveBeenCalledOnce();

    await verifyMcpEventCallback(DELIVERY, `${subscription}_other`, options);
    await verifyMcpEventCallback({ ...DELIVERY, url: `${DELIVERY.url}&other=1` }, subscription, options);
    await verifyMcpEventCallback({ ...DELIVERY, secret: secretFor(33) }, subscription, options);
    expect(fetch).toHaveBeenCalledTimes(4);

    await expect(verifyMcpEventCallback(DELIVERY, subscription, { ...options, callbackHosts: undefined }))
      .rejects.toMatchObject({ reason: "invalid_url" });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("evicts the oldest cached verification at the entry cap", async () => {
    const fetch = receiver((_request, body) => Response.json({ challenge: JSON.parse(body).challenge }));
    const options = { callbackHosts: HOSTS, fetch, now: () => SIGNED_AT };
    for (let i = 0; i <= 128; i++) {
      await verifyMcpEventCallback(DELIVERY, `sub_cache_${i}`, options);
    }
    expect(fetch).toHaveBeenCalledTimes(129);
    await verifyMcpEventCallback(DELIVERY, "sub_cache_128", options);
    expect(fetch).toHaveBeenCalledTimes(129);
    await verifyMcpEventCallback(DELIVERY, "sub_cache_0", options);
    expect(fetch).toHaveBeenCalledTimes(130);
  });

  it.each([200, 302, 408, 500])("refuses a changed challenge or an unsuccessful HTTP response (%i)", async (status) => {
    const fetch = receiver((_request, body) => {
      const { challenge } = JSON.parse(body) as { challenge: string };
      const wrong = `${challenge.startsWith("A") ? "B" : "A"}${challenge.slice(1)}`;
      return Response.json({ challenge: status === 200 ? wrong : challenge }, { status });
    });
    await expect(verifyMcpEventCallback(DELIVERY, SUBSCRIPTION, { callbackHosts: HOSTS, fetch }))
      .rejects.toMatchObject({ reason: "challenge_failed" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("rejects the response after the byte cap even when the declared length is smaller", async () => {
    const cancel = vi.fn();
    const fetch = receiver((_request, body) => {
      const { challenge } = JSON.parse(body) as { challenge: string };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ challenge }) + " ".repeat(4096)));
        },
        cancel,
      });
      return new Response(stream, { headers: { "content-length": "100" } });
    });
    await expect(verifyMcpEventCallback(DELIVERY, SUBSCRIPTION, { callbackHosts: HOSTS, fetch }))
      .rejects.toMatchObject({ reason: "challenge_failed" });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("times out when the callback sends headers and withholds the response body", async () => {
    const fetch = receiver((request) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        request.signal.addEventListener("abort", () => controller.error(request.signal.reason), { once: true });
      },
    })));
    await expect(verifyMcpEventCallback(DELIVERY, SUBSCRIPTION, { callbackHosts: HOSTS, fetch, timeoutMs: 15 }))
      .rejects.toMatchObject({ reason: "timeout" });
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("sanitizes connection errors", async () => {
    const fetch = receiver(() => { throw new Error(`${DELIVERY.url}: ${DELIVERY.secret}`); });
    await expect(verifyMcpEventCallback(DELIVERY, SUBSCRIPTION, { callbackHosts: HOSTS, fetch }))
      .rejects.toMatchObject({ reason: "connection_failed", message: "The callback could not be reached." });
  });
});

describe("signed event delivery", () => {
  it("sends the exact signed UTF-8 bytes and the same event ID on retry", async () => {
    let attempt = 0;
    const fetch = receiver((request, body) => {
      attempt++;
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("manual");
      expect(request.headers.get("content-type")).toBe("application/json");
      expect(request.headers.get("webhook-id")).toBe(EVENT.eventId);
      expect(request.headers.get("webhook-timestamp")).toBe(String(Math.floor(SIGNED_AT / 1000) + attempt - 1));
      expect(request.headers.get("x-mcp-subscription-id")).toBe(SUBSCRIPTION);
      expect(body).toBe(JSON.stringify(EVENT));
      expect(request.headers.get("webhook-signature")).toBe(signature(request, body));
      expect(request.headers.get("webhook-signature")).not.toBe(signature(request, body.replace("tést", "test")));
      return new Response(null, { status: attempt === 1 ? 503 : 204 });
    });
    const options = { callbackHosts: HOSTS, fetch, now: () => SIGNED_AT + attempt * 1_000 };
    expect(await sendMcpEvent(DELIVERY, SUBSCRIPTION, EVENT, options)).toEqual({ accepted: false, retryable: true, status: 503 });
    expect(await sendMcpEvent(DELIVERY, SUBSCRIPTION, EVENT, options)).toEqual({ accepted: true, retryable: false, status: 204 });
  });

  it.each([[302, false], [400, false], [408, true], [410, false], [413, false], [425, true], [429, true], [500, true]])(
    "classifies HTTP %i without following redirects or reading the response body",
    async (status, retryable) => {
      const cancel = vi.fn();
      const fetch = receiver(() => new Response(new ReadableStream<Uint8Array>({ cancel }), { status }));
      const result = await sendMcpEvent(DELIVERY, SUBSCRIPTION, EVENT, { callbackHosts: HOSTS, fetch });
      expect(result).toEqual({ accepted: false, retryable, status });
      expect(fetch).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it("times out an unresponsive fetch and signals cancellation", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise<Response>(() => undefined));
    expect(await sendMcpEvent(DELIVERY, SUBSCRIPTION, EVENT, { callbackHosts: HOSTS, fetch, timeoutMs: 15 }))
      .toEqual({ accepted: false, retryable: true });
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("checks subscription authorization before sending and skips fetch if it changed", async () => {
    const fetch = receiver(() => new Response());
    const beforeSend = vi.fn(() => false);
    expect(await sendMcpEvent(DELIVERY, SUBSCRIPTION, EVENT, { callbackHosts: HOSTS, fetch, beforeSend }))
      .toEqual({ accepted: false, retryable: true });
    expect(beforeSend).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not connect to a removed hostname or send a payload over 256 KiB", async () => {
    const fetch = receiver(() => new Response());
    const oversized = { ...EVENT, data: { test_id: "é".repeat(140_000) } };
    const blocked = { accepted: false, retryable: false };
    expect(await sendMcpEvent(DELIVERY, SUBSCRIPTION, EVENT, { callbackHosts: undefined, fetch })).toEqual(blocked);
    expect(await sendMcpEvent(DELIVERY, SUBSCRIPTION, oversized, { callbackHosts: HOSTS, fetch })).toEqual(blocked);
    await expect(verifyMcpEventCallback(DELIVERY, SUBSCRIPTION, { callbackHosts: undefined, fetch }))
      .rejects.toMatchObject({ reason: "invalid_url" });
    expect(fetch).not.toHaveBeenCalled();
  });
});
