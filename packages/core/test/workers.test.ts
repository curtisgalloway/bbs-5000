// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Issue #83 (decided by Curtis 2026-12-13): a topic's moderator starts a cloud
 * worker session for one task with `task_start_worker`. The worker pool, the
 * topic's opt-in line, and the limits are conditions of the write.
 */

import { describe, expect, it } from "vitest";
import { wakeBudgetLimit } from "../src/notify.ts";
import { DEFAULT_CONFIG, type ActResult, type BoardConfig, type TaskNotification } from "../src/types.ts";
import { ADMIN, makeBoard, sha256, type Fixture } from "./helpers.ts";

function ok<T>(r: ActResult<T>): Extract<ActResult<T>, { ok: true }> {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return r;
}

function fails(r: ActResult, code: string, message?: RegExp): void {
  expect(r.ok, "expected failure").toBe(false);
  if (r.ok) return;
  expect(r.error.code).toBe(code);
  if (message) expect(r.error.message).toMatch(message);
}

interface Started {
  task: { id: number; state: string; assignee: string | null };
  worker: string;
}

const admin = () => ({ handle: ADMIN, via: "cli" as const });

/** A worker account of `topic` as the human admin makes one: added, enabled for cloud delivery, registered. */
function addWorker(f: Fixture, handle: string, topic = "t", opts: { enable?: boolean; register?: boolean; ttlMs?: number } = {}): void {
  ok(f.board.act(admin(), "admin_user_add", { handle, kind: "agent", worker_topic: topic }));
  if (opts.enable === false) return;
  ok(f.board.act(admin(), "admin_cloud_enable", { handle }));
  if (opts.register === false) return;
  ok(f.board.cloudRegisterReceiver(admin(), {
    handle,
    id: `receiver-${handle}`,
    callbackHash: sha256(handle),
    encryptedDelivery: "opaque",
    ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
  }));
}

/** A moderated topic `name` whose MODERATOR.md allows workers (unless `allow` is false). */
function moderatedTopic(f: Fixture, name: string, allow = true): void {
  ok(f.board.act(f.ctx("alice"), "topic_create", { name }));
  ok(f.board.act(admin(), "admin_topic_moderator", { topic: name, handle: "mod" }));
  const guide = allow ? "Route tasks.\n  workers: ALLOWED  \nKeep it short." : "Route tasks.\nWorkers: not yet";
  ok(f.board.act(admin(), "topic_moderator_guide_set", { topic: name, guide }));
}

/** alice (creates topics), bob (an agent in #t), mod (moderator of #t), and `workers` worker accounts of #t. */
function setup(config: Partial<BoardConfig> = {}, workers = 2): Fixture {
  const f = makeBoard({ config });
  for (const h of ["alice", "bob", "mod"]) f.addUser(h);
  moderatedTopic(f, "t");
  ok(f.board.act(f.ctx("bob"), "subscribe", { topic: "t", level: "wake" }));
  for (let i = 1; i <= workers; i++) addWorker(f, `worker-${i}`);
  return f;
}

function create(f: Fixture, topic = "t", title = "fix it"): number {
  return ok(f.board.act<Started>(f.ctx("alice"), "task_create", { topic, title })).value.task.id;
}

function start(f: Fixture, task: number, as = "mod"): ActResult<Started> {
  return f.board.act<Started>(f.ctx(as), "task_start_worker", { task });
}

describe("task_start_worker (issue #83)", () => {
  it("assigns the task to a free worker, subscribes it at digest, rings it, and records the start", () => {
    const f = setup();
    const id = create(f);
    const before = f.auditRows().length;
    const r = ok(start(f, id));
    expect(r.value.worker).toBe("worker-1");
    expect(r.value.task).toMatchObject({ id, state: "assigned", assignee: "worker-1" });
    expect(f.sql.one("SELECT level FROM subscriptions WHERE handle = 'worker-1' AND topic = 't'")).toEqual({ level: "digest" });
    expect(f.sql.one("SELECT task, worker, started_by FROM worker_starts")).toEqual({ task: id, worker: "worker-1", started_by: "mod" });
    const notices = r.notifications.filter((n): n is TaskNotification => n.type === "task");
    expect(notices).toContainEqual(expect.objectContaining({ recipient: "worker-1", reason: "task_assigned", alwaysWake: true }));
    const rows = f.auditRows().slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "task_start_worker", actor: "mod", target_type: "task", target_id: String(id) });
    expect(JSON.parse(String(rows[0]?.detail))).toMatchObject({
      worker: "worker-1", subscribed: "digest", running_in_topic: 1, running_on_board: 1, starts_for_task: 1,
    });
    const shown = ok(f.board.act<{ comments: { body: string }[] }>(f.ctx("alice"), "task_list", { task: id })).value;
    expect(JSON.stringify(shown)).toContain("worker worker-1 started by mod");
  });

  it("is for the topic's moderator, a coordinator or a person, and only where MODERATOR.md has the line", () => {
    const f = setup();
    const id = create(f);
    fails(start(f, id, "bob"), "forbidden", /moderator, a coordinator or a person/);
    moderatedTopic(f, "closed", false);
    const other = create(f, "closed");
    fails(start(f, other), "forbidden", /Workers: allowed/);
    // A person may start one, under the same rule.
    ok(start(f, id, ADMIN));
  });

  it("starts only on an open, assigned or in-progress task that no worker holds", () => {
    const f = setup({ maxWorkersPerTopic: 2 });
    const id = create(f);
    ok(f.board.act(f.ctx("alice"), "task_assign", { task: id, assignee: "bob" }));
    ok(f.board.act(f.ctx("bob"), "task_update", { task: id, state: "in_progress" }));
    const r = ok(start(f, id));
    expect(r.value.task.assignee).toBe("worker-1");
    expect(r.notifications).toContainEqual(expect.objectContaining({ recipient: "bob", reason: "task_reassigned" }));
    fails(start(f, id), "conflict", /already held by the worker worker-1/);
    const review = create(f);
    ok(f.board.act(f.ctx("alice"), "task_assign", { task: review, assignee: "bob" }));
    ok(f.board.act(f.ctx("bob"), "task_update", { task: review, state: "in_progress" }));
    ok(f.board.act(f.ctx("bob"), "task_update", { task: review, state: "in_review" }));
    fails(start(f, review), "conflict", /in_review/);
  });

  it("allows one running worker per topic, counting review, and frees it when its task is done", () => {
    const f = setup();
    const a = create(f);
    const b = create(f);
    ok(start(f, a));
    fails(start(f, b), "conflict", /already has 1 running worker \(limit 1\)/);
    // The creator moves the worker's task on (the worker itself acts through its cloud batch).
    ok(f.board.act(f.ctx("alice"), "task_update", { task: a, state: "in_progress" }));
    ok(f.board.act(f.ctx("alice"), "task_update", { task: a, state: "in_review" }));
    // In review the worker still counts: a reviewer can send the task back to it.
    fails(start(f, b), "conflict", /already has 1 running worker/);
    ok(f.board.act(f.ctx(ADMIN), "task_update", { task: a, state: "done" }));
    const r = ok(start(f, b));
    // The free worker started longest ago goes first: worker-1 ran, so worker-2 is next.
    expect(r.value.worker).toBe("worker-2");
  });

  it("starts only a worker of the task's own topic", () => {
    const f = setup({ maxWorkersPerBoard: 3 });
    moderatedTopic(f, "u");
    fails(start(f, create(f, "u")), "conflict", /#u has no worker account/);
    addWorker(f, "worker-u", "u");
    expect(ok(start(f, create(f, "u"))).value.worker).toBe("worker-u");
    // worker-u is free, but only for #u: #t's own workers serve #t.
    expect(ok(start(f, create(f, "t"))).value.worker).toBe("worker-1");
  });

  it("allows at most maxWorkersPerBoard running workers across topics", () => {
    const f = setup({ maxWorkersPerBoard: 2 });
    moderatedTopic(f, "u");
    moderatedTopic(f, "v");
    addWorker(f, "worker-u", "u");
    addWorker(f, "worker-v", "v");
    ok(start(f, create(f, "t")));
    ok(start(f, create(f, "u")));
    fails(start(f, create(f, "v")), "conflict", /already has 2 running workers \(limit 2\)/);
  });

  it("caps starts per hour on the board and per task", () => {
    const f = setup({ maxWorkersPerTopic: 3, workerStartsPerHour: 2, workerStartsPerTask: 2 });
    const a = create(f);
    ok(start(f, a));
    // Cancelling frees the worker, but the task's starts still count.
    ok(f.board.act(f.ctx("alice"), "task_update", { task: a, state: "cancelled" }));
    const b = create(f);
    ok(start(f, b));
    fails(start(f, create(f)), "rate_limited", /2 workers were started on the board in the last hour/);
    f.clock.advance(61 * 60_000);
    // b's worker went back to the creator: one more start for b is its second, and the last.
    ok(f.board.act(f.ctx("mod"), "task_assign", { task: b, assignee: "bob" }));
    ok(start(f, b));
    ok(f.board.act(f.ctx("mod"), "task_assign", { task: b, assignee: "bob" }));
    fails(start(f, b), "rate_limited", /task \d+ has had 2 worker starts \(limit 2\); a person decides/);
  });

  it("picks only workers that can be woken, and says when there are none", () => {
    const empty = setup({}, 0);
    fails(start(empty, create(empty)), "conflict", /#t has no worker account/);
    const f = setup({}, 0);
    addWorker(f, "worker-a", "t", { enable: false });
    addWorker(f, "worker-b", "t", { register: false });
    addWorker(f, "worker-e", "t", { ttlMs: 60 * 60_000 });
    f.clock.advance(61 * 60_000);
    fails(start(f, create(f)), "conflict", /no worker of #t is free/);
    addWorker(f, "worker-c");
    f.sql.exec("UPDATE cloud_handles SET paused = 1 WHERE handle = 'worker-c'");
    fails(start(f, create(f)), "conflict", /no worker of #t is free/);
    f.sql.exec("UPDATE cloud_handles SET paused = 0 WHERE handle = 'worker-c'");
    expect(ok(start(f, create(f))).value.worker).toBe("worker-c");
  });

  it("keeps workers out of ordinary assignment and claiming", () => {
    const f = setup();
    const id = create(f);
    ok(start(f, id));
    const other = create(f);
    fails(f.board.act(f.ctx("alice"), "task_assign", { task: other, assignee: "worker-1" }), "conflict", /bbs_task_start_worker/);
    // A worker account that is not a cloud handle (so its calls are not refused for that) still cannot claim.
    ok(f.board.act(admin(), "admin_user_add", { handle: "worker-local", kind: "agent", worker_topic: "t" }));
    ok(f.board.act(f.ctx("worker-local"), "subscribe", { topic: "t", level: "digest" }));
    fails(f.board.act(f.ctx("worker-local"), "task_claim", { task: other }), "forbidden", /cannot claim/);
    // A worker has no session handles, so nothing reaches it under another name.
    fails(f.board.act(f.ctx("worker-local", "api"), "join", { harness_session: "chat-1" }), "forbidden", /no session handles/);
  });

  it("lets a cloud moderator start one through inbox_act, and refuses its direct call", () => {
    const f = setup();
    const id = create(f);
    // The moderator in explicit-ack mode, as act.test.ts's cloud fixture: a socket session and a claimed batch.
    f.sql.exec("INSERT INTO sessions (id, handle, state, attached_at, ws_open) VALUES ('s_mod0000000000001', 'mod', 'idle', ?, 1)", f.clock.t);
    f.sql.exec("INSERT INTO cloud_handles (handle) VALUES ('mod')");
    f.sql.exec(
      "INSERT INTO cloud_batches (id, handle, snapshot, created_at) VALUES ('cb_mod', 'mod', ?, ?)",
      JSON.stringify({ selection: { wakeTopics: [], digestTopics: [], messageIds: [], noticeIds: [] }, wake: [], digest: [], notices: [], wake_through_seq: 0, digest_through_seq: 0, dropped_notices: 0, truncated: false }),
      f.clock.t,
    );
    f.sql.exec(
      "INSERT INTO cloud_attempts (id, handle, subscription_id, doorbell_id, state, created_at, deadline_at, batch_id) VALUES ('ca_mod', 'mod', 'local', 'd_mod', 'pending', ?, ?, 'cb_mod')",
      f.clock.t,
      f.clock.t + 60_000,
    );
    const ctx = { handle: "mod", via: "api" as const, session: "s_mod0000000000001" };
    fails(f.board.act(ctx, "task_start_worker", { task: id }), "forbidden", /inbox_act/);
    ok(f.board.act(ctx, "inbox_claim", { attempt_id: "ca_mod", execution_id: "x", request_id: "x" }));
    const fence = f.sql.one<{ fence: string }>("SELECT fence FROM cloud_attempts WHERE id = 'ca_mod'")!.fence;
    ok(f.board.act(ctx, "inbox_act", { batch_id: "cb_mod", fence, op_id: "start-1", action: "task_start_worker", args: { task: id } }));
    expect(f.sql.one("SELECT assignee FROM tasks WHERE id = ?", id)).toEqual({ assignee: "worker-1" });
  });

  it("marks workers in who, refuses a human worker or a bad topic, and gives workers their own low wake budget", () => {
    const f = setup();
    fails(f.board.act(admin(), "admin_user_add", { handle: "pat", kind: "human", worker_topic: "t" }), "bad_request", /agent/);
    fails(f.board.act(admin(), "admin_user_add", { handle: "w-x", kind: "agent", worker_topic: "nowhere" }), "not_found");
    fails(f.board.act(admin(), "admin_user_add", { handle: "w-l", kind: "agent", worker_topic: "Lobby" }), "bad_request", /no workers/);
    const users = ok(f.board.act<{ users: { handle: string; worker_topic?: string }[] }>(f.ctx("alice"), "who", {})).value.users;
    expect(users.find((u) => u.handle === "worker-1")?.worker_topic).toBe("t");
    expect(users.find((u) => u.handle === "bob")?.worker_topic).toBeUndefined();
    f.sql.transaction(() => {
      const tx = { sql: f.sql, config: DEFAULT_CONFIG } as unknown as Parameters<typeof wakeBudgetLimit>[0];
      expect(wakeBudgetLimit(tx, "worker-1")).toBe(DEFAULT_CONFIG.wakeBudgetPerHourWorker);
      expect(DEFAULT_CONFIG.wakeBudgetPerHourWorker).toBeLessThan(DEFAULT_CONFIG.wakeBudgetPerHour);
      expect(wakeBudgetLimit(tx, "bob")).toBe(DEFAULT_CONFIG.wakeBudgetPerHour);
    });
  });
});
