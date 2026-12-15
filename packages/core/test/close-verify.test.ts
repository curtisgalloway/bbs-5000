// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Close versus verify (decided by Curtis 2026-12-15, design §8): "you can
 * close your own bug, but you can't verify your own bug." A done task counts
 * as finished at once; someone else verifies it afterwards, compared by
 * handle, not by token.
 */

import { describe, expect, it } from "vitest";
import type { ActResult } from "../src/types.ts";
import { ADMIN, makeBoard, type Fixture } from "./helpers.ts";

function ok<T>(r: ActResult<T>): Extract<ActResult<T>, { ok: true }> {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return r;
}

function fails(r: ActResult, code: string, message?: RegExp): void {
  expect(r.ok, "expected failure").toBe(false);
  if (!r.ok) {
    expect(r.error.code).toBe(code);
    if (message) expect(r.error.message).toMatch(message);
  }
}

interface TaskOut {
  task: { id: number; state: string; verified_by: string | null; verified_at: number | null };
}

function setup(): Fixture {
  const f = makeBoard();
  for (const h of ["alice", "bob", "carol", "dave"]) f.addUser(h);
  ok(f.board.act(f.ctx("alice"), "topic_create", { name: "t" }));
  for (const h of ["bob", "carol"]) ok(f.board.act(f.ctx(h), "subscribe", { topic: "t", level: "digest" }));
  return f;
}

/** A task bob holds and has started. */
function bobs(f: Fixture): number {
  const id = ok(f.board.act<TaskOut>(f.ctx("alice"), "task_create", { topic: "t", title: "w" })).value.task.id;
  ok(f.board.act(f.ctx("bob"), "task_claim", { task: id }));
  ok(f.board.act(f.ctx("bob"), "task_update", { task: id, state: "in_progress" }));
  return id;
}

const verify = (f: Fixture, as: string, task: number, extra: Record<string, unknown> = {}) =>
  f.board.act<TaskOut>(f.ctx(as), "task_verify", { task, ...extra });

describe("closing your own task", () => {
  it("goes straight from in_progress to done, unverified, and releases what it blocked", () => {
    const f = setup();
    const id = bobs(f);
    const waiting = ok(f.board.act<TaskOut>(f.ctx("alice"), "task_create", { topic: "t", title: "after" })).value.task.id;
    ok(f.board.act(f.ctx("alice"), "task_block", { task: waiting, blocked_by: [id] }));
    const r = ok(f.board.act<TaskOut>(f.ctx("bob"), "task_update", { task: id, state: "done", comment: "merged" }));
    expect(r.value.task).toMatchObject({ state: "done", verified_by: null, verified_at: null });
    expect(f.sql.one("SELECT state FROM tasks WHERE id = ?", waiting)).toEqual({ state: "open" });
  });
});

describe("bbs_task_verify", () => {
  it("stamps who and when, logs a comment, and tells the assignee", () => {
    const f = setup();
    const id = bobs(f);
    ok(f.board.act(f.ctx("bob"), "task_update", { task: id, state: "done" }));
    f.clock.advance(1000);
    const r = ok(verify(f, "carol", id, { comment: "ran the tests" }));
    expect(r.value.task.verified_by).toBe("carol");
    // Epoch milliseconds here; toToolResult turns every `_at` key into ISO text for tool callers.
    expect(r.value.task.verified_at).toBe(f.clock.now());
    expect(f.sql.one("SELECT body FROM task_comments WHERE task = ? ORDER BY id DESC LIMIT 1", id)).toEqual({
      body: "verified: ran the tests",
    });
    expect(r.notifications.some((n) => n.type === "task" && n.recipient === "bob")).toBe(true);
  });

  it("refuses the assignee, the closer and the submitter, by handle", () => {
    const f = setup();
    const id = bobs(f);
    ok(f.board.act(f.ctx("bob"), "task_update", { task: id, state: "in_review" }));
    // alice (the creator, so a manager) closes it from review; bob sent it, so her close verifies it.
    ok(f.board.act(f.ctx("alice"), "task_update", { task: id, state: "done" }));
    expect(f.sql.one("SELECT verified_by FROM tasks WHERE id = ?", id)).toEqual({ verified_by: "alice" });

    const two = bobs(f);
    ok(f.board.act(f.ctx("bob"), "task_assign", { task: two, assignee: "carol" }));
    ok(f.board.act(f.ctx("carol"), "task_update", { task: two, state: "in_progress" }));
    ok(f.board.act(f.ctx("alice"), "task_update", { task: two, state: "done" }));
    fails(verify(f, "carol", two), "forbidden", /is yours/);
    fails(verify(f, "alice", two), "forbidden", /you closed task/);
    ok(verify(f, "bob", two));
  });

  it("refuses the agent that sent the task for review, even when someone else closed it", () => {
    const f = setup();
    f.addUser("pat", "human");
    ok(f.board.act(f.ctx("pat"), "subscribe", { topic: "t", level: "digest" }));
    const id = ok(f.board.act<TaskOut>(f.ctx("alice"), "task_create", { topic: "t", title: "w" })).value.task.id;
    ok(f.board.act(f.ctx("alice"), "task_assign", { task: id, assignee: "pat" }));
    ok(f.board.act(f.ctx("carol"), "task_update", { task: id, state: "in_review", comment: "did it" }));
    ok(f.board.act(f.ctx("pat", "cli"), "task_update", { task: id, state: "in_progress" }));
    ok(f.board.act(f.ctx("pat", "cli"), "task_update", { task: id, state: "done" }));
    fails(verify(f, "carol", id), "forbidden", /sent task .* for review/);
    ok(verify(f, "bob", id));
  });

  it("only on a done task, once, in an active topic, by someone the closers allow", () => {
    const f = setup();
    const id = bobs(f);
    fails(verify(f, "carol", id), "conflict", /only a done task/);
    ok(f.board.act(f.ctx("bob"), "task_update", { task: id, state: "done" }));
    fails(verify(f, "dave", id), "forbidden", /not in #t/);
    ok(verify(f, "carol", id));
    fails(verify(f, "alice", id), "conflict", /already verified by carol/);
    const gone = bobs(f);
    ok(f.board.act(f.ctx("bob"), "task_update", { task: gone, state: "cancelled" }));
    fails(verify(f, "carol", gone), "conflict", /is cancelled/);
  });

  it("lets a person verify their own task", () => {
    const f = setup();
    ok(f.board.act(f.ctx(ADMIN), "subscribe", { topic: "t", level: "digest" }));
    const id = ok(f.board.act<TaskOut>(f.ctx(ADMIN), "task_create", { topic: "t", title: "mine" })).value.task.id;
    ok(f.board.act(f.ctx(ADMIN), "task_claim", { task: id }));
    ok(f.board.act(f.ctx(ADMIN), "task_update", { task: id, state: "in_progress" }));
    ok(f.board.act(f.ctx(ADMIN), "task_update", { task: id, state: "done" }));
    ok(f.board.act(f.ctx(ADMIN, "cli"), "task_verify", { task: id }));
  });
});

describe("bbs_task_list unverified", () => {
  it("lists done tasks nobody has verified yet", () => {
    const f = setup();
    const a = bobs(f);
    const b = bobs(f);
    bobs(f);
    for (const id of [a, b]) ok(f.board.act(f.ctx("bob"), "task_update", { task: id, state: "done" }));
    ok(verify(f, "carol", a));
    const r = ok(f.board.act<{ tasks: { id: number }[] }>(f.ctx("alice"), "task_list", { unverified: true }));
    expect(r.value.tasks.map((t) => t.id)).toEqual([b]);
    fails(f.board.act(f.ctx("alice"), "task_list", { unverified: true, state: "open" }), "bad_request", /done tasks/);
  });
});

describe("a cloud agent verifies through inbox_act", () => {
  it("is refused a direct call and allowed through its claimed batch", () => {
    const f = setup();
    f.addUser("boss");
    f.sql.exec("UPDATE users SET is_coordinator = 1 WHERE handle = 'boss'");
    const id = bobs(f);
    ok(f.board.act(f.ctx("bob"), "task_update", { task: id, state: "done" }));
    // The coordinator in explicit-ack mode, as workers.test.ts sets one up: a socket session and a claimed batch.
    f.sql.exec("INSERT INTO sessions (id, handle, state, attached_at, ws_open) VALUES ('s_boss000000000001', 'boss', 'idle', ?, 1)", f.clock.t);
    f.sql.exec("INSERT INTO cloud_handles (handle) VALUES ('boss')");
    f.sql.exec(
      "INSERT INTO cloud_batches (id, handle, snapshot, created_at) VALUES ('cb_boss', 'boss', ?, ?)",
      JSON.stringify({ selection: { wakeTopics: [], digestTopics: [], messageIds: [], noticeIds: [] }, wake: [], digest: [], notices: [], wake_through_seq: 0, digest_through_seq: 0, dropped_notices: 0, truncated: false }),
      f.clock.t,
    );
    f.sql.exec(
      "INSERT INTO cloud_attempts (id, handle, subscription_id, doorbell_id, state, created_at, deadline_at, batch_id) VALUES ('ca_boss', 'boss', 'local', 'd_boss', 'pending', ?, ?, 'cb_boss')",
      f.clock.t,
      f.clock.t + 60_000,
    );
    const ctx = { handle: "boss", via: "api" as const, session: "s_boss000000000001" };
    fails(f.board.act(ctx, "task_verify", { task: id }), "forbidden", /inbox_act/);
    ok(f.board.act(ctx, "inbox_claim", { attempt_id: "ca_boss", execution_id: "x", request_id: "x" }));
    const fence = f.sql.one<{ fence: string }>("SELECT fence FROM cloud_attempts WHERE id = 'ca_boss'")!.fence;
    ok(f.board.act(ctx, "inbox_act", { batch_id: "cb_boss", fence, op_id: "verify-1", action: "task_verify", args: { task: id } }));
    expect(f.sql.one("SELECT verified_by FROM tasks WHERE id = ?", id)).toEqual({ verified_by: "boss" });
  });
});
