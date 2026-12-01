// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import {
  CREATING_STALE_MS,
  LOOKUP_SKEW_MS,
  RETENTION_MS,
  MAX_CHECK_ERRORS,
  RECONCILE_INTERVAL_MS,
  REPLAY_WINDOW_SECONDS,
  wakePrompt,
} from "../src/index.ts";
import { makeReceiver, rowCount, signed, startBody, T0 } from "./helpers.ts";

describe("start: one session per attempt", () => {
  it("persists the recovery alarm before creating, including concurrent duplicates", async () => {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const scheduled = new Promise<void>(resolve => { entered = resolve; });
    const { receiver, provider } = makeReceiver({ setAlarm: async () => { entered(); await gate; } });
    const b = startBody("att_gate"), h = await signed(b, T0);
    const first = receiver.handleStart(h, b);
    await scheduled;
    expect(provider.creates).toHaveLength(0);
    expect((await receiver.handleStart(h, b)).status).toBe(200);
    expect(provider.creates).toHaveLength(0);
    release();
    await (await first).work;
    expect(provider.creates).toHaveLength(1);
  });

  it("does not call the provider if alarm persistence fails", async () => {
    const { receiver, provider } = makeReceiver({ setAlarm: async () => { throw new Error("storage unavailable"); } });
    const b = startBody("att_no_alarm");
    await expect(receiver.handleStart(await signed(b, T0), b)).rejects.toThrow("storage unavailable");
    expect(provider.creates).toHaveLength(0);
  });

  it("creates once for concurrent duplicate requests (case 1)", async () => {
    const { receiver, provider } = makeReceiver();
    provider.hold();
    const b = startBody("att_1");
    const h = await signed(b, T0);
    const outs = await Promise.all(Array.from({ length: 5 }, () => receiver.handleStart(h, b)));
    expect(provider.creates).toHaveLength(1);
    expect(outs.filter((o) => o.status === 202)).toHaveLength(1);
    for (const o of outs.filter((o) => o.status !== 202)) {
      expect(o.status).toBe(200);
      expect(o.body["state"]).toBe("CREATING");
    }
    provider.release();
    await Promise.all(outs.map((o) => o.work));
    expect(receiver.get("att_1")?.state).toBe("PROMPTED");
    const again = await receiver.handleStart(h, b);
    expect(again).toMatchObject({ status: 200, body: { state: "PROMPTED", session_id: "sesn_1" } });
    expect(provider.creates).toHaveLength(1);
  });

  it("refuses bad, stale and out-of-window replayed signatures without writing (case 2)", async () => {
    const { receiver, provider, sql, clock } = makeReceiver();
    const b = startBody("att_2");
    const wrongKey = await signed(b, T0, { secret: "nope" });
    expect((await receiver.handleStart(wrongKey, b)).status).toBe(401);
    const stale = await signed(b, T0 - (REPLAY_WINDOW_SECONDS + 5) * 1000);
    expect((await receiver.handleStart(stale, b)).status).toBe(401);
    const tampered = await signed(b, T0);
    expect((await receiver.handleStart(tampered, startBody("att_other"))).status).toBe(401);
    expect(rowCount(sql)).toBe(0);
    expect(provider.creates).toHaveLength(0);

    // A good request, then the same request captured and replayed later.
    const good = await signed(b, T0);
    const first = await receiver.handleStart(good, b);
    await first.work;
    clock.advance((REPLAY_WINDOW_SECONDS + 1) * 1000);
    expect((await receiver.handleStart(good, b)).status).toBe(401);
    // A freshly signed retry of the same attempt is idempotent.
    const retry = await receiver.handleStart(await signed(b, clock.t), b);
    expect(retry).toMatchObject({ status: 200, body: { state: "PROMPTED" } });
    expect(provider.creates).toHaveLength(1);
  });

  it("refuses an unconfigured handle and a header/body handle mismatch", async () => {
    const { receiver, sql } = makeReceiver();
    const other = new TextEncoder().encode(
      JSON.stringify({ version: 1, attempt_id: "att_x", handle: "nobody" }),
    );
    expect((await receiver.handleStart(await signed(other, T0, { handle: "nobody" }), other)).status).toBe(404);
    expect((await receiver.handleStart(await signed(other, T0), other)).status).toBe(400);
    expect(rowCount(sql)).toBe(0);
  });

  it("marks a definite provider refusal FAILED and never looks it up", async () => {
    const { receiver, provider, clock } = makeReceiver();
    provider.next = { kind: "definite" };
    const b = startBody("att_def");
    await (await receiver.handleStart(await signed(b, T0), b)).work;
    expect(receiver.get("att_def")).toMatchObject({ state: "FAILED", error: "HTTP 400" });
    clock.advance(10 * RECONCILE_INTERVAL_MS);
    await receiver.tick();
    expect(provider.finds).toHaveLength(0);
  });
});

describe("ambiguous creates are reconciled, never repeated (case 3)", () => {
  it("finds a session that was created despite the timeout", async () => {
    const { receiver, provider, clock } = makeReceiver();
    provider.next = { kind: "ambiguous", actuallyCreated: true };
    const b = startBody("att_3");
    await (await receiver.handleStart(await signed(b, T0), b)).work;
    expect(receiver.get("att_3")?.state).toBe("AMBIGUOUS");

    await receiver.tick(); // not due yet
    expect(provider.finds).toHaveLength(0);
    clock.advance(RECONCILE_INTERVAL_MS);
    await receiver.tick();
    expect(receiver.get("att_3")).toMatchObject({ state: "PROMPTED", session_id: "sesn_1" });
    expect(provider.creates).toHaveLength(1);
    expect(provider.finds[0]?.created_after_ms).toBeLessThan(T0);
  });

  it("gives up as FAILED_UNCONFIRMED after two misses 60 s apart", async () => {
    const { receiver, provider, clock } = makeReceiver();
    provider.next = { kind: "ambiguous", actuallyCreated: false };
    const b = startBody("att_3b");
    await (await receiver.handleStart(await signed(b, T0), b)).work;
    clock.advance(RECONCILE_INTERVAL_MS);
    await receiver.tick();
    expect(receiver.get("att_3b")).toMatchObject({ state: "AMBIGUOUS", checks_done: 1 });
    clock.advance(RECONCILE_INTERVAL_MS - 1);
    await receiver.tick();
    expect(provider.finds).toHaveLength(1);
    clock.advance(1);
    await receiver.tick();
    expect(receiver.get("att_3b")?.state).toBe("FAILED_UNCONFIRMED");
    expect(provider.finds).toHaveLength(2);
    // A retry of the same attempt still does not create.
    const retry = await receiver.handleStart(await signed(b, clock.t), b);
    expect(retry).toMatchObject({ status: 200, body: { state: "FAILED_UNCONFIRMED" } });
    expect(provider.creates).toHaveLength(1);
  });

  it("retries a failing lookup, then gives up", async () => {
    const { receiver, provider, clock } = makeReceiver();
    provider.next = { kind: "ambiguous", actuallyCreated: false };
    provider.findFails = true;
    const b = startBody("att_3c");
    await (await receiver.handleStart(await signed(b, T0), b)).work;
    for (let i = 0; i < MAX_CHECK_ERRORS; i++) {
      clock.advance(RECONCILE_INTERVAL_MS);
      await receiver.tick();
    }
    expect(receiver.get("att_3c")?.state).toBe("FAILED_UNCONFIRMED");
    expect(provider.creates).toHaveLength(1);
  });
});

describe("alarm persistence failures", () => {
  it("propagates a failed create-tail alarm through background work", async () => {
    let calls = 0;
    const f = makeReceiver({ setAlarm: async () => { if (++calls > 1) throw new Error("alarm failed"); } });
    f.provider.next = { kind: "ambiguous", actuallyCreated: false };
    const b = startBody("att_tail_alarm");
    const out = await f.receiver.handleStart(await signed(b, T0), b);
    await expect(out.work).rejects.toThrow("alarm failed");
  });

  it("propagates recovery and tick alarm failures to their callers", async () => {
    let fail = false;
    const f = makeReceiver({ setAlarm: async () => { if (fail) throw new Error("alarm failed"); } });
    f.provider.next = { kind: "hang" };
    const b = startBody("att_recover_alarm");
    await f.receiver.handleStart(await signed(b, T0), b);
    fail = true;
    await expect(f.receiver.recover()).rejects.toThrow("alarm failed");
    await expect(f.receiver.tick()).rejects.toThrow("alarm failed");
  });
});

describe("restart recovery (case 4)", () => {
  it("treats a CREATING row from a dead instance as ambiguous and reconciles it", async () => {
    const first = makeReceiver();
    first.provider.next = { kind: "hang" };
    const b = startBody("att_4");
    const out = await first.receiver.handleStart(await signed(b, T0), b);
    expect(out.status).toBe(202);
    // No second request is needed: the original request persisted this alarm
    // before creating. Simulate eviction, then the scheduled alarm's wake.
    expect(first.alarms.at(-1)).toBe(T0 + CREATING_STALE_MS);
    first.clock.advance(CREATING_STALE_MS);
    // The create reached the provider and made a session, then the instance died.
    first.provider.sessions.set("sesn_dead", { metadata: { bbs_attempt_id: "att_4" }, created_at: T0 + 1 });

    const second = makeReceiver({ sql: first.sql, provider: first.provider, clock: first.clock });
    await second.receiver.recover();
    expect(second.receiver.get("att_4")).toMatchObject({
      state: "AMBIGUOUS",
      next_check_at: T0 + RECONCILE_INTERVAL_MS,
    });
    // The AMBIGUOUS report is due now; the lookup a minute later.
    expect(second.alarms.at(-1)).toBe(first.clock.t);
    expect(first.provider.finds).toHaveLength(0); // recovery itself makes no calls
    first.clock.advance(RECONCILE_INTERVAL_MS);
    await second.receiver.tick();
    expect(second.receiver.get("att_4")).toMatchObject({ state: "PROMPTED", session_id: "sesn_dead" });
    expect(first.provider.creates).toHaveLength(1);
  });

  it("does not demote a create still running in this instance", async () => {
    const { receiver, provider, clock } = makeReceiver();
    provider.hold();
    const b = startBody("att_4b");
    const out = await receiver.handleStart(await signed(b, T0), b);
    clock.advance(CREATING_STALE_MS + 1);
    await receiver.tick();
    expect(receiver.get("att_4b")?.state).toBe("CREATING");
    // Our own running create never makes the alarm due in the past.
    expect(receiver.nextWakeAt()).toBe(clock.t + CREATING_STALE_MS);
    provider.release();
    await out.work;
    expect(receiver.get("att_4b")?.state).toBe("PROMPTED");
  });
});

describe("retention", () => {
  it("still refuses a second create for an attempt re-sent months later", async () => {
    const { receiver, provider, clock } = makeReceiver();
    const b = startBody("att_old");
    await (await receiver.handleStart(await signed(b, T0), b)).work;
    clock.advance(RETENTION_MS - 1);
    await receiver.tick();
    const again = await receiver.handleStart(await signed(b, clock.t), b);
    expect(again).toMatchObject({ status: 200, body: { state: "PROMPTED" } });
    expect(provider.creates).toHaveLength(1);
  });

  it("looks up only sessions created near the attempt", async () => {
    const { receiver, provider, clock } = makeReceiver();
    provider.next = { kind: "ambiguous", actuallyCreated: false };
    // An old session that happens to carry the same attempt id is outside the window.
    provider.sessions.set("sesn_ancient", {
      metadata: { bbs_attempt_id: "att_w" },
      created_at: T0 - LOOKUP_SKEW_MS - 1,
    });
    const b = startBody("att_w");
    await (await receiver.handleStart(await signed(b, T0), b)).work;
    clock.advance(RECONCILE_INTERVAL_MS);
    await receiver.tick();
    expect(provider.finds[0]?.created_after_ms).toBe(T0 - LOOKUP_SKEW_MS);
    expect(receiver.get("att_w")?.state).toBe("AMBIGUOUS");
  });
});

describe("pointer-only wake (case 5)", () => {
  it("sends the prompt in the create call, carrying only ids", async () => {
    const { receiver, provider } = makeReceiver();
    const b = startBody("att_5", { doorbell_id: "db_9" });
    await (await receiver.handleStart(await signed(b, T0), b)).work;
    const c = provider.creates[0]!;
    expect(c.prompt).toBe(wakePrompt("att_5", "exe_1"));
    expect(c.prompt).toContain('request_id "claim_exe_1"');
    expect(c.metadata).toEqual({
      bbs_attempt_id: "att_5",
      bbs_execution_id: "exe_1",
      bbs_handle: "coordinator",
      bbs_doorbell_id: "db_9",
    });
    expect(c.title).toBe("BBS-5000 wake: coordinator");
    expect(receiver.get("att_5")?.state).toBe("PROMPTED");
  });

  it("refuses a body carrying anything beyond ids", async () => {
    const { receiver, sql, provider } = makeReceiver();
    for (const extra of [{ text: "do X" }, { doorbell_id: "has spaces" }, { attempt_id: "a".repeat(200) }]) {
      const b = startBody("att_5b", extra);
      expect((await receiver.handleStart(await signed(b, T0), b)).status).toBe(400);
    }
    const notJson = new TextEncoder().encode("hello");
    expect((await receiver.handleStart(await signed(notJson, T0), notJson)).status).toBe(400);
    expect(rowCount(sql)).toBe(0);
    expect(provider.creates).toHaveLength(0);
  });
});

describe("status reports", () => {
  it("retries a failed report a minute later, then reports once", async () => {
    const { receiver, provider, reporter, clock } = makeReceiver();
    provider.next = { kind: "definite" };
    reporter.fail = true;
    const b = startBody("att_6");
    await (await receiver.handleStart(await signed(b, T0), b)).work;
    reporter.fail = false;
    await receiver.tick();
    expect(reporter.reports).toHaveLength(0);
    expect(receiver.nextWakeAt()).toBe(T0 + RECONCILE_INTERVAL_MS);
    clock.advance(RECONCILE_INTERVAL_MS);
    await receiver.tick();
    await receiver.tick();
    expect(reporter.reports.map((r) => r.state)).toEqual(["FAILED"]);
    expect(receiver.nextWakeAt()).toBeUndefined();
  });

  it("reports each state it passes through, with the execution id", async () => {
    const { receiver, provider, reporter, clock } = makeReceiver();
    provider.next = { kind: "ambiguous", actuallyCreated: true };
    const b = startBody("att_6b");
    await (await receiver.handleStart(await signed(b, T0), b)).work;
    clock.advance(RECONCILE_INTERVAL_MS);
    await receiver.tick();
    expect(reporter.reports.map((r) => r.state)).toEqual(["AMBIGUOUS", "PROMPTED"]);
    expect(reporter.reports[1]).toMatchObject({ execution_id: "exe_1", session_id: "sesn_1" });
  });

  it("reports a later state even after an earlier one ran out of report attempts", async () => {
    const { receiver, provider, reporter, clock } = makeReceiver();
    provider.next = { kind: "ambiguous", actuallyCreated: false };
    provider.findFails = true;
    reporter.fail = true;
    const b = startBody("att_6c");
    await (await receiver.handleStart(await signed(b, T0), b)).work;
    // The AMBIGUOUS report fails five times and is given up on.
    for (let i = 0; i < 4; i++) {
      clock.advance(RECONCILE_INTERVAL_MS);
      await receiver.tick();
    }
    expect(receiver.get("att_6c")).toMatchObject({ state: "AMBIGUOUS", report_failures: 5 });
    reporter.fail = false;
    clock.advance(RECONCILE_INTERVAL_MS);
    await receiver.tick();
    expect(receiver.get("att_6c")?.state).toBe("FAILED_UNCONFIRMED");
    expect(reporter.reports.map((r) => r.state)).toEqual(["FAILED_UNCONFIRMED"]);
  });

  it("keeps an alarm armed while work is pending and none when idle", async () => {
    const { receiver, provider, alarms } = makeReceiver();
    provider.next = { kind: "ambiguous", actuallyCreated: false };
    const b = startBody("att_7");
    await (await receiver.handleStart(await signed(b, T0), b)).work;
    expect(alarms.at(-1)).toBe(T0 + RECONCILE_INTERVAL_MS);
    expect(receiver.nextWakeAt()).toBe(T0 + RECONCILE_INTERVAL_MS);
  });
});
