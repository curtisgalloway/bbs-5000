// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { deliverInboxEvent, type InboxEventDelivery } from "../src/inbox-events.ts";
import {
  encryptMcpEventDelivery,
  MCP_INBOX_EVENT_DEFINITION,
  parseMcpInboxSubscribe,
  parseMcpInboxUnsubscribe,
} from "../src/mcp-events.ts";

const KEY = Buffer.alloc(32, 7).toString("base64");
const CALLBACK = { url: "https://callback.example.com/inbox", secret: `whsec_${Buffer.alloc(32, 9).toString("base64")}` };
const HOSTS = "callback.example.com";
const params = () => ({ name: "bbs.inbox_ready", arguments: { session: "s_owner" }, delivery: { mode: "webhook", ...CALLBACK } });
async function delivery(): Promise<InboxEventDelivery> {
  return {
    subscriptionId: "subscription-1", eventId: "event-1", createdAt: 1_794_000_000_000,
    handle: "coordinator", doorbellId: "bell-1", attemptId: "attempt-1",
    encryptedDelivery: await encryptMcpEventDelivery(CALLBACK, "subscription-1", KEY),
  };
}

describe("inbox MCP event subscription", () => {
  it("binds a joined session without a handle filter and exposes only pointer fields", () => {
    expect(MCP_INBOX_EVENT_DEFINITION.inputSchema).toMatchObject({ type: "object", required: ["session"], additionalProperties: false });
    // An attempt exists only for an explicit-ack handle (webhook delivery always has one); a pushed event for any other names none.
    expect(MCP_INBOX_EVENT_DEFINITION.payloadSchema.required).toEqual(["handle", "doorbell_id"]);
    expect(Object.keys(MCP_INBOX_EVENT_DEFINITION.payloadSchema.properties)).toEqual(["handle", "doorbell_id", "attempt_id", "summary"]);
    expect(MCP_INBOX_EVENT_DEFINITION.payloadSchema.additionalProperties).toBe(false);
    expect(parseMcpInboxSubscribe(params(), HOSTS)).toEqual({ ownerSessionId: "s_owner", delivery: CALLBACK });
    expect(parseMcpInboxSubscribe({ ...params(), ttlMs: 120_000 }, HOSTS).ttlMs).toBe(120_000);
    expect(parseMcpInboxUnsubscribe(params())).toEqual({ ownerSessionId: "s_owner", url: CALLBACK.url });
  });

  it.each([undefined, null, [], {}, { handle: "other" }, { test_id: "x" }, { session: "" }, { session: "bad\nlabel" }, { session: "s_owner", handle: "other" }])("refuses missing session, handle filters or malformed arguments %j", (arguments_) => {
    expect(() => parseMcpInboxSubscribe({ ...params(), arguments: arguments_ }, HOSTS)).toThrow();
    expect(() => parseMcpInboxUnsubscribe({ ...params(), arguments: arguments_ })).toThrow();
  });

  it("keeps callback, key, TTL and replay-cursor validation", () => {
    expect(() => parseMcpInboxSubscribe(params(), undefined)).toThrow();
    expect(() => parseMcpInboxSubscribe({ ...params(), cursor: "replay" }, HOSTS)).toThrow();
    expect(() => parseMcpInboxSubscribe({ ...params(), ttlMs: -1 }, HOSTS)).toThrow();
    expect(() => parseMcpInboxSubscribe({ ...params(), delivery: { ...params().delivery, secret: "wrong" } }, HOSTS)).toThrow();
    expect(() => parseMcpInboxSubscribe({ ...params(), name: "unknown" }, HOSTS)).toThrow();
  });
});

describe("inbox MCP event delivery", () => {
  it("signs only stable pointer data, and retries preserve event identity and timestamp", async () => {
    const d = await delivery();
    const bodies: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      const body = await request.text();
      bodies.push(body);
      const signed = `${request.headers.get("webhook-id")}.${request.headers.get("webhook-timestamp")}.${body}`;
      const expected = createHmac("sha256", Buffer.from(CALLBACK.secret.slice(6), "base64")).update(signed).digest("base64");
      expect(request.headers.get("webhook-signature")).toBe(`v1,${expected}`);
      return new Response(null, { status: bodies.length === 1 ? 503 : 204 });
    });
    const options = { callbackHosts: HOSTS, fetch: fetcher, beforeSend: () => true };
    expect(await deliverInboxEvent(d, KEY, options)).toBe("retry");
    expect(await deliverInboxEvent(d, KEY, options)).toBe("delivered");
    expect(bodies[0]).toBe(bodies[1]);
    expect(JSON.parse(bodies[0]!)).toEqual({
      eventId: d.eventId, name: "bbs.inbox_ready", timestamp: new Date(d.createdAt).toISOString(),
      data: { handle: "coordinator", doorbell_id: "bell-1", attempt_id: "attempt-1" }, cursor: null,
    });
    expect(bodies[0]).not.toContain(CALLBACK.secret);
    expect(bodies[0]).not.toContain(CALLBACK.url);
  });

  it.each([0, 1, 2])("does not send after authorization changes at boundary %i", async (validChecks) => {
    const d = await delivery();
    let checks = 0;
    const beforeSend = () => checks++ < validChecks;
    const fetcher = vi.fn<typeof fetch>();
    expect(await deliverInboxEvent(d, KEY, { callbackHosts: HOSTS, fetch: fetcher, beforeSend })).toBe("retry");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not mark a late successful HTTP response as current after revocation", async () => {
    let allowed = true;
    const fetcher = vi.fn<typeof fetch>(async () => {
      allowed = false;
      return new Response(null, { status: 204 });
    });
    expect(await deliverInboxEvent(await delivery(), KEY, {
      callbackHosts: HOSTS, fetch: fetcher, beforeSend: () => allowed,
    })).toBe("retry");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("treats decryption failures and disallowed destinations as terminal without network I/O", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const d = await delivery();
    expect(await deliverInboxEvent(d, "bad-key", { callbackHosts: HOSTS, fetch: fetcher, beforeSend: () => true })).toBe("failed");
    expect(await deliverInboxEvent(d, KEY, { callbackHosts: undefined, fetch: fetcher, beforeSend: () => true })).toBe("failed");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
