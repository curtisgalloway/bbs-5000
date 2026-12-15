// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Who may close a reviewed task, per topic (decided by Curtis 2026-12-04):
 * any of the coordinator, a reviewer agent and a person, all three by default,
 * and the review prompt a reviewer agent follows (the topic's, else the
 * board default, else the built-in one).
 */

import { describe, expect, it } from "vitest";
import { type ActResult } from "../src/types.ts";
import { DEFAULT_REVIEW_PROMPT } from "../src/actions/review.ts";
import { ADMIN, makeBoard, type Fixture } from "./helpers.ts";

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

/** alice makes #t; bob builds, carol reviews, boss coordinates (not in #t); pat is a second person. */
function setup(): Fixture {
  const f = makeBoard();
  for (const h of ["alice", "bob", "carol", "boss", "dave"]) f.addUser(h);
  f.addUser("pat", "human");
  f.sql.exec("UPDATE users SET is_coordinator = 1 WHERE handle = 'boss'");
  ok(f.board.act(f.ctx("alice"), "topic_create", { name: "t" }));
  for (const h of ["bob", "carol"]) ok(f.board.act(f.ctx(h), "subscribe", { topic: "t", level: "digest" }));
  return f;
}

function inReview(f: Fixture): number {
  const id = ok(f.board.act<{ task: { id: number } }>(f.ctx("alice"), "task_create", { topic: "t", title: "w" })).value.task.id;
  ok(f.board.act(f.ctx("bob"), "task_claim", { task: id }));
  ok(f.board.act(f.ctx("bob"), "task_update", { task: id, state: "in_progress" }));
  ok(f.board.act(f.ctx("bob"), "task_update", { task: id, state: "in_review" }));
  return id;
}

const close = (f: Fixture, as: string, task: number, via: "cli" | "mcp" = "mcp") =>
  f.board.act(f.ctx(as, via), "task_update", { task, state: "done" });
const settings = (f: Fixture, as: string, params: Record<string, unknown>) =>
  f.board.act<Record<string, unknown>>(f.ctx(as, "cli"), "review_settings", params);
const stateOf = (f: Fixture, id: number) => f.sql.one<{ state: string }>("SELECT state FROM tasks WHERE id = ?", id)?.state;
const verifierOf = (f: Fixture, id: number) =>
  f.sql.one<{ verified_by: string | null }>("SELECT verified_by FROM tasks WHERE id = ?", id)?.verified_by;
const verify = (f: Fixture, as: string, task: number, via: "cli" | "mcp" = "mcp") =>
  f.board.act(f.ctx(as, via), "task_verify", { task });

describe("closing a reviewed task: all three by default", () => {
  it("a reviewer agent in the topic, the coordinator and a person may each close it", () => {
    const f = setup();
    const a = inReview(f);
    ok(close(f, "carol", a));
    const b = inReview(f);
    ok(close(f, "boss", b));
    const c = inReview(f);
    ok(close(f, "pat", c, "cli"));
    expect([stateOf(f, a), stateOf(f, b), stateOf(f, c)]).toEqual(["done", "done", "done"]);
    expect([verifierOf(f, a), verifierOf(f, b), verifierOf(f, c)]).toEqual(["carol", "boss", "pat"]);
  });

  it("refuses an agent outside the topic; the assignee closes but does not verify", () => {
    const f = setup();
    const id = inReview(f);
    fails(close(f, "dave", id), "forbidden", /not in #t/);
    expect(stateOf(f, id)).toBe("in_review");
    ok(close(f, "bob", id));
    expect([stateOf(f, id), verifierOf(f, id)]).toEqual(["done", null]);
    fails(verify(f, "dave", id), "forbidden", /not in #t/);
    fails(verify(f, "bob", id), "forbidden", /is yours/);
    ok(verify(f, "carol", id));
    expect(verifierOf(f, id)).toBe("carol");
    fails(verify(f, "boss", id), "conflict", /already verified by carol/);
  });

  it("other moves stay with those who manage the task", () => {
    const f = setup();
    const id = inReview(f);
    fails(f.board.act(f.ctx("carol"), "task_update", { task: id, state: "in_progress" }), "forbidden", /only the assignee/);
    fails(f.board.act(f.ctx("carol"), "task_update", { task: id, state: "cancelled" }), "forbidden", /only the assignee/);
  });
});

describe("a topic's closers", () => {
  it("human only: agents, the coordinator included, cannot verify and are told who may", () => {
    const f = setup();
    ok(settings(f, "pat", { topic: "t", closers: ["human"] }));
    const id = inReview(f);
    fails(close(f, "carol", id), "forbidden", /only a person can verify/);
    // The coordinator manages every task, so it may close it, but its close does not verify it.
    ok(close(f, "boss", id));
    expect(verifierOf(f, id)).toBe(null);
    fails(verify(f, "boss", id), "forbidden", /only a person can verify/);
    fails(verify(f, "carol", id), "forbidden", /only a person can verify/);
    ok(verify(f, "pat", id, "cli"));
  });

  it("coordinator only: a reviewer agent and a person cannot verify", () => {
    const f = setup();
    ok(settings(f, "pat", { topic: "t", closers: ["coordinator"] }));
    const id = inReview(f);
    fails(close(f, "carol", id), "forbidden", /only the coordinator can verify/);
    // A person manages every task, so may close it, but here does not verify it.
    ok(close(f, "pat", id, "cli"));
    expect(verifierOf(f, id)).toBe(null);
    fails(verify(f, "pat", id, "cli"), "forbidden", /only the coordinator can verify/);
    fails(verify(f, "carol", id), "forbidden", /only the coordinator can verify/);
    ok(verify(f, "boss", id));
  });

  it("reviewer and human: the coordinator may still close as a reviewer agent", () => {
    const f = setup();
    const r = ok(settings(f, "pat", { topic: "t", closers: ["reviewer", "human", "reviewer"] }));
    expect(r.value.closers).toEqual(["reviewer", "human"]);
    const id = inReview(f);
    ok(close(f, "boss", id));
  });

  it("only a person changes them, and a bad list is refused", () => {
    const f = setup();
    fails(f.board.act(f.ctx("alice"), "review_settings", { topic: "t", closers: ["reviewer"] }), "forbidden", /only a person/);
    fails(settings(f, "pat", { topic: "t", closers: [] }), "bad_request");
    fails(settings(f, "pat", { topic: "t", closers: ["robot"] }), "bad_request");
    fails(settings(f, "pat", { closers: ["human"] }), "bad_request", /per topic/);
  });

  it("setting all three stores the default", () => {
    const f = setup();
    ok(settings(f, "pat", { topic: "t", closers: ["human"] }));
    ok(settings(f, "pat", { topic: "t", closers: ["human", "coordinator", "reviewer"] }));
    expect(f.sql.one("SELECT closers FROM topics WHERE name = 't'")).toEqual({ closers: null });
  });
});

describe("the review prompt", () => {
  it("a task in review shows who may close it and the built-in prompt", () => {
    const f = setup();
    const id = inReview(f);
    const listed = ok(f.board.act<{ tasks: { review?: unknown }[] }>(f.ctx("carol"), "task_list", { task: id }));
    expect(listed.value.tasks[0]?.review).toEqual({
      closers: ["coordinator", "reviewer", "human"],
      prompt: DEFAULT_REVIEW_PROMPT,
      prompt_from: "board",
    });
  });

  it("the board default replaces the built-in one, and a topic's own wins; empty goes back", () => {
    const f = setup();
    fails(settings(f, "pat", { prompt: "board rule" }), "forbidden", /human admin/);
    ok(settings(f, ADMIN, { prompt: "board rule" }));
    const id = inReview(f);
    const review = () =>
      ok(f.board.act<{ tasks: { review?: { prompt: string; prompt_from: string } }[] }>(f.ctx("carol"), "task_list", { task: id })).value
        .tasks[0]?.review;
    expect(review()).toMatchObject({ prompt: "board rule", prompt_from: "board" });
    ok(settings(f, "pat", { topic: "t", prompt: "run npm test" }));
    expect(review()).toMatchObject({ prompt: "run npm test", prompt_from: "topic" });
    ok(settings(f, "pat", { topic: "t", prompt: "" }));
    expect(review()).toMatchObject({ prompt: "board rule", prompt_from: "board" });
    ok(settings(f, ADMIN, { prompt: "" }));
    expect(review()).toMatchObject({ prompt: DEFAULT_REVIEW_PROMPT });
  });

  it("an agent may read a topic's settings without changing them", () => {
    const f = setup();
    const r = ok(f.board.act<{ closers: string[] }>(f.ctx("carol"), "review_settings", { topic: "t" }));
    expect(r.value.closers).toEqual(["coordinator", "reviewer", "human"]);
  });
});
