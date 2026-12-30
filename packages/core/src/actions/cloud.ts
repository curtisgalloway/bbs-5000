// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0
/** Durable explicit-ack inbox ownership and transport-neutral cloud attempts. */
import type { Sha256 } from "../audit.ts";
import { countRing, currentWakeBudget, rearmDoorbell, wakeBudgetLimit } from "../notify.ts";
import { asParams, optBool, optInt, reqLabel, reqString } from "../params.ts";
import type { Sql } from "../sql.ts";
import { BbsError, denied, type ActionDef, type ActionOutcome, type AuditTarget, type CallContext, type Tx } from "../types.ts";
import { coldRestoreKey } from "./archive.ts";
import { readInbox } from "./messages.ts";
import { resolveHandle } from "./common.ts";
export interface CloudSubscribeInput {
    ownerSessionId: string;
    id: string;
    callbackHash: string;
    encryptedDelivery: string;
    ttlMs?: number | null | undefined;
}
export interface CloudDelivery {
    id: string;
    subscriptionId: string;
    eventId: string;
    handle: string;
    doorbellId: string;
    attemptId: string;
    encryptedDelivery: string;
    attempt: number;
    createdAt: number;
    transport: "mcp" | "receiver";
}
export interface CloudFinishInput {
    id: string;
    attempt: number;
    status: "delivered" | "retry" | "failed";
}
export const CLOUD_RECEIVER_STATES = ["PROMPTED", "AMBIGUOUS", "FAILED_UNCONFIRMED", "FAILED"] as const;
export type CloudReceiverState = (typeof CLOUD_RECEIVER_STATES)[number];
export interface CloudReceiverReportInput {
    attemptId: string;
    handle: string;
    state: CloudReceiverState;
    executionId?: string | undefined;
    sessionId?: string | undefined;
    error?: string | undefined;
}
export type CloudReceiverReportDisposition = "recorded" | "duplicate" | "ignored";

interface Owner {
    id: string;
    handle: string;
    grant_id: string | null;
    owner_session_id: string | null;
    transport: string;
    expires_at: number | null;
    encrypted_delivery: string;
}
interface Attempt {
    id: string;
    handle: string;
    subscription_id: string;
    doorbell_id: string;
    state: string;
    created_at: number;
    deadline_at: number;
    next_delivery_at: number | null;
    delivery_try: number;
    batch_id: string | null;
    execution_id: string | null;
    claimant: string | null;
    request_id: string | null;
    fence: string | null;
    lease_at: number | null;
    hard_at: number | null;
    receiver_reports: string;
}
interface Handle {
    handle: string;
    paused: number;
    cycle_attempts: number;
    next_at: number | null;
    batch_id: string | null;
    human_cursor: number;
}
type Snapshot = ReturnType<typeof readInbox>["value"];
const MUTATIONS = new Set(["post", "task_create", "task_assign", "task_claim", "task_update", "task_comment", "task_block", "task_unblock", "task_fixed_by", "task_start_worker", "task_verify", "task_request_approval", "topic_create", "topic_describe", "topic_standing", "topic_guide_set", "topic_archive", "topic_unarchive", "topic_keep", "role_set", "subscribe"]);
const SAFE = new Set(["join", "attachment_upload", "inbox_claim", "inbox_renew", "inbox_ack", "inbox_act", "cloud_status", "cloud_subscribe", "cloud_unsubscribe", "socket_open", "socket_hello", "session_state", "ring_result", "socket_close"]);
const active = "state IN ('pending','claimed')";
function id(tx: Tx, prefix: string): string { return prefix + [...tx.randomBytes(24)].map(b => b.toString(16).padStart(2, "0")).join(""); }
function conflict(message: string): never { throw new BbsError("conflict", message); }
function admin(tx: Tx): void { if (tx.actor.kind !== "human" || !tx.actor.isAdmin)
    throw denied("only a human admin can configure or resume cloud delivery"); }
function audit(handle: string, detail: Record<string, unknown> = {}) { return { targetType: "user", targetId: handle, detail }; }
function validOwner(sql: Sql, now: number, owner: Owner): boolean {
    return (owner.expires_at === null ? owner.transport === "receiver" && owner.grant_id === null : owner.expires_at > now) && !!sql.one("SELECT handle FROM users WHERE handle = ? AND status <> 'kicked' AND retired_at IS NULL", owner.handle) &&
        (owner.grant_id === null || (!!sql.one("SELECT id FROM sessions WHERE id=? AND handle=? AND grant_id=? AND state<>'gone'", owner.owner_session_id, owner.handle, owner.grant_id) && !!sql.one("SELECT id FROM oauth_grants WHERE id = ? AND handle = ? AND expires_at > ?", owner.grant_id, owner.handle, now)));
}
function ownerFor(tx: Tx): Owner {
    const owner = tx.sql.one<Owner>("SELECT * FROM cloud_subscriptions WHERE handle = ?", tx.actor.handle);
    if (!owner || !validOwner(tx.sql, tx.now, owner) || (owner.grant_id !== null ? (tx.ctx.oauthGrant !== owner.grant_id || tx.ctx.session !== owner.owner_session_id) : tx.ctx.oauthGrant !== undefined))
        throw denied("cloud owner authorization has ended", "unauthorized");
    return owner;
}
function localSession(tx: Tx): boolean {
    // Its adapter's socket is open, or it holds an events stream (design §7), under the credential it joined with.
    return !!tx.ctx.session && !!tx.sql.one("SELECT id FROM sessions WHERE id=? AND handle=? AND grant_id IS ? AND ws_open=1 AND state<>'gone'", tx.ctx.session, tx.actor.handle, tx.ctx.oauthGrant ?? null);
}
function authorizeWork(tx: Tx): void {
    if (localSession(tx) && tx.sql.one("SELECT handle FROM cloud_handles WHERE handle=?", tx.actor.handle))
        return;
    ownerFor(tx);
}
function claimant(ctx: CallContext): string {
    if (!ctx.session)
        throw denied("join this session before claiming cloud inbox work");
    return JSON.stringify([ctx.oauthGrant ?? "static", ctx.session]);
}
export function cloudSubscriptionId(hash: Sha256, grant: string, callbackHash: string): string { return hash(JSON.stringify([grant, callbackHash, "bbs.inbox_ready"])); }
export function guardCloudAction(tx: Tx, action: string, def: ActionDef): void {
    if (tx.actor.kind !== "agent" || !tx.sql.one("SELECT handle FROM cloud_handles WHERE handle = ?", tx.actor.handle))
        return;
    if (def.kind === "read" || def.kind === "audited_read" || SAFE.has(action))
        return;
    throw denied("explicit-ack inbox mode requires inbox_act with a current batch fence for mutations; legacy inbox is unavailable");
}
export const adminCloudEnable: ActionDef = { name: "admin_cloud_enable", kind: "change", run(tx, input) {
        admin(tx);
        const handle = resolveHandle(tx.sql, reqLabel(asParams(input), "handle", 32));
        const user = tx.sql.one<{
            kind: string;
            parent: string | null;
        }>("SELECT kind,parent FROM users WHERE handle = ?", handle);
        if (!user || user.kind !== "agent" || user.parent !== null)
            throw denied("cloud inbox requires a top-level agent handle");
        tx.sql.exec("INSERT INTO cloud_handles(handle) VALUES (?) ON CONFLICT DO NOTHING", handle);
        return { value: { handle, mode: "explicit_ack" }, audit: audit(handle) };
    } };
export const adminCloudResume: ActionDef = { name: "admin_cloud_resume", kind: "change", run(tx, input) {
        admin(tx);
        const p=asParams(input);
        const handle = resolveHandle(tx.sql, reqLabel(p, "handle", 32));
        const clearOwner=optBool(p,"clear_owner")??false;
        const h = tx.sql.one<Handle>("SELECT * FROM cloud_handles WHERE handle = ?", handle);
        if (!h)
            conflict("explicit-ack mode is not enabled");
        const ownerCleared=clearOwner&&tx.sql.all("DELETE FROM cloud_subscriptions WHERE handle=? RETURNING id",handle).length>0;
        tx.sql.exec("UPDATE cloud_attempts SET state = 'expired', fence = NULL, next_delivery_at = NULL WHERE handle = ? AND state IN ('pending','claimed')", handle);
        tx.sql.exec("UPDATE cloud_handles SET paused = 0, reason = NULL, cycle_attempts = 0, next_at = ? WHERE handle = ?", tx.now, handle);
        return { value: { handle, resumed: true, owner_cleared: ownerCleared }, audit: audit(handle, { resumed: true, owner_cleared: ownerCleared }) };
    } };
function subscribe(tx: Tx, input: unknown, receiver: boolean): ActionOutcome {
    const p = asParams(input);
    let handle = tx.actor.handle;
    let grant: string | null = null;
    if (receiver) {
        admin(tx);
        handle = resolveHandle(tx.sql, reqLabel(p, "handle", 32));
    }
    else {
        grant = tx.ctx.oauthGrant ?? null;
        if (tx.actor.kind !== "agent" || tx.ctx.via !== "mcp" || !grant || !tx.sql.one("SELECT id FROM oauth_grants WHERE id = ? AND handle = ? AND expires_at > ?", grant, handle, tx.now))
            throw denied("MCP inbox events require a live OAuth grant", "unauthorized");
    }
    if (!tx.sql.one("SELECT handle FROM cloud_handles WHERE handle = ?", handle))
        throw denied("a human admin must enable explicit-ack mode first");
    const subscriptionId = reqString(p, "id", 128), callbackHash = reqString(p, "callbackHash", 64), encrypted = reqString(p, "encryptedDelivery", 8192);
    if (!/^[0-9a-f]{64}$/.test(callbackHash) || !encrypted.length)
        throw new BbsError("bad_request", "invalid callback registration");
    if (!receiver && subscriptionId !== cloudSubscriptionId(tx.sha256, grant!, callbackHash))
        throw new BbsError("bad_request", "invalid subscription identity");
    const ownerSession = receiver ? null : reqLabel(p, "ownerSessionId", 128);
    if (!receiver && !tx.sql.one("SELECT id FROM sessions WHERE id=? AND handle=? AND grant_id=? AND state<>'gone'", ownerSession, handle, grant))
        throw denied("subscribe with the session returned by bbs_join for this chat");
    const old = tx.sql.one<Owner>("SELECT * FROM cloud_subscriptions WHERE handle = ?", handle);
    if (old && (old.id !== subscriptionId || old.grant_id !== grant || old.owner_session_id !== ownerSession))
        conflict("another owner is registered; unsubscribe the old owner before handoff");
    const requestedTtl = optInt(p, "ttlMs", 0, Number.MAX_SAFE_INTEGER);
    const ttl = receiver && requestedTtl === undefined ? null : Math.max(tx.config.eventsMinSubscriptionTtlMs,
        Math.min(requestedTtl ?? tx.config.eventsDefaultSubscriptionTtlMs, tx.config.eventsMaxSubscriptionTtlMs));
    // Static receivers are human-admin configuration, not expiring OAuth subscriptions.
    const expiresAt = ttl === null ? null : tx.now + ttl;
    tx.sql.exec(`INSERT INTO cloud_subscriptions(id,handle,grant_id,owner_session_id,transport,callback_hash,encrypted_delivery,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET encrypted_delivery=excluded.encrypted_delivery,expires_at=excluded.expires_at`, subscriptionId, handle, grant, ownerSession, receiver ? "receiver" : "mcp", callbackHash, encrypted, tx.now, expiresAt);
    return { value: { id: subscriptionId, expiresAt }, audit: audit(handle, { subscription_id: subscriptionId, expires_at: expiresAt }) };
}
export const cloudSubscribe: ActionDef = { name: "cloud_subscribe", kind: "change", run: (tx, p) => subscribe(tx, p, false) };
export const cloudRegisterReceiver: ActionDef = { name: "cloud_register_receiver", kind: "change", run: (tx, p) => subscribe(tx, p, true) };
export const cloudUnsubscribe: ActionDef = { name: "cloud_unsubscribe", kind: "change", run(tx, input) {
        const p = asParams(input);
        const subscriptionId = reqString(p, "id", 128);
        const ownerSessionId = reqLabel(p, "ownerSessionId", 128);
        const owner = tx.sql.one<Owner>("SELECT * FROM cloud_subscriptions WHERE id = ?", subscriptionId);
        const allowed = owner && owner.handle === tx.actor.handle && owner.grant_id === tx.ctx.oauthGrant && owner.owner_session_id === ownerSessionId;
        if (allowed) {
            tx.sql.exec("DELETE FROM cloud_subscriptions WHERE id = ?", subscriptionId);
            invalidate(tx, owner.handle, "unsubscribed");
        }
        return { value: { id: subscriptionId, removed: !!allowed }, audit: audit(tx.actor.handle, { subscription_id: subscriptionId, removed: !!allowed }) };
    } };
function invalidate(tx: Tx, handle: string, reason: string): void {
    tx.sql.exec("UPDATE cloud_attempts SET state='expired',fence=NULL,next_delivery_at=NULL WHERE handle=? AND subscription_id<>'local' AND state IN ('pending','claimed')", handle);
    tx.sql.exec("UPDATE cloud_handles SET paused=1,reason=?,next_at=NULL WHERE handle=?", reason, handle);
}
function failure(tx: Tx, a: Attempt): void {
    tx.sql.exec("UPDATE cloud_attempts SET state='expired',fence=NULL,next_delivery_at=NULL WHERE id=?", a.id);
    const h = tx.sql.one<Handle>("SELECT * FROM cloud_handles WHERE handle=?", a.handle)!;
    if (a.subscription_id === "local")
        return;
    if (h.cycle_attempts >= tx.config.cloudMaxAttempts) {
        invalidate(tx, a.handle, "recovery_exhausted");
        return;
    }
    const base = h.cycle_attempts <= 1 ? tx.config.cloudRetryFirstMs : tx.config.cloudRetrySecondMs;
    const jitter = (tx.randomBytes(1)[0] ?? 0) / 255 * tx.config.cloudRetryJitterPercent / 100;
    tx.sql.exec("UPDATE cloud_handles SET next_at=? WHERE handle=?", tx.now + base + Math.floor(base * jitter), a.handle);
}
/** Called only inside an audited Board action. */
function maintain(tx: Tx): void {
    const cutoff=tx.now-tx.config.cloudHistoryRetentionMs;
    tx.sql.exec("DELETE FROM cloud_operations WHERE batch_id IN (SELECT id FROM cloud_batches WHERE state='acked' AND acked_at<?)",cutoff);
    tx.sql.exec("DELETE FROM cloud_dispositions WHERE batch_id IN (SELECT id FROM cloud_batches WHERE state='acked' AND acked_at<?)",cutoff);
    tx.sql.exec("DELETE FROM cloud_batches WHERE state='acked' AND acked_at<?",cutoff);
    tx.sql.exec("DELETE FROM cloud_attempts WHERE state IN ('acked','expired') AND created_at<? AND (batch_id IS NULL OR NOT EXISTS(SELECT 1 FROM cloud_batches b WHERE b.id=cloud_attempts.batch_id AND b.state='pending'))",cutoff);

    for (const owner of tx.sql.all<Owner>("SELECT * FROM cloud_subscriptions"))
        if (!validOwner(tx.sql, tx.now, owner)) {
            invalidate(tx, owner.handle, "owner_expired");
            tx.sql.exec("DELETE FROM cloud_subscriptions WHERE id=?", owner.id);
        }
    for (const a of tx.sql.all<Attempt>("SELECT * FROM cloud_attempts WHERE (state='pending' AND deadline_at<=?) OR (state='claimed' AND (lease_at<=? OR hard_at<=?))", tx.now, tx.now, tx.now))
        failure(tx, a);
}
export function cloudNextDue(sql: Sql, now: number, debounce: number, transport = "mcp"): number | null {
    const times: number[] = [];
    for (const row of sql.all<{
        n: number | null;
    }>(`SELECT MIN(a.deadline_at) n FROM cloud_attempts a JOIN cloud_subscriptions s ON s.id=a.subscription_id WHERE a.state='pending' AND s.transport=? UNION ALL SELECT MIN(MIN(a.lease_at,a.hard_at)) n FROM cloud_attempts a LEFT JOIN cloud_subscriptions s ON s.id=a.subscription_id WHERE a.state='claimed' AND (s.transport=? OR a.subscription_id='local') UNION ALL SELECT MIN(a.next_delivery_at) n FROM cloud_attempts a JOIN cloud_subscriptions s ON s.id=a.subscription_id WHERE a.state='pending' AND s.transport=? UNION ALL SELECT MIN(expires_at) n FROM cloud_subscriptions WHERE transport=?`, transport, transport, transport, transport))
        if (row.n !== null)
            times.push(row.n);
    for (const row of sql.all<{
        next_at: number | null;
        due_at: number;
    }>(`SELECT h.next_at,COALESCE(b.due_at,b.first_event_at) AS due_at FROM cloud_handles h JOIN cloud_subscriptions s ON s.handle=h.handle JOIN doorbells b ON b.handle=h.handle WHERE h.paused=0 AND s.transport=? AND NOT EXISTS(SELECT 1 FROM cloud_attempts a WHERE a.handle=h.handle AND a.state IN ('pending','claimed')) AND NOT EXISTS(SELECT 1 FROM sessions x WHERE x.handle=h.handle AND x.ws_open=1 AND x.state<>'gone')`, transport))
        times.push(row.next_at ?? row.due_at);
    return times.length ? Math.max(now, Math.min(...times)) : null;
}
function reserve(tx: Tx, transport: string): void {
    for (const h of tx.sql.all<Handle>("SELECT * FROM cloud_handles WHERE paused=0")) {
        if (tx.sql.one("SELECT id FROM cloud_attempts WHERE handle=? AND state IN ('pending','claimed')", h.handle))
            continue;
        if (tx.sql.one("SELECT id FROM sessions WHERE handle=? AND ws_open=1 AND state<>'gone'", h.handle))
            continue;
        const owner = tx.sql.one<Owner>("SELECT * FROM cloud_subscriptions WHERE handle=?", h.handle);
        const bell = tx.sql.one<{
            id: string;
            due_at: number;
        }>("SELECT id,COALESCE(due_at,first_event_at) AS due_at FROM doorbells WHERE handle=?", h.handle);
        if (!owner || owner.transport !== transport || !bell || !validOwner(tx.sql, tx.now, owner) || tx.now < (h.next_at ?? bell.due_at))
            continue;
        if (h.cycle_attempts >= tx.config.cloudMaxAttempts) {
            invalidate(tx, h.handle, "recovery_exhausted");
            continue;
        }
        const budget = currentWakeBudget(tx, h.handle);
        if (budget && budget.rung >= wakeBudgetLimit(tx, h.handle)) {
            const mention = tx.sql.one<{
                seq: number;
            }>(`SELECT m.seq FROM message_mentions mm JOIN messages m ON m.seq=mm.seq WHERE mm.handle=? AND m.seq>MAX(?,COALESCE((SELECT seq FROM mention_cursors WHERE handle=mm.handle),0)) AND m.author_kind='human' ORDER BY m.seq LIMIT 1`, h.handle, h.human_cursor);
            if (!mention) {
                tx.sql.exec("UPDATE cloud_handles SET next_at=?,reason='budget_deferred' WHERE handle=?", budget.start + tx.config.wakeBudgetWindowMs, h.handle);
                continue;
            }
            tx.sql.exec("UPDATE cloud_handles SET human_cursor=? WHERE handle=?", mention.seq, h.handle);
        }
        countRing(tx, h.handle);
        const attemptId = id(tx, "ca_");
        tx.sql.exec("INSERT INTO cloud_attempts(id,handle,subscription_id,doorbell_id,state,created_at,deadline_at,next_delivery_at,batch_id) VALUES (?,?,?,?,'pending',?,?,?,?)", attemptId, h.handle, owner.id, bell.id, tx.now, tx.now + tx.config.cloudClaimDeadlineMs, tx.now, h.batch_id);
        tx.sql.exec("UPDATE cloud_handles SET cycle_attempts=cycle_attempts+1,next_at=NULL,reason=NULL WHERE handle=?", h.handle);
    }
}
export const cloudClaimDeliveries: ActionDef = { name: "cloud_claim_deliveries", kind: "change", run(tx, input) {
        maintain(tx);
        const p = asParams(input);
        const transport = p.transport ?? "mcp";
        if (transport !== "mcp" && transport !== "receiver")
            throw new BbsError("bad_request", "unknown cloud transport");
        reserve(tx, String(transport));
        const deliveries: CloudDelivery[] = [];
        for (const a of tx.sql.all<Attempt>("SELECT a.* FROM cloud_attempts a JOIN cloud_subscriptions s ON s.id=a.subscription_id WHERE a.state='pending' AND a.next_delivery_at<=? AND s.transport=? ORDER BY a.created_at LIMIT ?", tx.now, transport, tx.config.eventsClaimBatch)) {
            const owner = tx.sql.one<Owner>("SELECT * FROM cloud_subscriptions WHERE id=?", a.subscription_id)!;
            tx.sql.exec("UPDATE cloud_attempts SET delivery_try=delivery_try+1,next_delivery_at=? WHERE id=?", Math.min(a.deadline_at, tx.now + tx.config.eventsClaimLeaseMs), a.id);
            deliveries.push({ id: a.id, subscriptionId: owner.id, eventId: a.id, attemptId: a.id, doorbellId: a.doorbell_id, handle: a.handle, encryptedDelivery: owner.encrypted_delivery, createdAt: a.created_at, attempt: a.delivery_try + 1, transport: transport as "mcp" | "receiver" });
        }
        return { value: { deliveries }, audit: { detail: { deliveries: deliveries.map(d => d.id) } } };
    } };
export function cloudSubscriptionAllowed(sql: Sql, now: number, d: CloudDelivery): boolean {
    const a = sql.one<Attempt>("SELECT * FROM cloud_attempts WHERE id=?", d.id), owner = sql.one<Owner>("SELECT * FROM cloud_subscriptions WHERE id=?", d.subscriptionId);
    return !!a && !!owner && a.state === "pending" && a.deadline_at > now && a.delivery_try === d.attempt && a.subscription_id === owner.id && owner.encrypted_delivery === d.encryptedDelivery && validOwner(sql, now, owner);
}
export const cloudFinishDelivery: ActionDef = { name: "cloud_finish_delivery", kind: "change", run(tx, input) {
        const p = asParams(input), attemptId = reqString(p, "id", 128), deliveryAttempt = optInt(p, "attempt", 1, Number.MAX_SAFE_INTEGER);
        const status = p.status;
        if (status !== "delivered" && status !== "retry" && status !== "failed")
            throw new BbsError("bad_request", "invalid delivery status");
        maintain(tx);
        const a = tx.sql.one<Attempt>("SELECT * FROM cloud_attempts WHERE id=?", attemptId);
        if (!a || a.state !== "pending" || a.delivery_try !== deliveryAttempt)
            return { value: { disposition: "stale" }, audit: { detail: { attempt_id: attemptId, disposition: "stale" } } };
        tx.sql.exec("UPDATE cloud_attempts SET delivery_state=?,next_delivery_at=? WHERE id=?", status, status === "retry" ? Math.min(a.deadline_at, tx.now + tx.config.eventsRetryBaseMs) : null, a.id);
        if (status === "failed")
            failure(tx, a);
        return { value: { disposition: status }, audit: audit(a.handle, { attempt_id: a.id, delivery_status: status }) };
    } };
/**
 * Diagnostic evidence from the authenticated receiver bridge. It never changes
 * attempt phase, deadlines, ownership, or retry policy. Only the Worker calls the
 * internal Board method, after verifying its configured receiver signature.
 */
export const cloudReceiverReport: ActionDef = {
    name: "cloud_receiver_report",
    kind: "change",
    run(tx, input) {
        if (tx.actor.kind !== "system") throw denied("receiver reports require the internal authenticated bridge");
        const p = asParams(input);
        const attemptId = reqLabel(p, "attemptId", 128);
        const handle = reqLabel(p, "handle", 32);
        const state = reqLabel(p, "state", 32);
        if (!CLOUD_RECEIVER_STATES.includes(state as CloudReceiverState)) {
            throw new BbsError("bad_request", "invalid receiver report state");
        }
        const attempt = tx.sql.one<Attempt>("SELECT * FROM cloud_attempts WHERE id = ? AND handle = ?", attemptId, handle);
        const owner = attempt ? tx.sql.one<Owner>("SELECT * FROM cloud_subscriptions WHERE id = ? AND handle = ?", attempt.subscription_id, handle) : undefined;
        const current = attempt && (attempt.state === "pending" ? attempt.deadline_at > tx.now :
            attempt.state === "claimed" && attempt.lease_at! > tx.now && attempt.hard_at! > tx.now);
        if (!attempt || !current || !owner || owner.transport !== "receiver" || !validOwner(tx.sql, tx.now, owner)) {
            return { value: { disposition: "ignored" }, audit: { detail: { disposition: "ignored" } } };
        }
        const reports = JSON.parse(attempt.receiver_reports) as Record<string, unknown>;
        if (Object.hasOwn(reports, state)) {
            return { value: { disposition: "duplicate" }, audit: audit(handle, { attempt_id: attempt.id, receiver_state: state, disposition: "duplicate" }) };
        }
        const observation: Record<string, unknown> = { received_at: tx.now };
        for (const [inputKey, storedKey] of [["executionId", "execution_hash"], ["sessionId", "session_hash"]] as const) {
            if (p[inputKey] !== undefined) observation[storedKey] = tx.sha256(reqString(p, inputKey, 256));
        }
        // Never store an arbitrary provider error string: it can contain prompts,
        // credentials, paths, or private provider identifiers.
        if (p.error !== undefined) {
            const error = reqString(p, "error", 2048);
            const safe = new Set(["create_failed", "create_ambiguous", "prompt_failed", "prompt_ambiguous", "reconciliation_failed", "session_not_found", "provider_error", "receiver_reported_error"]);
            observation.error_code = safe.has(error) ? error : "provider_error";
        }
        reports[state] = observation;
        tx.sql.exec("UPDATE cloud_attempts SET receiver_reports = ? WHERE id = ?", JSON.stringify(reports), attempt.id);
        return {
            value: { disposition: "recorded" },
            audit: audit(handle, { attempt_id: attempt.id, receiver_state: state, disposition: "recorded", ...observation }),
        };
    },
};

function batchValue(tx: Tx, a: Attempt): Record<string, unknown> {
    const batch = tx.sql.one<{
        snapshot: string;
        state: string;
    }>("SELECT snapshot,state FROM cloud_batches WHERE id=?", a.batch_id!);
    if (!batch)
        conflict("batch not found");
    if (batch.state === "acked")
        return { batch_id: a.batch_id, state: "acked" };
    const snapshot = JSON.parse(batch.snapshot) as Snapshot;
    const { selection, ...content } = snapshot;
    return { batch_id: a.batch_id, state: "claimed", fence: a.fence, lease_expires_at: a.lease_at, hard_expires_at: a.hard_at, ...content, item_ids: [...(selection?.messageIds ?? []).map(n => `message:${n}`), ...(selection?.noticeIds ?? []).map(n => `notice:${n}`)], operations: tx.sql.all<{ op_id: string; result: string }>("SELECT op_id,result FROM cloud_operations WHERE batch_id=?", a.batch_id!).map(o => ({ op_id: o.op_id, result: JSON.parse(o.result) as unknown })), dispositions: tx.sql.all("SELECT item_id,disposition FROM cloud_dispositions WHERE batch_id=?", a.batch_id!) };
}
export const inboxClaim: ActionDef = { name: "inbox_claim", kind: "change", run(tx, input) {
        authorizeWork(tx);
        const p = asParams(input);
        let attemptId = reqLabel(p, "attempt_id", 128);
        const execution = reqLabel(p, "execution_id", 128), request = reqLabel(p, "request_id", 128), bound = claimant(tx.ctx);
        if (attemptId === "local") {
            for(const expired of tx.sql.all<Attempt>("SELECT * FROM cloud_attempts WHERE handle=? AND ((state='pending' AND deadline_at<=?) OR (state='claimed' AND (lease_at<=? OR hard_at<=?)))",tx.actor.handle,tx.now,tx.now,tx.now)) failure(tx,expired);

            if (!localSession(tx))
                throw denied("local claims require an authenticated adapter socket");
            const current = tx.sql.one<Attempt>("SELECT * FROM cloud_attempts WHERE handle=? AND state IN ('pending','claimed')", tx.actor.handle);
            if (current)
                attemptId = current.id;
            else {
                const h = tx.sql.one<Handle>("SELECT * FROM cloud_handles WHERE handle=?", tx.actor.handle)!;
                const bell = tx.sql.one<{
                    id: string;
                }>("SELECT id FROM doorbells WHERE handle=?", tx.actor.handle);
                if (!bell)
                    conflict("no pending wake work");
                attemptId = id(tx, "local_");
                tx.sql.exec("INSERT INTO cloud_attempts(id,handle,subscription_id,doorbell_id,state,created_at,deadline_at,batch_id) VALUES (?,?,'local',?,'pending',?,?,?)", attemptId, tx.actor.handle, bell.id, tx.now, tx.now + tx.config.cloudClaimDeadlineMs, h.batch_id);
            }
        }
        const a = tx.sql.one<Attempt>("SELECT * FROM cloud_attempts WHERE id=? AND handle=?", attemptId, tx.actor.handle);
        if (!a)
            conflict("unknown attempt");
        if (a.state === "acked" && a.execution_id === execution && a.claimant === bound && a.request_id === request)
            return { value: { batch_id: a.batch_id, state: "acked" }, audit: audit(a.handle, { attempt_id: a.id, replay: true }) };
        if (a.state === "claimed") {
            if (a.lease_at! <= tx.now || a.hard_at! <= tx.now)
                conflict("claim expired");
            if (a.execution_id !== execution || a.claimant !== bound || a.request_id !== request)
                conflict("batch already claimed by another execution");
            return { value: batchValue(tx, a), audit: audit(a.handle, { attempt_id: a.id, replay: true }) };
        }
        if (a.state !== "pending" || a.deadline_at <= tx.now)
            conflict("attempt expired or superseded");
        let batchId = a.batch_id;
        if (!batchId) {
            batchId = id(tx, "cb_");
            const snapshot = readInbox(tx, {}, false).value;
            tx.sql.exec("INSERT INTO cloud_batches(id,handle,snapshot,created_at) VALUES (?,?,?,?)", batchId, a.handle, JSON.stringify(snapshot), tx.now);
            tx.sql.exec("UPDATE cloud_handles SET batch_id=? WHERE handle=?", batchId, a.handle);
        }
        const fence = id(tx, "cf_");
        tx.sql.exec("UPDATE cloud_attempts SET state='claimed',batch_id=?,execution_id=?,claimant=?,request_id=?,fence=?,lease_at=?,hard_at=?,next_delivery_at=NULL WHERE id=?", batchId, execution, bound, request, fence, tx.now + tx.config.cloudLeaseMs, tx.now + tx.config.cloudHardCapMs, a.id);
        const updated = tx.sql.one<Attempt>("SELECT * FROM cloud_attempts WHERE id=?", a.id)!;
        return { value: batchValue(tx, updated), audit: audit(a.handle, { attempt_id: a.id, batch_id: batchId }) };
    } };
function fenced(tx: Tx, p: Record<string, unknown>): Attempt {
    authorizeWork(tx);
    const batch = reqLabel(p, "batch_id", 128), fence = reqString(p, "fence", 128);
    const a = tx.sql.one<Attempt>("SELECT * FROM cloud_attempts WHERE batch_id=? AND handle=? AND state='claimed'", batch, tx.actor.handle);
    if (!a || a.fence !== fence || a.claimant !== claimant(tx.ctx) || a.lease_at! <= tx.now || a.hard_at! <= tx.now)
        conflict("stale or foreign batch fence");
    return a;
}
export const inboxRenew: ActionDef = { name: "inbox_renew", kind: "change", run(tx, input) { const a = fenced(tx, asParams(input)); const end = Math.min(tx.now + tx.config.cloudLeaseMs, a.hard_at!); tx.sql.exec("UPDATE cloud_attempts SET lease_at=? WHERE id=?", end, a.id); return { value: { batch_id: a.batch_id, lease_expires_at: end, hard_expires_at: a.hard_at }, audit: audit(a.handle, { batch_id: a.batch_id, lease_expires_at: end }) }; } };
export function inboxMutation(tx: Tx, input: unknown, actions: Readonly<Record<string, ActionDef>>): ActionOutcome {
    const p = asParams(input), a = fenced(tx, p), op = reqLabel(p, "op_id", 128), name = reqLabel(p, "action", 64), args = asParams(p.args);
    if (!MUTATIONS.has(name))
        throw denied("action is not a fenced coordinator mutation");
    const def = actions[name];
    if (!def)
        throw denied("unknown coordinator mutation");
    const payload = tx.sha256(JSON.stringify([name, canonical(args)]));
    const old = tx.sql.one<{
        payload_hash: string;
        result: string;
        audit: string;
    }>("SELECT payload_hash,result,audit FROM cloud_operations WHERE batch_id=? AND op_id=?", a.batch_id!, op);
    if (old) {
        if (old.payload_hash !== payload)
            conflict("operation ID was already used with different inputs");
        const target = JSON.parse(old.audit) as AuditTarget;
        return { value: JSON.parse(old.result) as unknown, audit: { ...target, detail: {...target.detail, batch_id:a.batch_id,op_id:op,original_action:name,replay:true} } };
    }
    const n = tx.sql.one<{
        n: number;
    }>("SELECT COUNT(*) n FROM cloud_operations WHERE batch_id=?", a.batch_id!)!.n;
    if (n >= tx.config.cloudMaxOperationsPerBatch)
        throw new BbsError("rate_limited", "batch operation limit reached");
    const outcome = def.run(tx, args);
    tx.sql.exec("INSERT INTO cloud_operations(batch_id,op_id,payload_hash,result,audit) VALUES (?,?,?,?,?)", a.batch_id!, op, payload, JSON.stringify(outcome.value), JSON.stringify(outcome.audit ?? {}));
    return { ...outcome, auditAction: "inbox_act", audit: { ...outcome.audit, detail: { ...outcome.audit?.detail, batch_id: a.batch_id, op_id: op, original_action: name } } };
}
/** Validate ownership before any external cold-store read. No body enters the client payload. */
export function inboxColdTarget(tx: Tx, input: unknown): { topic: string; key: string } | null {
    const p=asParams(input),a=fenced(tx,p);
    if(reqLabel(p,"action",64)!=="topic_unarchive")return null;
    const op=reqLabel(p,"op_id",128);
    if(tx.sql.one("SELECT op_id FROM cloud_operations WHERE batch_id=? AND op_id=?",a.batch_id!,op))return null;
    return coldRestoreKey(tx.sql,tx.actor.handle,p.args)??null;
}

function canonical(value: unknown): unknown { if (Array.isArray(value))
    return value.map(canonical); if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])); return value; }
export const inboxAck: ActionDef = { name: "inbox_ack", kind: "change", run(tx, input) {
        const p = asParams(input);
        authorizeWork(tx);
        const terminal = tx.sql.one<Attempt>("SELECT * FROM cloud_attempts WHERE batch_id=? AND handle=? AND state='acked'", reqLabel(p, "batch_id", 128), tx.actor.handle);
        if (terminal) {
            if (terminal.claimant !== claimant(tx.ctx) || terminal.fence !== tx.sha256(reqString(p, "fence", 128)))
                conflict("stale or foreign batch fence");
            const stored = tx.sql.all<{
                item_id: string;
                disposition: string;
            }>("SELECT item_id,disposition FROM cloud_dispositions WHERE batch_id=? ORDER BY item_id", terminal.batch_id!);
            if (!Array.isArray(p.dispositions))
                throw new BbsError("bad_request", "dispositions must be an array");
            const given = p.dispositions.map(x => { const d = asParams(x); return { item_id: reqLabel(d, "item_id", 128), disposition: reqString(d, "reason", 2000) }; }).sort((a, b) => a.item_id.localeCompare(b.item_id));
            if (JSON.stringify(stored) !== JSON.stringify(given))
                conflict("acknowledgment replay has different dispositions");
            return { value: { batch_id: terminal.batch_id, state: "acked" }, audit: audit(terminal.handle, { batch_id: terminal.batch_id, replay: true }) };
        }
        const a = fenced(tx, p), batchId = a.batch_id!;
        const row = tx.sql.one<{
            snapshot: string;
        }>("SELECT snapshot FROM cloud_batches WHERE id=?", batchId)!;
        const snap = JSON.parse(row.snapshot) as Snapshot;
        const selection = snap.selection!;
        const ids = [...selection.messageIds.map(n => `message:${n}`), ...selection.noticeIds.map(n => `notice:${n}`)];
        if (!Array.isArray(p.dispositions) || p.dispositions.length !== ids.length)
            throw new BbsError("bad_request", "ack requires a disposition for every batch item");
        const remaining = new Set(ids);
        for (const raw of p.dispositions) {
            const d = asParams(raw), item = reqLabel(d, "item_id", 128), reason = reqString(d, "reason", 2000);
            if (!remaining.delete(item) || !reason.trim())
                throw new BbsError("bad_request", "invalid or duplicate item disposition");
            tx.sql.exec("INSERT INTO cloud_dispositions(batch_id,item_id,disposition) VALUES (?,?,?)", batchId, item, reason);
        }
        for (const topic of selection.wakeTopics)
            tx.sql.exec("UPDATE subscriptions SET last_read_seq=MAX(last_read_seq,?) WHERE handle=? AND topic=?", snap.wake_through_seq, a.handle, topic);
        for (const topic of selection.digestTopics)
            tx.sql.exec("UPDATE subscriptions SET last_read_seq=MAX(last_read_seq,?) WHERE handle=? AND topic=?", snap.digest_through_seq, a.handle, topic);
        tx.sql.exec("INSERT INTO mention_cursors(handle,seq) VALUES (?,?) ON CONFLICT(handle) DO UPDATE SET seq=MAX(seq,excluded.seq)", a.handle, snap.wake_through_seq);
        for (const notice of selection.noticeIds)
            tx.sql.exec("DELETE FROM notices WHERE handle=? AND id=?", a.handle, notice);
        tx.sql.exec("UPDATE notice_drops SET n=MAX(0,n-?) WHERE handle=?", snap.dropped_notices, a.handle);
        tx.sql.exec("UPDATE cloud_batches SET state='acked',acked_at=? WHERE id=?", tx.now, batchId);
        tx.sql.exec("UPDATE cloud_attempts SET state='acked',fence=?,next_delivery_at=NULL WHERE id=?", tx.sha256(a.fence!), a.id);
        tx.sql.exec("UPDATE cloud_handles SET batch_id=NULL,cycle_attempts=0,next_at=NULL WHERE handle=?", a.handle);
        // Replace the old bell only after proving which work remains; arrivals during processing are not acknowledged.
        tx.sql.exec("DELETE FROM doorbells WHERE handle=?", a.handle);
        tx.sql.exec("DELETE FROM timers WHERE kind='doorbell' AND ref=?", a.handle);
        const rest = readInbox(tx, {}, false).value;
        const wakeRemains = rest.wake.length > 0 || rest.notices.some(n => n.wake === true) || !!tx.sql.one("SELECT 1 FROM subscriptions s JOIN messages m ON m.topic=s.topic WHERE s.handle=? AND s.level='wake' AND m.seq>s.last_read_seq AND m.author<>? LIMIT 1", a.handle, a.handle);
        if (wakeRemains)
            rearmDoorbell(tx, a.handle, tx.config.inboxTruncatedRingMs);
        return { value: { batch_id: batchId, state: "acked" }, audit: audit(a.handle, { batch_id: batchId, items: ids.length }) };
    } };
export const cloudStatus: ActionDef = { name: "cloud_status", kind: "read", run(tx, input) {
        const p = asParams(input);
        const handle = p.handle === undefined ? tx.actor.handle : resolveHandle(tx.sql, reqLabel(p, "handle", 32));
        if (handle !== tx.actor.handle)
            admin(tx);
        const h = tx.sql.one("SELECT handle,paused,reason,next_at,cycle_attempts,batch_id FROM cloud_handles WHERE handle=?", handle);
        const attempts = tx.sql.all("SELECT id AS attempt_id,doorbell_id,state,created_at,deadline_at,delivery_state,batch_id,lease_at AS lease_expires_at,hard_at AS hard_expires_at,receiver_reports FROM cloud_attempts WHERE handle=? ORDER BY created_at DESC LIMIT 10", handle);
        return { value: { mode: h ? "explicit_ack" : "legacy", ...h, subscription: tx.sql.one("SELECT id,transport,expires_at FROM cloud_subscriptions WHERE handle=?", handle) ?? null, attempts: attempts.map(attempt => ({ ...attempt, receiver_reports: JSON.parse(String(attempt.receiver_reports)) as Record<string, unknown> })) }, audit: audit(handle) };
    } };
