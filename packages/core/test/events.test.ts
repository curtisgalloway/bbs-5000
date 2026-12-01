// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { Board, eventsSubscriptionId, PUBLIC_ACTIONS, type EventsDelivery, type EventsSubscribeInput } from "../src/index.ts";
import type { ActResult, CallContext } from "../src/types.ts";
import { ADMIN, makeBoard, RecordingSql, sha256, type Fixture } from "./helpers.ts";

const MINUTE = 60_000;
const TEST_ID = "conversation-42";
const CALLBACK_HASH = sha256("https://events.example/callback");
const CIPHERTEXT = "ciphertext-for-subscribed-client";
const OPERATOR: CallContext = { handle: ADMIN, via: "cli" };

function grant(f: Fixture, id = "og_first", handle = "connector", lifetime = 30 * 24 * 60 * MINUTE): CallContext {
  if (!f.tokens.has(handle)) f.addUser(handle);
  f.sql.exec(
    `INSERT INTO oauth_grants (id, client_id, client_name, client_host, handle, approved_by, created_at, renewed_at, expires_at)
     VALUES (?, 'https://client.example/id', 'Client', 'client.example', ?, ?, ?, ?, ?)`,
    id, handle, ADMIN, f.clock.t, f.clock.t, f.clock.t + lifetime,
  );
  return { handle, via: "mcp", oauthGrant: id };
}

function enrollment(ctx: CallContext, testId = TEST_ID): EventsSubscribeInput {
  return {
    id: eventsSubscriptionId(sha256, ctx.oauthGrant!, CALLBACK_HASH, testId),
    callbackHash: CALLBACK_HASH,
    testId,
    encryptedDelivery: CIPHERTEXT,
  };
}

function value<T>(result: ActResult<T> | null): T {
  if (!result) throw new Error("expected an action to run");
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function claimOne(board: Board): EventsDelivery {
  const { deliveries } = value(board.eventsClaimDeliveries());
  expect(deliveries).toHaveLength(1);
  return deliveries[0]!;
}

describe("grant-owned MCP Events state", () => {
  it("uses a stable identity within a grant, counts caps on inserts, and protects ownership", () => {
    const f = makeBoard({ config: { eventsMaxSubscriptionsPerGrant: 1 } });
    const first = grant(f);
    const second = grant(f, "og_second");
    const record = enrollment(first);
    expect(f.board.eventsSubscribe(f.ctx(first.handle), record)).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    expect(f.board.eventsSubscribe(second, record)).toMatchObject({ ok: false, error: { code: "bad_request" } });
    f.addUser("other");
    expect(f.board.eventsSubscribe({ ...first, handle: "other" }, record).ok).toBe(false);
    expect(f.board.eventsSubscribe({ ...first, via: "api" }, record).ok).toBe(false);
    expect(value(f.board.eventsSubscribe({ ...first, session: "stale-session" }, record))).toEqual({
      id: record.id, expiresAt: f.clock.t + 24 * 60 * MINUTE,
    });
    expect(value(f.board.eventsSubscribe(first, { ...record, encryptedDelivery: "rotated-ciphertext", ttlMs: null })).id).toBe(record.id);
    expect(f.board.eventsSubscribe(first, enrollment(first, "second-test"))).toMatchObject({ ok: false, error: { code: "rate_limited" } });
    expect(value(f.board.eventsSubscribe(second, enrollment(second))).id).not.toBe(record.id);
    expect(value(f.board.eventsUnsubscribe(second, { id: record.id })).removed).toBe(false);
    expect(value(f.board.eventsUnsubscribe(first, { id: record.id })).removed).toBe(true);
    expect(value(f.board.eventsUnsubscribe(first, { id: record.id })).removed).toBe(false);
    expect(value(f.board.eventsSubscribe(first, enrollment(first, "second-test")))).toBeDefined();
  });

  it("quarantines the operator actions and creates one delivery per matching subscription", () => {
    const f = makeBoard();
    const ctx = grant(f);
    const otherCtx = grant(f, "og_second");
    const record = enrollment(ctx);
    value(f.board.eventsSubscribe(ctx, record));
    value(f.board.eventsSubscribe(otherCtx, enrollment(otherCtx)));
    value(f.board.eventsSubscribe(ctx, enrollment(ctx, TEST_ID.toUpperCase())));
    const request = { testId: TEST_ID, eventId: "evt-1" };
    expect(f.board.eventsTrigger(ctx, request)).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(f.board.eventsTrigger({ ...OPERATOR, via: "web" }, request).ok).toBe(false);
    expect(f.board.eventsStatus(ctx).ok).toBe(false);
    expect(Object.keys(PUBLIC_ACTIONS).filter((name) => name.startsWith("events_"))).toEqual([]);
    expect(value(f.board.eventsTrigger(OPERATOR, request))).toEqual({ eventId: "evt-1", queued: 2 });
    expect(value(f.board.eventsTrigger(OPERATOR, request)).queued).toBe(0);
    expect(value(f.board.eventsTrigger(OPERATOR, { testId: "unmatched", eventId: "evt-2" })).queued).toBe(0);
    const deliveries = value(f.board.eventsClaimDeliveries()).deliveries;
    expect(deliveries.map((delivery) => delivery.subscriptionId).sort()).toEqual([record.id, enrollment(otherCtx).id].sort());
    expect(deliveries.every((delivery) => delivery.testId === TEST_ID && delivery.eventId === "evt-1")).toBe(true);
    for (const delivery of deliveries) {
      expect(value(f.board.eventsFinishDelivery({ ...delivery, status: "delivered" })).disposition).toBe("delivered");
    }
    const laterCtx = grant(f, "og_later");
    value(f.board.eventsSubscribe(laterCtx, enrollment(laterCtx)));
    expect(value(f.board.eventsTrigger(OPERATOR, request)).queued).toBe(0);
    expect(f.board.eventsTrigger(OPERATOR, { ...request, testId: "other" })).toMatchObject({
      ok: false, error: { code: "conflict" },
    });
    expect(value(f.board.eventsStatus(OPERATOR)).deliveries).toHaveLength(2);
  });

  it("clamps requested lifetimes and defaults null or omitted lifetimes", () => {
    const f = makeBoard();
    const ctx = grant(f);
    const record = enrollment(ctx);
    const day = 24 * 60 * MINUTE;
    for (const [ttlMs, granted] of [
      [undefined, day], [null, day], [0, MINUTE], [1, MINUTE],
      [MINUTE, MINUTE], [7 * day, 7 * day], [8 * day, 7 * day],
    ] as const) {
      expect(value(f.board.eventsSubscribe(ctx, { ...record, ttlMs })).expiresAt).toBe(f.clock.t + granted);
    }
    for (const ttlMs of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(f.board.eventsSubscribe(ctx, { ...record, ttlMs })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    }
  });

  it("atomically reserves capacity for matching deliveries and retains the completed rows", () => {
    const f = makeBoard({ config: { eventsMaxDeliveries: 1 } });
    const first = grant(f);
    const second = grant(f, "og_second");
    const record = enrollment(first);
    value(f.board.eventsSubscribe(first, record));
    value(f.board.eventsSubscribe(second, enrollment(second)));
    expect(f.board.eventsTrigger(OPERATOR, { testId: TEST_ID, eventId: "evt-1" })).toMatchObject({
      ok: false, error: { code: "rate_limited" },
    });
    expect(value(f.board.eventsStatus(OPERATOR)).deliveries).toEqual([]);
    value(f.board.eventsUnsubscribe(second, { id: enrollment(second).id }));
    const request = { testId: TEST_ID, eventId: "evt-1" };
    expect(value(f.board.eventsTrigger(OPERATOR, request)).queued).toBe(1);
    const claimed = claimOne(f.board);
    expect(value(f.board.eventsFinishDelivery({ ...claimed, status: "delivered" })).disposition).toBe("delivered");
    expect(value(f.board.eventsTrigger(OPERATOR, request)).queued).toBe(0);
    expect(f.board.eventsTrigger(OPERATOR, { testId: TEST_ID, eventId: "evt-2" })).toMatchObject({
      ok: false, error: { code: "rate_limited", message: "MCP Events test capacity is exhausted" },
    });
  });

  it("caps receipts even when no subscriptions match", () => {
    const f = makeBoard({ config: { eventsMaxTriggerReceipts: 1 } });
    const request = { testId: TEST_ID, eventId: "evt-unmatched" };
    expect(value(f.board.eventsTrigger(OPERATOR, request)).queued).toBe(0);
    const ctx = grant(f);
    value(f.board.eventsSubscribe(ctx, enrollment(ctx)));
    expect(value(f.board.eventsTrigger(OPERATOR, request)).queued).toBe(0);
    expect(f.board.eventsTrigger(OPERATOR, { ...request, eventId: "evt-new" })).toMatchObject({
      ok: false, error: { code: "rate_limited", message: "MCP Events test capacity is exhausted" },
    });
  });

  it("persists retries and claims across Board restarts, with the same occurrence and increasing attempts", () => {
    const f = makeBoard({ config: { eventsMaxDeliveryAttempts: 3 } });
    const ctx = grant(f);
    value(f.board.eventsSubscribe(ctx, enrollment(ctx)));
    value(f.board.eventsTrigger(OPERATOR, { testId: TEST_ID, eventId: "evt-retry" }));
    const createdAt = f.clock.t;
    const first = claimOne(f.board);
    const restarted = new Board({ sql: f.sql, now: f.clock.now, sha256, config: f.board.config });
    expect(restarted.eventsClaimDeliveries()).toBeNull();
    expect(restarted.eventsSubscriptionAllowed(first)).toBe(true);
    expect(value(restarted.eventsFinishDelivery({ ...first, status: "retry" })).disposition).toBe("queued");
    expect(restarted.eventsNextDue()).toBe(f.clock.t + f.board.config.eventsRetryBaseMs);
    expect(restarted.eventsSubscriptionAllowed(first)).toBe(false);
    f.clock.advance(f.board.config.eventsRetryBaseMs);
    const second = claimOne(restarted);
    expect(second).toEqual({ ...first, createdAt, attempt: 2 });
    f.clock.advance(f.board.config.eventsClaimLeaseMs);
    expect(restarted.eventsSubscriptionAllowed(second)).toBe(false);
    expect(value(restarted.eventsFinishDelivery({ ...second, status: "delivered" })).disposition).toBe("stale");
    const third = claimOne(restarted);
    expect(third).toEqual({ ...first, createdAt, attempt: 3 });
    expect(value(restarted.eventsFinishDelivery({ ...second, status: "delivered" })).disposition).toBe("stale");
    expect(value(restarted.eventsFinishDelivery({ ...third, status: "retry" })).disposition).toBe("failed");
    expect(value(restarted.eventsStatus(OPERATOR)).deliveries).toMatchObject([{ state: "failed", attempt: 3 }]);
  });

  it("refuses stale ciphertext after rotation and never revives an unsubscribed delivery", () => {
    const f = makeBoard();
    const ctx = grant(f);
    const record = enrollment(ctx);
    value(f.board.eventsSubscribe(ctx, record));
    value(f.board.eventsTrigger(OPERATOR, { testId: TEST_ID, eventId: "evt-rotation" }));
    const first = claimOne(f.board);
    value(f.board.eventsSubscribe(ctx, { ...record, encryptedDelivery: "rotated-ciphertext" }));
    expect(f.board.eventsSubscriptionAllowed(first)).toBe(false);
    expect(value(f.board.eventsFinishDelivery({ ...first, status: "retry" })).disposition).toBe("queued");
    f.clock.advance(f.board.config.eventsRetryBaseMs);
    const second = claimOne(f.board);
    expect(second.encryptedDelivery).toBe("rotated-ciphertext");
    expect(f.board.eventsSubscriptionAllowed(second)).toBe(true);
    value(f.board.eventsUnsubscribe(ctx, { id: record.id }));
    value(f.board.eventsSubscribe(ctx, record));
    expect(f.board.eventsSubscriptionAllowed(second)).toBe(false);
    expect(value(f.board.eventsFinishDelivery({ ...second, status: "delivered" })).disposition).toBe("stale");
    expect(value(f.board.eventsStatus(OPERATOR)).deliveries).toMatchObject([{ state: "canceled" }]);
    expect(f.board.eventsClaimDeliveries()).toBeNull();
  });

  it("stops delivery upon grant revocation, even for an unexpired, previously claimed attempt", () => {
    const f = makeBoard();
    const ctx = grant(f);
    const record = enrollment(ctx);
    value(f.board.eventsSubscribe(ctx, record));
    value(f.board.eventsTrigger(OPERATOR, { testId: TEST_ID, eventId: "evt-claimed" }));
    const claimed = claimOne(f.board);
    value(f.board.eventsTrigger(OPERATOR, { testId: TEST_ID, eventId: "evt-queued" }));
    expect(f.board.act(OPERATOR, "oauth_grant_revoke", { id: ctx.oauthGrant }).ok).toBe(true);
    expect(f.board.eventsSubscribe(ctx, record)).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    expect(f.board.eventsSubscriptionAllowed(claimed)).toBe(false);
    expect(value(f.board.eventsFinishDelivery({ ...claimed, status: "delivered" })).disposition).toBe("canceled");
    expect(f.board.eventsNextDue()).toBe(f.clock.t);
    expect(value(f.board.eventsClaimDeliveries()).deliveries).toEqual([]);
    expect(value(f.board.eventsStatus(OPERATOR))).toMatchObject({
      subscriptions: [], deliveries: [{ state: "canceled" }, { state: "canceled" }],
    });
    expect(f.sql.all("SELECT encrypted_delivery FROM events_subscriptions")).toEqual([]);
  });

  it.each(["grant", "subscription"])("denies expired %s even before its rows have been swept", (expiry) => {
    const f = makeBoard();
    const ttlMs = MINUTE;
    const ctx = grant(f, "og_short", "connector", expiry === "grant" ? MINUTE : 2 * MINUTE);
    const record = { ...enrollment(ctx), ttlMs: expiry === "subscription" ? ttlMs : 2 * MINUTE };
    value(f.board.eventsSubscribe(ctx, record));
    f.clock.advance(55_000);
    value(f.board.eventsTrigger(OPERATOR, { testId: TEST_ID, eventId: "evt-expiry" }));
    const claimed = claimOne(f.board);
    f.clock.advance(5_000);
    expect(f.sql.all("SELECT id FROM events_subscriptions")).toHaveLength(1);
    expect(f.board.eventsSubscriptionAllowed(claimed)).toBe(false);
    expect(value(f.board.eventsFinishDelivery({ ...claimed, status: "retry" })).disposition).toBe("canceled");
    expect(value(f.board.eventsClaimDeliveries()).deliveries).toEqual([]);
    expect(f.sql.all("SELECT encrypted_delivery FROM events_subscriptions")).toEqual([]);
    expect(f.board.eventsNextDue()).toBeNull();
  });

  it("writes event state and its redacted audit together", () => {
    let recording!: RecordingSql;
    const f = makeBoard({ wrap: (raw) => (recording = new RecordingSql(raw)) });
    const ctx = grant(f);
    value(f.board.eventsSubscribe(ctx, enrollment(ctx)));
    value(f.board.eventsTrigger(OPERATOR, { testId: TEST_ID, eventId: "evt-audit" }));
    const claimed = claimOne(f.board);
    expect(value(f.board.eventsFinishDelivery({ ...claimed, status: "delivered" })).disposition).toBe("delivered");
    const status = value(f.board.eventsStatus(OPERATOR));
    expect(JSON.stringify(status)).not.toContain(CIPHERTEXT);
    expect(JSON.stringify(status)).not.toContain(CALLBACK_HASH);
    const audit = f.auditRows().filter((row) => String(row.action).startsWith("events_"));
    expect(audit.map((row) => row.actor)).toEqual([ctx.handle, ADMIN, "system", "system", ADMIN]);
    expect(JSON.parse(String(audit[0]?.detail))).toMatchObject({ grant: ctx.oauthGrant });
    expect(JSON.stringify(audit)).not.toContain(CIPHERTEXT);
    expect(JSON.stringify(audit)).not.toContain(CALLBACK_HASH);
    expect(f.board.verifyAudit().ok).toBe(true);
    const writes = recording.log.filter((row) => row.write && /\b(?:INSERT INTO|UPDATE|DELETE FROM) events_/.test(row.sql));
    expect(writes.length).toBeGreaterThan(0);
    for (const row of writes) {
      expect(row.inTransaction).toBe(true);
      expect(recording.log.some((auditRow) => auditRow.transaction === row.transaction && /INSERT INTO audit\b/.test(auditRow.sql))).toBe(true);
    }
  });
});
