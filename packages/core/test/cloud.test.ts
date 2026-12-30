// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0
import { callToolWithCold, exportColdTopics, MemoryColdStore } from "../src/cold.ts";
import { takeSessionArg } from "../src/tools.ts";
import { describe, expect, it } from "vitest";
import { cloudSubscriptionId, PUBLIC_ACTIONS, type CloudDelivery } from "../src/index.ts";
import type { ActResult, CallContext } from "../src/types.ts";
import { ADMIN, makeBoard, sha256 } from "./helpers.ts";
function value<T>(r: ActResult<T> | null): T { if (!r || !r.ok)
    throw new Error(r && !r.ok ? r.error.message : "null result"); return r.value; }
function setup(config = {}) {
    const f = makeBoard({ config: { cloudClaimDeadlineMs: 1000, cloudLeaseMs: 1000, cloudHardCapMs: 3000, cloudRetryFirstMs: 100, cloudRetrySecondMs: 200, cloudRetryJitterPercent: 0, ...config } });
    f.addUser("coordinator");
    f.addUser("peer");
    value(f.board.act(f.ctx("coordinator"), "topic_create", { name: "work", description: "Work" }));
    f.sql.exec("INSERT INTO oauth_grants(id,client_id,client_name,client_host,handle,approved_by,created_at,renewed_at,expires_at) VALUES ('grant','https://app.example/id','App','app.example','coordinator',?,?,?,?)", ADMIN, f.clock.t, f.clock.t, f.clock.t + 30 * 86400000);
    const context: CallContext = { handle: "coordinator", via: "mcp", oauthGrant: "grant" };
    value(f.board.act({ handle: ADMIN, via: "cli" }, "admin_cloud_enable", { handle: "coordinator" }));
    const joined = value(f.board.act<{
        session: string;
    }>(context, "join", {}));
    const ctx = { ...context, session: joined.session };
    const sub = { ownerSessionId: joined.session, id: cloudSubscriptionId(sha256, "grant", sha256("callback")), callbackHash: sha256("callback"), encryptedDelivery: "encrypted" };
    value(f.board.cloudSubscribe(context, sub));
    const post = (body = "hello", topic = "work") => value(f.board.act(f.ctx("peer"), "post", { topic, body }));
    const delivery = () => { f.clock.advance(f.board.config.doorbellDebounceMs); return value(f.board.cloudClaimDeliveries()).deliveries[0]!; };
    const claim = (d: CloudDelivery, execution = "run", request = "claim") => value(f.board.act<Record<string, unknown>>(ctx, "inbox_claim", { attempt_id: d.attemptId, execution_id: execution, request_id: request }));
    return { ...f, ctx, context, sub, post, delivery, claim };
}
function dispositions(batch: Record<string, unknown>) { return (batch.item_ids as string[]).map(item_id => ({ item_id, reason: "durably handled" })); }
describe("explicit-ack cloud inbox", () => {
    it("refuses role changes through a fresh join while allowing joins without role", () => {
        const f = setup();
        const before = f.sql.one("SELECT role,role_set_by FROM users WHERE handle='coordinator'");
        const sessions = f.sql.all("SELECT id FROM sessions WHERE handle='coordinator'");
        expect(f.board.act(f.context, "join", { role: "unfenced" })).toMatchObject({
            ok: false, error: { code: "forbidden" },
        });
        expect(f.sql.one("SELECT role,role_set_by FROM users WHERE handle='coordinator'")).toEqual(before);
        expect(f.sql.all("SELECT id FROM sessions WHERE handle='coordinator'")).toEqual(sessions);
        expect(f.board.act(f.context, "join", {}).ok).toBe(true);
    });
    it("refuses role changes through a bound rejoin and retains fenced role updates", () => {
        const f = setup();
        const before = f.sql.one("SELECT role,role_set_by FROM users WHERE handle='coordinator'");
        expect(f.board.act(f.ctx, "join", { role: "unfenced" })).toMatchObject({
            ok: false, error: { code: "forbidden" },
        });
        expect(f.sql.one("SELECT role,role_set_by FROM users WHERE handle='coordinator'")).toEqual(before);
        expect(value(f.board.act<{ session: string }>(f.ctx, "join", {})).session).toBe(f.ctx.session);
        f.post();
        const batch = f.claim(f.delivery());
        value(f.board.act(f.ctx, "inbox_act", {
            batch_id: batch.batch_id, fence: batch.fence, op_id: "role",
            action: "role_set", args: { role: "fenced" },
        }));
        expect(f.sql.one("SELECT role FROM users WHERE handle='coordinator'")).toMatchObject({ role: "fenced" });
    });
    it("claims without read marks; fences writes and acknowledges only the snapshot", () => {
        const f = setup();
        f.post();
        const d = f.delivery();
        expect(d).toBeDefined();
        const batch = f.claim(d);
        expect(f.sql.one<{
            n: number;
        }>("SELECT last_read_seq n FROM subscriptions WHERE handle='coordinator' AND topic='work'")!.n).toBe(0);
        expect(f.board.act(f.ctx, "inbox", {}).ok).toBe(false);
        expect(f.board.act(f.ctx, "post", { topic: "work", body: "unfenced" }).ok).toBe(false);
        const mutation = { batch_id: batch.batch_id, fence: batch.fence, op_id: "reply", action: "post", args: { topic: "work", body: "response" } };
        const result = value(f.board.act(f.ctx, "cloud_status", {}));
        expect(result).toBeDefined();
        const once = value(f.board.act(f.ctx, "inbox_act", mutation));
        expect(value(f.board.act(f.ctx, "inbox_act", mutation))).toEqual(once);
        f.post("later");
        const ack = { batch_id: batch.batch_id, fence: batch.fence, dispositions: dispositions(batch) };
        expect(value(f.board.act(f.ctx, "inbox_ack", ack))).toMatchObject({ state: "acked" });
        expect(value(f.board.act(f.ctx, "inbox_ack", ack))).toMatchObject({ state: "acked" });
        expect(f.board.act(f.ctx, "inbox_act", mutation).ok).toBe(false);
        const next = f.delivery();
        expect(f.claim(next, "next", "next").wake).toEqual(expect.arrayContaining([expect.objectContaining({ body: "later" })]));
    });
    it("acknowledges scanned wake topics and delivers the next topic window", () => {
        const f = setup({ maxSubscriptionsPerUser: 2 });
        for (const topic of ["z1", "z2"]) {
            f.sql.exec("INSERT INTO topics (name, created_by, last_activity_at) VALUES (?, 'peer', 0)", topic);
            f.sql.exec("INSERT INTO subscriptions (handle, topic, level) VALUES ('coordinator', ?, 'wake')", topic);
        }
        f.post("work");
        for (const topic of ["z1", "z2"]) f.post(topic, topic);
        const readMarks = () => f.sql.all<{ topic: string; last_read_seq: number }>(
            "SELECT topic, last_read_seq FROM subscriptions WHERE handle = 'coordinator' AND level = 'wake' ORDER BY topic",
        );
        const ack = (batch: Record<string, unknown>) => value(f.board.act(f.ctx, "inbox_ack", {
            batch_id: batch.batch_id, fence: batch.fence, dispositions: dispositions(batch),
        }));
        const before = readMarks();
        const first = f.claim(f.delivery());
        expect(first.wake).toEqual([expect.objectContaining({ body: "work" }), expect.objectContaining({ body: "z1" })]);
        expect(readMarks()).toEqual(before);
        expect(ack(first)).toMatchObject({ state: "acked" });
        expect(readMarks().find(mark => mark.topic === "z2")).toEqual(before.find(mark => mark.topic === "z2"));

        const second = f.claim(f.delivery(), "next", "next");
        expect(second.wake).toEqual([expect.objectContaining({ body: "z2" })]);
        expect(ack(second)).toMatchObject({ state: "acked" });
        expect(f.sql.one("SELECT id FROM doorbells WHERE handle = 'coordinator'")).toBeUndefined();
    });
    it("refuses another execution or session and mismatched operation replay", () => {
        const f = setup();
        f.post();
        const d = f.delivery();
        const batch = f.claim(d);
        expect(f.board.act(f.ctx, "inbox_claim", { attempt_id: d.id, execution_id: "other", request_id: "claim" }).ok).toBe(false);
        const another = value(f.board.act<{
            session: string;
        }>(f.context, "join", {}));
        expect(f.board.act({ ...f.context, session: another.session }, "inbox_claim", { attempt_id: d.id, execution_id: "run", request_id: "claim" }).ok).toBe(false);
        const m = { batch_id: batch.batch_id, fence: batch.fence, op_id: "reply", action: "post", args: { topic: "work", body: "one" } };
        value(f.board.act(f.ctx, "inbox_act", m));
        expect(f.board.act(f.ctx, "inbox_act", { ...m, args: { topic: "work", body: "two" } }).ok).toBe(false);
    });
    it("retains batch and ledger after expiry, refuses stale fences, and caps recovery", () => {
        const f = setup();
        f.post();
        const first = f.delivery();
        const batch = f.claim(first);
        value(f.board.act(f.ctx, "inbox_act", { batch_id: batch.batch_id, fence: batch.fence, op_id: "reply", action: "post", args: { topic: "work", body: "once" } }));
        f.clock.advance(1001);
        value(f.board.cloudClaimDeliveries());
        expect(f.board.act(f.ctx, "inbox_renew", { batch_id: batch.batch_id, fence: batch.fence }).ok).toBe(false);
        f.clock.advance(100);
        const second = value(f.board.cloudClaimDeliveries()).deliveries[0]!;
        const retry = f.claim(second, "retry", "retry");
        expect(retry.batch_id).toBe(batch.batch_id);
        expect(retry.fence).not.toBe(batch.fence);
        // The result is the value the first run got, not JSON text, so its times are converted like any other result's.
        expect(retry.operations).toEqual([{ op_id: "reply", result: expect.objectContaining({ topic: "work" }) }]);
        f.clock.advance(1001);
        value(f.board.cloudClaimDeliveries());
        f.clock.advance(200);
        const third = value(f.board.cloudClaimDeliveries()).deliveries[0]!;
        expect(third).toBeDefined();
        f.clock.advance(1001);
        value(f.board.cloudClaimDeliveries());
        expect(value(f.board.act<Record<string, unknown>>(f.ctx, "cloud_status", {})).paused).toBe(1);
        f.post("new arrival");
        f.clock.advance(3600000);
        expect(f.board.cloudClaimDeliveries()).toBeNull();
        expect(value(f.board.act<Record<string, unknown>>(f.ctx, "cloud_status", {})).cycle_attempts).toBe(3);
        expect(f.board.act(f.ctx, "admin_cloud_resume", { handle: "coordinator" }).ok).toBe(false);
        value(f.board.act({ handle: ADMIN, via: "cli" }, "admin_cloud_resume", { handle: "coordinator" }));
        expect(value(f.board.cloudClaimDeliveries()).deliveries).toHaveLength(1);
    });
    it("bounds renewals by a hard cap", () => {
        const f = setup();
        f.post();
        const b = f.claim(f.delivery());
        const hard = b.hard_expires_at;
        for (let n = 0; n < 3; n++) {
            f.clock.advance(900);
            expect(value(f.board.act<Record<string, unknown>>(f.ctx, "inbox_renew", { batch_id: b.batch_id, fence: b.fence })).hard_expires_at).toBe(hard);
        }
        f.clock.advance(301);
        expect(f.board.act(f.ctx, "inbox_renew", { batch_id: b.batch_id, fence: b.fence }).ok).toBe(false);
    });
    it("invalidates delivery and active authority on grant revoke or ciphertext rotation", () => {
        const f = setup();
        f.post();
        const d = f.delivery();
        expect(f.board.cloudSubscriptionAllowed(d)).toBe(true);
        value(f.board.cloudSubscribe(f.context, { ...f.sub, encryptedDelivery: "rotated" }));
        expect(f.board.cloudSubscriptionAllowed(d)).toBe(false);
        const b = f.claim(d);
        f.sql.exec("DELETE FROM oauth_grants WHERE id='grant'");
        expect(f.board.act(f.ctx, "inbox_renew", { batch_id: b.batch_id, fence: b.fence }).ok).toBe(false);
        expect(f.board.cloudSubscriptionAllowed(d)).toBe(false);
    });
});

describe("cloud recovery boundaries", () => {
    it("accepts one owner chat only and does not expose authority in status or audit", () => {
        const f = setup();
        const other = value(f.board.act<{session:string}>(f.context, "join", {}));
        expect(f.board.cloudSubscribe(f.context, {...f.sub, ownerSessionId:other.session}).ok).toBe(false);
        f.post();const delivery=f.delivery();
        expect(f.board.act({...f.context,session:other.session},"inbox_claim",{attempt_id:delivery.id,execution_id:"other",request_id:"other"}).ok).toBe(false);
        expect(value(f.board.cloudUnsubscribe(f.context,{id:f.sub.id,ownerSessionId:other.session})).removed).toBe(false);
        const batch=f.claim(delivery);
        const status=JSON.stringify(value(f.board.act(f.ctx,"cloud_status",{})));
        expect(status).not.toContain(String(batch.fence));expect(status).not.toContain(f.ctx.session);
        expect(JSON.stringify(f.auditRows())).not.toContain(String(batch.fence));expect(JSON.stringify(f.auditRows())).not.toContain("encrypted");
        expect(value(f.board.act({handle:ADMIN,via:"cli"},"cloud_status",{handle:"coordinator"}))).toMatchObject({mode:"explicit_ack"});
    });
    it("defers over budget without spending an attempt and consumes a human mention once", () => {
        const f=setup({wakeBudgetPerHour:1});f.post();const first=f.delivery();
        f.clock.advance(1001);value(f.board.cloudClaimDeliveries());f.clock.advance(100);
        expect(value(f.board.cloudClaimDeliveries()).deliveries).toHaveLength(0);
        expect(value(f.board.act<Record<string,unknown>>(f.ctx,"cloud_status",{})).cycle_attempts).toBe(1);
        value(f.board.act({handle:ADMIN,via:"cli"},"post",{topic:"work",body:"@coordinator please handle"}));
        // A new human mention must wake a budget-deferred pending cycle promptly.
        f.clock.advance(f.board.config.doorbellDebounceMs);

        const second=value(f.board.cloudClaimDeliveries()).deliveries[0]!;expect(second).toBeDefined();
        f.clock.advance(1001);value(f.board.cloudClaimDeliveries());f.clock.advance(200);
        expect(value(f.board.cloudClaimDeliveries()).deliveries).toHaveLength(0);
        expect(value(f.board.act<Record<string,unknown>>(f.ctx,"cloud_status",{})).cycle_attempts).toBe(2);
        expect(f.board.act(f.ctx,"inbox_claim",{attempt_id:first.id,execution_id:"late",request_id:"late"}).ok).toBe(false);
    });
    it("persists bounded jitter and deadlines independently of webhook receipt",()=>{
        const f=setup({cloudRetryJitterPercent:20});f.post();const d=f.delivery();
        const before=f.clock.t;f.clock.advance(1001);value(f.board.cloudClaimDeliveries());
        const h=value(f.board.act<Record<string,unknown>>(f.ctx,"cloud_status",{}));
        expect(h.next_at).toBeGreaterThanOrEqual(before+1001+100);expect(h.next_at).toBeLessThanOrEqual(before+1001+120);
        expect(value(f.board.act<Record<string,unknown>>(f.ctx,"cloud_status",{})).next_at).toBe(h.next_at);
        expect(value(f.board.cloudFinishDelivery({id:d.id,attempt:d.attempt,status:"delivered"})).disposition).toBe("stale");
    });
    it("drains through a compatible local adapter without clearing the cloud breaker",()=>{
        const f=setup();f.post();f.sql.exec("UPDATE cloud_handles SET paused=1,reason='recovery_exhausted' WHERE handle='coordinator'");
        // The adapter transport establishes this socket/session fact before claim.
        const local=value(f.board.act<{session:string}>({handle:"coordinator",via:"api"},"join",{}));
        f.sql.exec("UPDATE sessions SET ws_open=1 WHERE id=?",local.session);
        const ctx:CallContext={handle:"coordinator",via:"api",session:local.session};
        const b=value(f.board.act<Record<string,unknown>>(ctx,"inbox_claim",{attempt_id:"local",execution_id:"local",request_id:"local"}));
        value(f.board.act(ctx,"inbox_ack",{batch_id:b.batch_id,fence:b.fence,dispositions:dispositions(b)}));
        expect(value(f.board.act<Record<string,unknown>>(ctx,"cloud_status",{})).paused).toBe(1);
        expect(f.board.act(ctx,"inbox",{}).ok).toBe(false);
    });
    it("does not schedule receiver deliveries on the MCP consumer",()=>{
        const f=setup();value(f.board.cloudUnsubscribe(f.context,{id:f.sub.id,ownerSessionId:f.ctx.session}));
        value(f.board.cloudRegisterReceiver({handle:ADMIN,via:"cli"},{handle:"coordinator",id:"receiver",callbackHash:sha256("receiver"),encryptedDelivery:"receiver-opaque"}));
        value(f.board.act({handle:ADMIN,via:"cli"},"admin_cloud_resume",{handle:"coordinator"}));f.post();f.clock.advance(5000);
        expect(f.board.cloudNextDue()).toBeNull();expect(f.board.cloudClaimDeliveries()).toBeNull();
        expect(value(f.board.cloudClaimDeliveries({transport:"receiver"})).deliveries).toHaveLength(1);
    });
});

describe("cloud edge-case regressions", () => {
  it("lets the session that holds an events stream claim local work, under its own grant only", () => {
    const f=setup();f.post();
    const args={attempt_id:"local",execution_id:"one",request_id:"one"};
    expect(f.board.act(f.ctx,"inbox_claim",args).ok).toBe(false);
    f.sql.exec("UPDATE sessions SET ws_open=1 WHERE id=?",f.ctx.session!);
    f.sql.exec("INSERT INTO oauth_grants(id,client_id,client_name,client_host,handle,approved_by,created_at,renewed_at,expires_at) SELECT 'grant-2',client_id,client_name,client_host,handle,approved_by,created_at,renewed_at,expires_at FROM oauth_grants WHERE id='grant'");
    expect(f.board.act({...f.ctx,oauthGrant:"grant-2"},"inbox_claim",args).ok).toBe(false);
    expect(value(f.board.act(f.ctx,"inbox_claim",args))).toMatchObject({state:"claimed"});
  });
  it("recovers a local expired lease without a cloud pump and preserves local authority when cloud owner expires", () => {
    const f=setup();f.post();
    const local=value(f.board.act<{session:string}>({handle:"coordinator",via:"api"},"join",{}));
    f.sql.exec("UPDATE sessions SET ws_open=1 WHERE id=?",local.session);
    const ctx:CallContext={handle:"coordinator",via:"api",session:local.session};
    const first=value(f.board.act<Record<string,unknown>>(ctx,"inbox_claim",{attempt_id:"local",execution_id:"one",request_id:"one"}));
    f.clock.advance(1001);
    const second=value(f.board.act<Record<string,unknown>>(ctx,"inbox_claim",{attempt_id:"local",execution_id:"two",request_id:"two"}));
    expect(second.batch_id).toBe(first.batch_id);expect(second.fence).not.toBe(first.fence);
    f.sql.exec("UPDATE cloud_subscriptions SET expires_at=?",f.clock.t);
    value(f.board.cloudClaimDeliveries());
    expect(value(f.board.act(ctx,"inbox_renew",{batch_id:second.batch_id,fence:second.fence}))).toMatchObject({batch_id:second.batch_id});
    expect(f.board.act(ctx,"inbox_renew",{batch_id:first.batch_id,fence:first.fence}).ok).toBe(false);
  });
  it("redacts connector session authority in coordinator audit results while humans retain original rows",()=>{
    const f=setup();f.sql.exec("UPDATE users SET is_coordinator=1 WHERE handle='coordinator'");
    const other=value(f.board.act<{session:string}>(f.context,"join",{}));
    const agentAudit=value(f.board.act<Record<string,unknown>>({...f.context,session:other.session},"audit",{}));
    expect(agentAudit.sessions_redacted).toBe(true);expect(JSON.stringify(agentAudit)).not.toContain(f.ctx.session);
    const humanAudit=value(f.board.act({handle:ADMIN,via:"cli"},"audit",{}));
    expect(JSON.stringify(humanAudit)).toContain(f.ctx.session);
  });
  it("does not spend an acknowledged human mention on unrelated future recovery",()=>{
    const f=setup({wakeBudgetPerHour:1});
    value(f.board.act({handle:ADMIN,via:"cli"},"post",{topic:"work",body:"@coordinator old human request"}));
    const b=f.claim(f.delivery());value(f.board.act(f.ctx,"inbox_ack",{batch_id:b.batch_id,fence:b.fence,dispositions:dispositions(b)}));
    f.post("new peer work");f.clock.advance(5000);
    expect(value(f.board.cloudClaimDeliveries()).deliveries).toHaveLength(0);
    expect(value(f.board.act<Record<string,unknown>>(f.ctx,"cloud_status",{})).cycle_attempts).toBe(0);
  });
  it("retains notice snapshot contents despite ordinary source-notice pruning",()=>{
    const f=setup();f.post();
    f.sql.exec("INSERT INTO notices(handle,kind,reason,wake,detail,created_at) VALUES ('coordinator','task','task_assigned',1,?,?)",JSON.stringify({task:123,title:"important"}),f.clock.t);
    const b=f.claim(f.delivery());
    f.sql.exec("DELETE FROM notices WHERE handle='coordinator'");
    f.clock.advance(1001);value(f.board.cloudClaimDeliveries());f.clock.advance(100);
    const d=value(f.board.cloudClaimDeliveries()).deliveries[0]!;const retry=f.claim(d,"retry","retry");
    expect(retry.notices).toEqual(b.notices);expect(retry.item_ids).toEqual(b.item_ids);
  });
  it("rolls back a failed fenced mutation without recording an operation",()=>{
    const f=setup();f.post();const b=f.claim(f.delivery());
    expect(f.board.act(f.ctx,"inbox_act",{batch_id:b.batch_id,fence:b.fence,op_id:"bad",action:"post",args:{topic:"missing",body:"not posted"}}).ok).toBe(false);
    expect(f.sql.all("SELECT * FROM cloud_operations")).toEqual([]);
    expect(f.sql.one("SELECT seq FROM messages WHERE body='not posted'")).toBeUndefined();
  });
});

describe("webhook delivery pitfalls (renewal secrets, lost deliveries, duplicates)", () => {
  it("signs a retry with the renewed callback secret, keeping the same event id", () => {
    // A receiver that changes its signing secret on renewal must not strand a
    // delivery queued under the old one: each retry reads the current ciphertext.
    const f = setup({ cloudClaimDeadlineMs: 5000 });
    f.post();
    const first = f.delivery();
    expect(first.encryptedDelivery).toBe("encrypted");
    value(f.board.cloudSubscribe(f.context, { ...f.sub, encryptedDelivery: "renewed" }));
    expect(f.board.cloudSubscriptionAllowed(first)).toBe(false);
    expect(value(f.board.cloudFinishDelivery({ id: first.id, attempt: first.attempt, status: "retry" })).disposition).toBe("retry");
    f.clock.advance(f.board.config.eventsRetryBaseMs);
    const retry = value(f.board.cloudClaimDeliveries()).deliveries[0]!;
    expect(retry).toMatchObject({ id: first.id, eventId: first.eventId, encryptedDelivery: "renewed", attempt: first.attempt + 1 });
    expect(f.board.cloudSubscriptionAllowed(retry)).toBe(true);
    // A late answer to the old send cannot overwrite the current try.
    expect(value(f.board.cloudFinishDelivery({ id: first.id, attempt: first.attempt, status: "delivered" })).disposition).toBe("stale");
  });
  it("re-offers work whose webhook was accepted but never claimed, under a new event id", () => {
    // A 2xx only records receipt. If the receiver loses the event after
    // answering, the claim deadline starts a new attempt for the same work.
    const f = setup();
    f.post("needs an answer");
    const first = f.delivery();
    value(f.board.cloudFinishDelivery({ id: first.id, attempt: first.attempt, status: "delivered" }));
    f.clock.advance(1001);
    value(f.board.cloudClaimDeliveries());
    f.clock.advance(100);
    const second = value(f.board.cloudClaimDeliveries()).deliveries[0]!;
    expect(second.eventId).not.toBe(first.eventId);
    expect(second.doorbellId).toBe(first.doorbellId);
    expect(f.claim(second).wake).toEqual([expect.objectContaining({ body: "needs an answer" })]);
  });
  it("treats a duplicate delivery of one event as the same claim, and keeps later arrivals for the next attempt", () => {
    const f = setup();
    f.post("first");
    const d = f.delivery();
    const batch = f.claim(d);
    f.post("second");
    // The same event delivered twice: the same execution's retry replays the batch.
    const again = f.claim(d);
    expect(again.batch_id).toBe(batch.batch_id);
    expect(again.item_ids).toEqual(batch.item_ids);
    expect(batch.wake).toEqual([expect.objectContaining({ body: "first" })]);
    value(f.board.act(f.ctx, "inbox_ack", { batch_id: batch.batch_id, fence: batch.fence, dispositions: dispositions(batch) }));
    // The arrival during processing was not merged into the acknowledged batch.
    const next = f.claim(f.delivery(), "next", "next");
    expect(next.wake).toEqual([expect.objectContaining({ body: "second" })]);
  });
});

describe("cloud integration guards",()=>{
  it("pins the designated idle session across subscription refresh and releases it after expiry",()=>{
    const f=setup();
    f.clock.advance(23*60*60_000);
    value(f.board.cloudSubscribe(f.context,{...f.sub,ttlMs:2*24*60*60_000}));
    f.clock.advance(2*60*60_000);f.board.runDueTimers();
    expect(f.sql.one<{state:string}>("SELECT state FROM sessions WHERE id=?",f.ctx.session)!.state).not.toBe("gone");
    f.post();const batch=f.claim(f.delivery());expect(batch.state).toBe("claimed");
    f.clock.advance(3*24*60*60_000);f.board.runDueTimers();
    expect(f.sql.one<{state:string}>("SELECT state FROM sessions WHERE id=?",f.ctx.session)!.state).toBe("gone");
  });
  it("sets a topic's standing through inbox_act once per operation id, and refuses reuse and archived topics",()=>{
    const f=setup();f.post();const b=f.claim(f.delivery());
    const op={batch_id:b.batch_id,fence:b.fence,op_id:"stand",action:"topic_standing",args:{topic:"work",standing:"Parser done; next: CLI."}};
    const once=value(f.board.act(f.ctx,"inbox_act",op));
    expect(f.sql.one("SELECT standing,standing_by FROM topics WHERE name='work'")).toEqual({standing:"Parser done; next: CLI.",standing_by:"coordinator"});
    const audits=()=>f.sql.all("SELECT seq FROM audit WHERE action='inbox_act' AND result='ok'").length;
    const written=f.sql.one<{standing_at:number}>("SELECT standing_at FROM topics WHERE name='work'")!.standing_at;
    const count=audits();
    expect(value(f.board.act(f.ctx,"inbox_act",op))).toEqual(once);
    expect(audits()).toBe(count+1);
    expect(f.sql.one<{standing_at:number}>("SELECT standing_at FROM topics WHERE name='work'")!.standing_at).toBe(written);
    expect(f.board.act(f.ctx,"inbox_act",{...op,args:{topic:"work",standing:"Something else."}}).ok).toBe(false);
    expect(f.sql.one<{standing:string}>("SELECT standing FROM topics WHERE name='work'")!.standing).toBe("Parser done; next: CLI.");
    f.sql.exec("UPDATE topics SET state='archived' WHERE name='work'");
    const archived=f.board.act(f.ctx,"inbox_act",{batch_id:b.batch_id,fence:b.fence,op_id:"stand2",action:"topic_standing",args:{topic:"work",standing:"Late."}});
    expect(archived).toMatchObject({ok:false,error:{code:"conflict"}});
    expect(f.sql.one<{standing:string}>("SELECT standing FROM topics WHERE name='work'")!.standing).toBe("Parser done; next: CLI.");
  });
  it("lets a cloud moderator keep a topic's guide current through inbox_act, and no other new topic change",()=>{
    const f=setup();f.post();const b=f.claim(f.delivery());
    f.sql.exec("UPDATE topics SET moderator='coordinator' WHERE name='work'");
    value(f.board.act(f.ctx,"inbox_act",{batch_id:b.batch_id,fence:b.fence,op_id:"guide",action:"topic_guide_set",args:{topic:"work",guide:"Small commits."}}));
    expect(f.sql.one<{guide:string}>("SELECT guide FROM topics WHERE name='work'")!.guide).toBe("Small commits.");
    for(const [op_id,action,args] of [["mg","topic_moderator_guide_set",{topic:"work",guide:"x"}],["am","admin_topic_moderator",{topic:"work",off:true}]] as const){
      expect(f.board.act(f.ctx,"inbox_act",{batch_id:b.batch_id,fence:b.fence,op_id,action,args}).ok).toBe(false);
    }
  });
  it("preserves underlying action audit targets on effects and logical replays",()=>{
    const f=setup();f.post();const b=f.claim(f.delivery());
    const op={batch_id:b.batch_id,fence:b.fence,op_id:"create",action:"task_create",args:{topic:"work",title:"durable task"}};
    value(f.board.act(f.ctx,"inbox_act",op));value(f.board.act(f.ctx,"inbox_act",op));
    const rows=f.sql.all<{target_type:string;topic:string;detail:string}>("SELECT target_type,topic,detail FROM audit WHERE action='inbox_act' AND result='ok'");
    expect(rows).toHaveLength(2);for(const row of rows){expect(row.target_type).toBe("task");expect(row.topic).toBe("work");expect(JSON.parse(row.detail)).toMatchObject({original_action:"task_create",op_id:"create"});}
  });
});


describe("fenced cold restore",()=>{
  async function world(){
    const f=setup({coldAfterMs:100});
    f.sql.exec("UPDATE users SET is_coordinator=1 WHERE handle='coordinator'");
    value(f.board.act({handle:ADMIN,via:"cli"},"topic_create",{name:"cold-work"}));
    value(f.board.act({handle:ADMIN,via:"cli"},"post",{topic:"cold-work",body:"stored message"}));
    value(f.board.act({handle:ADMIN,via:"cli"},"topic_archive",{topic:"cold-work",reason:"archive"}));
    f.clock.advance(101);const store=new MemoryColdStore(sha256);expect((await exportColdTopics(f.board,store)).done).toContain("cold-work");
    f.post();const b=f.claim(f.delivery());const op={batch_id:b.batch_id,fence:b.fence,op_id:"restore",action:"topic_unarchive",args:{topic:"cold-work"}};
    return{f,store,b,op};
  }
  it("restores under the current fence and replays the same result without another store read",async()=>{
    const {f,store,op}=await world();
    const r=await callToolWithCold(f.board,store,f.ctx,"bbs_inbox_act",op,"mcp");expect(r.isError).toBe(false);
    expect(f.sql.one<{state:string}>("SELECT state FROM topics WHERE name='cold-work'")!.state).toBe("active");
    store.failGets=1;const replay=await callToolWithCold(f.board,store,f.ctx,"bbs_inbox_act",op,"mcp");expect(replay.structuredContent).toEqual(r.structuredContent);expect(store.failGets).toBe(1);
    expect(f.sql.all("SELECT * FROM cloud_operations WHERE op_id='restore'")).toHaveLength(1);
  });
  it("rechecks ownership after awaiting the store and leaves no effect on expiry",async()=>{
    const {f,store,op}=await world();
    const slow={put:store.put.bind(store),get:async(key:string)=>{f.clock.advance(1001);return store.get(key);},deletePrefix:store.deletePrefix.bind(store)};
    const r=await callToolWithCold(f.board,slow,f.ctx,"bbs_inbox_act",op,"mcp");expect(r.isError).toBe(true);
    expect(f.sql.one<{state:string}>("SELECT state FROM topics WHERE name='cold-work'")!.state).toBe("cold");expect(f.sql.all("SELECT * FROM cloud_operations")).toEqual([]);
  });
});

it("lets only a human admin hand off a lost owner without losing pending batch",()=>{
  const f=setup();f.post();const b=f.claim(f.delivery());
  expect(f.board.act(f.ctx,"admin_cloud_resume",{handle:"coordinator",clear_owner:true}).ok).toBe(false);
  expect(value(f.board.act({handle:ADMIN,via:"cli"},"admin_cloud_resume",{handle:"coordinator",clear_owner:true}))).toMatchObject({owner_cleared:true});
  expect(f.board.act(f.ctx,"inbox_renew",{batch_id:b.batch_id,fence:b.fence}).ok).toBe(false);
  const other=value(f.board.act<{session:string}>(f.context,"join",{}));
  value(f.board.cloudSubscribe(f.context,{...f.sub,ownerSessionId:other.session}));
  const d=value(f.board.cloudClaimDeliveries()).deliveries[0]!;
  const claimed=value(f.board.act<Record<string,unknown>>({...f.context,session:other.session},"inbox_claim",{attempt_id:d.id,execution_id:"new",request_id:"new"}));expect(claimed.batch_id).toBe(b.batch_id);
});


describe("authenticated receiver diagnostic reports",()=>{
  function receiverWorld(){
    const f=setup();
    value(f.board.act({handle:ADMIN,via:"cli"},"admin_cloud_resume",{handle:"coordinator",clear_owner:true}));
    value(f.board.cloudRegisterReceiver({handle:ADMIN,via:"cli"},{handle:"coordinator",id:"receiver",callbackHash:sha256("receiver"),encryptedDelivery:"opaque receiver credentials"}));
    const joined=value(f.board.act<{session:string}>({handle:"coordinator",via:"mcp"},"join",{}));
    const receiverCtx:CallContext={handle:"coordinator",via:"mcp",session:joined.session};
    f.post();f.clock.advance(5000);
    const delivery=value(f.board.cloudClaimDeliveries({transport:"receiver"})).deliveries[0]!;
    return{...f,receiverCtx,delivery};
  }
  it("binds static MCP session arguments only to the token's own live non-grant session", () => {
    const f = receiverWorld();
    const base: CallContext = { handle: "coordinator", via: "mcp" };
    const args = { attempt_id: f.delivery.id, execution_id: "static", request_id: "static" };
    const claim = (session: string) => {
      const call = takeSessionArg(base, { ...args, session }, "mcp");
      return f.board.act(call.ctx, "inbox_claim", call.args);
    };
    const foreign = value(f.board.act<{session:string}>({handle:"peer",via:"mcp"},"join",{}));
    const child = value(f.board.act<{session:string}>({handle:"coordinator",via:"api"},"join",{harness:"test",harness_session:"child"}));
    expect(claim(foreign.session).ok).toBe(false);
    expect(claim(child.session).ok).toBe(false);
    const grantSession = value(f.board.act<{session:string}>(f.context, "join", {}));
    expect(claim(grantSession.session).ok).toBe(false);
    expect(claim("s_unknown").ok).toBe(false);
    const batch = value(claim(f.receiverCtx.session!)) as {batch_id:string;fence:string};
    const renew = takeSessionArg(base, { ...batch, session: f.receiverCtx.session }, "mcp");
    expect(f.board.act(renew.ctx, "inbox_renew", renew.args).ok).toBe(true);
    expect(f.board.act(base, "join", {}).ok).toBe(false);
    f.clock.advance(1001);
    value(f.board.act(base, "join", {}));
    expect(claim(f.receiverCtx.session!).ok).toBe(false);
  });
  it("deduplicates bounded observations without changing delivery, claim deadlines or phase",()=>{
    const f=receiverWorld();
    const before=f.sql.one("SELECT state,deadline_at,next_delivery_at,delivery_try FROM cloud_attempts WHERE id=?",f.delivery.id);
    const report={attemptId:f.delivery.id,handle:"coordinator",state:"PROMPTED" as const,executionId:"private-execution-id",sessionId:"private-provider-session",error:"a provider response with a secret"};
    expect(value(f.board.cloudReceiverReport(report)).disposition).toBe("recorded");
    expect(value(f.board.cloudReceiverReport({...report,error:"different secret"})).disposition).toBe("duplicate");
    expect(f.sql.one("SELECT state,deadline_at,next_delivery_at,delivery_try FROM cloud_attempts WHERE id=?",f.delivery.id)).toEqual(before);
    for(const state of ["AMBIGUOUS","FAILED_UNCONFIRMED","FAILED"] as const)value(f.board.cloudReceiverReport({...report,state}));
    const stored=f.sql.one<{receiver_reports:string}>("SELECT receiver_reports FROM cloud_attempts WHERE id=?",f.delivery.id)!.receiver_reports;
    expect(Object.keys(JSON.parse(stored))).toHaveLength(4);expect(stored).toContain("provider_error");
    for(const secret of ["private-execution-id","private-provider-session","a provider response with a secret","different secret"]){expect(stored).not.toContain(secret);expect(JSON.stringify(f.auditRows())).not.toContain(secret);}
    expect(Object.hasOwn(PUBLIC_ACTIONS,"cloud_receiver_report")).toBe(false);
    expect(f.board.act(f.receiverCtx,"cloud_receiver_report",report).ok).toBe(false);
  });
  it("ignores foreign, superseded, expired, acknowledged and nonreceiver attempts",()=>{
    const f=receiverWorld();const report={attemptId:f.delivery.id,handle:"coordinator",state:"FAILED" as const};
    expect(value(f.board.cloudReceiverReport({...report,handle:"peer"})).disposition).toBe("ignored");
    const b=value(f.board.act<Record<string,unknown>>(f.receiverCtx,"inbox_claim",{attempt_id:f.delivery.id,execution_id:"provider",request_id:"claim"}));
    expect(value(f.board.cloudReceiverReport(report)).disposition).toBe("recorded");
    expect(f.sql.one<{state:string}>("SELECT state FROM cloud_attempts WHERE id=?",f.delivery.id)!.state).toBe("claimed");
    value(f.board.act(f.receiverCtx,"inbox_ack",{batch_id:b.batch_id,fence:b.fence,dispositions:dispositions(b)}));
    expect(value(f.board.cloudReceiverReport({...report,state:"AMBIGUOUS"})).disposition).toBe("ignored");
    f.post();f.clock.advance(5000);const later=value(f.board.cloudClaimDeliveries({transport:"receiver"})).deliveries[0]!;
    f.clock.advance(1001);expect(value(f.board.cloudReceiverReport({...report,attemptId:later.id})).disposition).toBe("ignored");
    const g=setup();g.post();const mcp=g.delivery();expect(value(g.board.cloudReceiverReport({...report,attemptId:mcp.id})).disposition).toBe("ignored");
  });
  it("does not let a late provider join evict the currently claimed receiver session",()=>{
    const f=receiverWorld();
    const b=value(f.board.act<Record<string,unknown>>(f.receiverCtx,"inbox_claim",{attempt_id:f.delivery.id,execution_id:"current",request_id:"current"}));
    expect(f.board.act({handle:"coordinator",via:"mcp"},"join",{})).toMatchObject({ok:false,error:{code:"conflict"}});
    expect(f.sql.one<{state:string}>("SELECT state FROM sessions WHERE id=?",f.receiverCtx.session!)!.state).not.toBe("gone");
    value(f.board.act(f.receiverCtx,"inbox_renew",{batch_id:b.batch_id,fence:b.fence}));
    expect(value(f.board.act<{session:string}>(f.receiverCtx,"join",{})).session).toBe(f.receiverCtx.session);
    f.clock.advance(1001);
    expect(f.board.act({handle:"coordinator",via:"mcp"},"join",{}).ok).toBe(true);
  });
  it("ignores a canceled owner's report and normalizes arbitrary errors",()=>{
    const f=receiverWorld();
    expect(value(f.board.cloudReceiverReport({attemptId:f.delivery.id,handle:"coordinator",state:"AMBIGUOUS",error:"receiver_reported_error"})).disposition).toBe("recorded");
    value(f.board.act({handle:ADMIN,via:"cli"},"admin_cloud_resume",{handle:"coordinator",clear_owner:true}));
    expect(value(f.board.cloudReceiverReport({attemptId:f.delivery.id,handle:"coordinator",state:"FAILED"})).disposition).toBe("ignored");
    expect(f.board.cloudReceiverReport({attemptId:f.delivery.id,handle:"coordinator",state:"UNKNOWN" as "FAILED"}).ok).toBe(false);
  });
});

describe("durable static receiver registration",()=>{
  function register(f:ReturnType<typeof setup>,ttlMs?:number){
    value(f.board.act({handle:ADMIN,via:"cli"},"admin_cloud_resume",{handle:"coordinator",clear_owner:true}));
    return value(f.board.cloudRegisterReceiver({handle:ADMIN,via:"cli"},{handle:"coordinator",id:"durable-receiver",callbackHash:sha256("durable-receiver"),encryptedDelivery:"opaque",...(ttlMs===undefined?{}:{ttlMs})}));
  }
  it("does not expire admin registration at either OAuth subscription lifetime",()=>{
    const f=setup();expect(register(f).expiresAt).toBeNull();
    f.clock.advance(8*24*60*60_000);f.post();f.clock.advance(5000);
    const delivery=value(f.board.cloudClaimDeliveries({transport:"receiver"})).deliveries[0]!;expect(delivery).toBeDefined();expect(f.board.cloudSubscriptionAllowed(delivery)).toBe(true);
    expect(value(f.board.act<Record<string,unknown>>({handle:ADMIN,via:"cli"},"cloud_status",{handle:"coordinator"})).subscription).toMatchObject({expires_at:null});
    value(f.board.act({handle:ADMIN,via:"cli"},"admin_cloud_resume",{handle:"coordinator",clear_owner:true}));expect(f.board.cloudSubscriptionAllowed(delivery)).toBe(false);
  });
  it("still honors a finite receiver lifetime and never makes MCP registration indefinite",()=>{
    const f=setup();const registration=register(f,60_000);expect(registration.expiresAt).toBe(f.clock.t+60_000);
    f.clock.advance(60_001);value(f.board.cloudClaimDeliveries({transport:"receiver"}));expect(f.sql.one("SELECT id FROM cloud_subscriptions WHERE id='durable-receiver'")).toBeUndefined();
    const g=setup();const sub=value(g.board.cloudSubscribe(g.context,{...g.sub,ttlMs:null}));expect(sub.expiresAt).toBe(g.clock.t+g.board.config.eventsDefaultSubscriptionTtlMs);
  });
});
