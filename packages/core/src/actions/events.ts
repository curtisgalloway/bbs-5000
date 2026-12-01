// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import type { Sha256 } from "../audit.ts";
import { asParams, optEnum, optInt, reqLabel, reqString } from "../params.ts";
import type { Sql } from "../sql.ts";
import { BbsError, denied, type ActionDef, type Tx } from "../types.ts";

export const EVENTS_TEST_EVENT = "bbs.test_requested";
export const EVENTS_TEST_ID_MAX = 128;

const HASH = /^[0-9a-f]{64}$/;
const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_ENCRYPTED_DELIVERY = 8192;
const DELIVERY_OUTCOMES = ["delivered", "retry", "failed"] as const;

export interface EventsSubscribeInput {
  id: string;
  callbackHash: string;
  testId: string;
  encryptedDelivery: string;
  ttlMs?: number | null | undefined;
}

export interface EventsSubscriptionStatus {
  id: string;
  grantId: string;
  testId: string;
  createdAt: number;
  expiresAt: number;
}

export interface EventsDelivery {
  id: string;
  subscriptionId: string;
  eventId: string;
  testId: string;
  createdAt: number;
  encryptedDelivery: string;
  attempt: number;
}

export interface EventsDeliveryStatus extends Omit<EventsDelivery, "encryptedDelivery"> {
  state: "queued" | "claimed" | "delivered" | "failed" | "canceled";
  nextAt: number | null;
  finishedAt: number | null;
}

export interface EventsFinishInput {
  id: string;
  attempt: number;
  status: (typeof DELIVERY_OUTCOMES)[number];
}

export type EventsDeliveryDisposition = Exclude<EventsDeliveryStatus["state"], "claimed"> | "stale";

export function eventsSubscriptionId(sha256: Sha256, grant: string, callbackHash: string, testId: string): string {
  return sha256(JSON.stringify([grant, callbackHash, EVENTS_TEST_EVENT, testId]));
}

function requireGrant(tx: Tx): string {
  const grant = tx.ctx.oauthGrant;
  if (tx.actor.kind !== "agent" || tx.ctx.via !== "mcp" || !grant) {
    throw denied("MCP Events subscriptions require a connector OAuth grant", "unauthorized");
  }
  if (!tx.sql.one("SELECT id FROM oauth_grants WHERE id = ? AND handle = ? AND expires_at > ?", grant, tx.actor.handle, tx.now)) {
    throw denied("the connector OAuth grant has ended", "unauthorized");
  }
  return grant;
}

function requireAdmin(tx: Tx): void {
  if (tx.actor.kind !== "human" || !tx.actor.isAdmin || tx.ctx.via !== "cli") {
    throw denied("only a human admin acting through the CLI can operate the MCP Events test");
  }
}

function readHash(p: Record<string, unknown>, key: string): string {
  const value = reqString(p, key, 64);
  if (!HASH.test(value)) throw new BbsError("bad_request", `${key} must be a SHA-256 hash`);
  return value;
}

function readTestId(p: Record<string, unknown>): string {
  const testId = reqLabel(p, "testId", EVENTS_TEST_ID_MAX);
  if (testId.length === 0) throw new BbsError("bad_request", "testId must not be empty");
  return testId;
}

/** Expiry removes ciphertext. A delivery keeps only metadata after cancellation. */
function sweep(tx: Tx): { expiredSubscriptions: number; canceled: number; exhausted: number } {
  const expiredSubscriptions = tx.sql.all(
    `DELETE FROM events_subscriptions
     WHERE expires_at <= ? OR NOT EXISTS (
       SELECT 1 FROM oauth_grants g WHERE g.id = events_subscriptions.grant_id AND g.expires_at > ?
     ) RETURNING id`,
    tx.now, tx.now,
  ).length;
  const canceled = tx.sql.all(
    `UPDATE events_deliveries SET state = 'canceled', next_at = NULL, finished_at = ?
     WHERE next_at IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM events_subscriptions s WHERE s.id = events_deliveries.subscription_id
     ) RETURNING id`,
    tx.now,
  ).length;
  const exhausted = tx.sql.all(
    `UPDATE events_deliveries SET state = 'failed', next_at = NULL, finished_at = ?
     WHERE next_at <= ? AND attempt >= ? RETURNING id`,
    tx.now, tx.now, tx.config.eventsMaxDeliveryAttempts,
  ).length;
  return { expiredSubscriptions, canceled, exhausted };
}

export const eventsSubscribe: ActionDef = {
  name: "events_subscribe",
  kind: "change",
  renewsLeases: () => false,
  run(tx, input) {
    const grant = requireGrant(tx);
    const p = asParams(input);
    const id = readHash(p, "id");
    const callbackHash = readHash(p, "callbackHash");
    const testId = readTestId(p);
    const encryptedDelivery = reqString(p, "encryptedDelivery", MAX_ENCRYPTED_DELIVERY);
    if (encryptedDelivery.length === 0) throw new BbsError("bad_request", "encryptedDelivery must not be empty");
    if (id !== eventsSubscriptionId(tx.sha256, grant, callbackHash, testId)) {
      throw new BbsError("bad_request", "invalid subscription identity");
    }
    const requestedTtl = optInt(p, "ttlMs", 0, Number.MAX_SAFE_INTEGER) ?? tx.config.eventsDefaultSubscriptionTtlMs;
    const ttl = Math.max(tx.config.eventsMinSubscriptionTtlMs, Math.min(requestedTtl, tx.config.eventsMaxSubscriptionTtlMs));
    const expiresAt = tx.now + ttl;
    const cleanup = sweep(tx);
    const row = tx.sql.one(
      `INSERT INTO events_subscriptions (id, grant_id, callback_hash, test_id, encrypted_delivery, created_at, expires_at)
       SELECT ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM events_subscriptions WHERE id = ? AND grant_id = ?)
          OR (SELECT COUNT(*) FROM events_subscriptions WHERE grant_id = ?) < ?
       ON CONFLICT (id) DO UPDATE SET encrypted_delivery = excluded.encrypted_delivery, expires_at = excluded.expires_at
       WHERE events_subscriptions.grant_id = excluded.grant_id
         AND events_subscriptions.callback_hash = excluded.callback_hash
         AND events_subscriptions.test_id = excluded.test_id
       RETURNING id`,
      id, grant, callbackHash, testId, encryptedDelivery, tx.now, expiresAt,
      id, grant, grant, tx.config.eventsMaxSubscriptionsPerGrant,
    );
    if (!row) throw new BbsError("rate_limited", "MCP Events subscription limit reached");
    return {
      value: { id, expiresAt },
      audit: { targetType: "events_subscription", targetId: id, detail: { expires_at: expiresAt, ...cleanup } },
    };
  },
};

export const eventsUnsubscribe: ActionDef = {
  name: "events_unsubscribe",
  kind: "change",
  renewsLeases: () => false,
  run(tx, input) {
    const grant = requireGrant(tx);
    const id = readHash(asParams(input), "id");
    const removed = tx.sql.all(
      "DELETE FROM events_subscriptions WHERE id = ? AND grant_id = ? RETURNING id",
      id, grant,
    ).length > 0;
    const canceled = removed
      ? tx.sql.all(
          `UPDATE events_deliveries SET state = 'canceled', next_at = NULL, finished_at = ?
           WHERE subscription_id = ? AND next_at IS NOT NULL RETURNING id`,
          tx.now, id,
        ).length
      : 0;
    return {
      value: { id, removed },
      audit: { targetType: "events_subscription", targetId: id, detail: { removed, canceled } },
    };
  },
};

export const eventsTrigger: ActionDef = {
  name: "events_trigger",
  kind: "change",
  renewsLeases: () => false,
  run(tx, input) {
    requireAdmin(tx);
    const p = asParams(input);
    const testId = readTestId(p);
    const eventId = reqString(p, "eventId", EVENTS_TEST_ID_MAX);
    if (!EVENT_ID.test(eventId)) throw new BbsError("bad_request", "invalid event ID");
    const receipt = tx.sql.one<{ testId: string }>(
      "SELECT test_id AS testId FROM events_trigger_receipts WHERE event_id = ?",
      eventId,
    );
    if (receipt) {
      if (receipt.testId !== testId) throw new BbsError("conflict", "event ID already belongs to another test");
      return {
        value: { eventId, queued: 0 },
        audit: { targetType: "events_test", targetId: eventId, detail: { replayed: true, queued: 0 } },
      };
    }
    const admitted = tx.sql.one(
      `INSERT INTO events_trigger_receipts (event_id, test_id, created_at)
       SELECT ?, ?, ?
       WHERE (SELECT COUNT(*) FROM events_trigger_receipts) < ?
         AND (SELECT COUNT(*) FROM events_deliveries) < ?
       RETURNING event_id`,
      eventId, testId, tx.now, tx.config.eventsMaxTriggerReceipts, tx.config.eventsMaxDeliveries,
    );
    if (!admitted) throw new BbsError("rate_limited", "MCP Events test capacity is exhausted");

    const cleanup = sweep(tx);
    const matching = "SELECT id FROM events_subscriptions WHERE test_id = ?";
    const queued = tx.sql.all(
      `WITH matching AS (${matching})
       INSERT INTO events_deliveries (id, subscription_id, event_id, test_id, created_at, state, next_at)
       SELECT ? || ':' || id, id, ?, ?, ?, 'queued', ? FROM matching
       WHERE (SELECT COUNT(*) FROM matching) +
             (SELECT COUNT(*) FROM events_deliveries) <= ?
       RETURNING id`,
      testId, eventId, eventId, testId, tx.now, tx.now, tx.config.eventsMaxDeliveries,
    ).length;
    if (queued === 0 && tx.sql.one(matching, testId)) {
      throw new BbsError("rate_limited", "MCP Events test capacity is exhausted");
    }
    return {
      value: { eventId, queued },
      audit: { targetType: "events_test", targetId: eventId, detail: { queued, ...cleanup } },
    };
  },
};

export function eventsNextDue(sql: Sql, now: number): number | null {
  return sql.one<{ dueAt: number | null }>(
    `SELECT MIN(due_at) AS dueAt FROM (
       SELECT MIN(s.expires_at, COALESCE(g.expires_at, ?)) AS due_at
       FROM events_subscriptions s LEFT JOIN oauth_grants g ON g.id = s.grant_id
       UNION ALL
       SELECT CASE WHEN s.id IS NULL THEN ? ELSE d.next_at END AS due_at
       FROM events_deliveries d LEFT JOIN events_subscriptions s ON s.id = d.subscription_id
       WHERE d.next_at IS NOT NULL
     )`,
    now, now,
  )?.dueAt ?? null;
}

export const eventsClaimDeliveries: ActionDef = {
  name: "events_delivery_claim",
  kind: "change",
  run(tx) {
    const cleanup = sweep(tx);
    const deliveries = tx.sql.all<EventsDelivery>(
      `UPDATE events_deliveries SET state = 'claimed', attempt = attempt + 1, next_at = ?
       WHERE id IN (
         SELECT id FROM events_deliveries WHERE next_at <= ?
         ORDER BY next_at, rowid LIMIT ?
       )
       RETURNING id, subscription_id AS subscriptionId, event_id AS eventId, test_id AS testId,
                 created_at AS createdAt, attempt,
                 (SELECT s.encrypted_delivery FROM events_subscriptions s
                  WHERE s.id = events_deliveries.subscription_id) AS encryptedDelivery`,
      tx.now + tx.config.eventsClaimLeaseMs, tx.now, tx.config.eventsClaimBatch,
    );
    return {
      value: { deliveries },
      audit: { detail: { claims: deliveries.map(({ id, attempt }) => ({ id, attempt })), ...cleanup } },
    };
  },
};

/** Check the expected claim and grant immediately before the asynchronous send. */
export function eventsSubscriptionAllowed(sql: Sql, now: number, delivery: EventsDelivery): boolean {
  return sql.one(
    `SELECT d.id FROM events_deliveries d
     JOIN events_subscriptions s ON s.id = d.subscription_id
     JOIN oauth_grants g ON g.id = s.grant_id
     WHERE d.id = ? AND d.attempt = ? AND d.state = 'claimed' AND d.next_at > ?
       AND s.id = ? AND s.encrypted_delivery = ? AND s.expires_at > ? AND g.expires_at > ?`,
    delivery.id, delivery.attempt, now,
    delivery.subscriptionId, delivery.encryptedDelivery, now, now,
  ) !== undefined;
}

export const eventsFinishDelivery: ActionDef = {
  name: "events_delivery_finish",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const id = reqString(p, "id", EVENTS_TEST_ID_MAX + 65);
    const attempt = optInt(p, "attempt", 1, Number.MAX_SAFE_INTEGER);
    const status = optEnum(p, "status", DELIVERY_OUTCOMES);
    if (attempt === undefined || status === undefined) throw new BbsError("bad_request", "attempt and status are required");
    const claim = tx.sql.one<{ active: number }>(
      `SELECT EXISTS (
         SELECT 1 FROM events_subscriptions s JOIN oauth_grants g ON g.id = s.grant_id
         WHERE s.id = d.subscription_id AND s.expires_at > ? AND g.expires_at > ?
       ) AS active FROM events_deliveries d
       WHERE d.id = ? AND d.attempt = ? AND d.state = 'claimed' AND d.next_at > ?`,
      tx.now, tx.now, id, attempt, tx.now,
    );
    let disposition: EventsDeliveryDisposition = "stale";
    if (claim) {
      if (!claim.active) disposition = "canceled";
      else if (status === "retry") disposition = attempt < tx.config.eventsMaxDeliveryAttempts ? "queued" : "failed";
      else disposition = status;
      const nextAt = disposition === "queued" ? tx.now + tx.config.eventsRetryBaseMs * 2 ** (attempt - 1) : null;
      tx.sql.exec(
        "UPDATE events_deliveries SET state = ?, next_at = ?, finished_at = ? WHERE id = ?",
        disposition, nextAt, nextAt === null ? tx.now : null, id,
      );
    }
    return {
      value: { disposition },
      audit: { targetType: "events_delivery", targetId: id, detail: { attempt, disposition } },
    };
  },
};

export const eventsStatus: ActionDef = {
  name: "events_status",
  kind: "audited_read",
  renewsLeases: () => false,
  run(tx) {
    requireAdmin(tx);
    const subscriptions = tx.sql.all<EventsSubscriptionStatus>(
      `SELECT s.id, s.grant_id AS grantId, s.test_id AS testId, s.created_at AS createdAt, s.expires_at AS expiresAt
       FROM events_subscriptions s JOIN oauth_grants g ON g.id = s.grant_id
       WHERE s.expires_at > ? AND g.expires_at > ? ORDER BY s.created_at, s.rowid`,
      tx.now, tx.now,
    );
    const deliveries = tx.sql.all<EventsDeliveryStatus>(
      `SELECT id, subscription_id AS subscriptionId, event_id AS eventId, test_id AS testId, created_at AS createdAt,
              state, attempt, next_at AS nextAt, finished_at AS finishedAt
       FROM events_deliveries ORDER BY created_at DESC, rowid DESC`,
    );
    return { value: { subscriptions, deliveries }, audit: {} };
  },
};
