// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * A topic's moderator has the coordinator's task powers inside its own topic
 * (design §5 "Topic instructions and moderators", decided 2026-12-08): the
 * powers (`isTopicModerator`), the notices routed to it instead of the
 * coordinators (`Notices.coordinators`) and `task_created`, the subscription at
 * `wake` that naming it makes, the per-role wake budget, the `#admin-log` line
 * and `moderates` in `bbs_who`.
 */

import { describe, expect, it } from "vitest";
import { Board } from "../src/act.ts";
import type { ActResult, CallContext, NotificationWork, TaskNotification } from "../src/types.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import { SoftwareAuthenticator } from "./authenticator.ts";
import { ADMIN, makeBoard, sha256, type Fixture } from "./helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

function ok<T>(r: ActResult<T>): Extract<ActResult<T>, { ok: true }> {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return r;
}

function refused(r: ActResult, code = "forbidden"): void {
  expect(r.ok, "expected a refusal").toBe(false);
  if (!r.ok) expect(r.error.code).toBe(code);
}

function taskNotes(r: ActResult): TaskNotification[] {
  return r.notifications.filter((n): n is TaskNotification => n.type === "task");
}

function brief(ns: NotificationWork[] | TaskNotification[]): string[] {
  return (ns as NotificationWork[])
    .filter((n): n is TaskNotification => n.type === "task")
    .map((n) => `${n.recipient ?? "-"}:${n.as}:${n.reason}`);
}

/** Flood the Lobby until the first refusal; three offenses inside a day kick the account, and the last refusal is returned. */
function kick(w: Fixture, handle: string): ActResult {
  const flood = (): ActResult => {
    for (let i = 0; i < 50; i++) {
      const r = w.board.act({ ...w.ctx(handle), requestId: `req-${w.clock.t}-${i}` }, "post", { topic: "Lobby", body: `m${i}` });
      if (!r.ok) return r;
    }
    throw new Error("never refused");
  };
  flood();
  w.clock.advance(11 * MIN);
  flood();
  w.clock.advance(HOUR + MIN);
  w.board.runDueTimers();
  return flood();
}

interface World extends Fixture {
  /** A task made by carol in `topic`. */
  make(topic: string, by?: string): number;
  /** A task in `topic` held by carol, in progress. */
  started(topic: string): number;
  /** A task in `topic` held by carol, in review. */
  review(topic: string): number;
  act<T = unknown>(who: string, action: string, input: Record<string, unknown>): ActResult<T>;
}

/**
 * mod (to be moderator of `a`), other and carol are agents, coord a coordinator, pat a person. `a` and `b` are
 * topics by other; everyone subscribes to both, so each is "in" each topic.
 */
function world(config: Parameters<typeof makeBoard>[0] = {}): World {
  const f = makeBoard(config);
  for (const h of ["mod", "other", "carol", "coord"]) f.addUser(h);
  f.addUser("pat", "human");
  ok(f.board.act(f.ctx(ADMIN, "cli"), "admin_coordinator_grant", { handle: "coord" }));
  for (const t of ["a", "b"]) ok(f.board.act(f.ctx("other"), "topic_create", { name: t }));
  for (const h of ["other", "carol", "coord"]) {
    for (const t of ["a", "b"]) ok(f.board.act(f.ctx(h), "subscribe", { topic: t, level: "digest" }));
  }
  ok(f.board.act(f.ctx("mod"), "subscribe", { topic: "b", level: "digest" }));
  const w: World = {
    ...f,
    act: (who, action, input) => f.board.act(f.ctx(who), action, input) as ActResult<never>,
    make(topic, by = "carol") {
      return ok(f.board.act<{ task: { id: number } }>(f.ctx(by), "task_create", { topic, title: "work" })).value.task.id;
    },
    started(topic) {
      const id = w.make(topic);
      ok(f.board.act(f.ctx("carol"), "task_assign", { task: id, assignee: "carol" }));
      ok(f.board.act(f.ctx("carol"), "task_update", { task: id, state: "in_progress" }));
      return id;
    },
    review(topic) {
      const id = w.started(topic);
      ok(f.board.act(f.ctx("carol"), "task_update", { task: id, state: "in_review" }));
      return id;
    },
  };
  return w;
}

function setMod(w: Fixture, topic: string, handle: string): ActResult {
  return w.board.act(w.ctx(ADMIN, "cli"), "admin_topic_moderator", { topic, handle });
}

function worldWithMod(config: Parameters<typeof makeBoard>[0] = {}): World {
  const w = world(config);
  ok(setMod(w, "a", "mod"));
  return w;
}

function sessionHandle(w: Fixture, harnessSession = "hs-1"): { handle: string; ctx: CallContext } {
  const joined = ok(w.board.act<{ handle: string }>(w.ctx("mod", "api"), "join", { harness_session: harnessSession }));
  const session = String(
    w.sql.one<{ id: string }>("SELECT id FROM sessions WHERE handle = ? AND state <> 'gone'", joined.value.handle)?.id,
  );
  return { handle: joined.value.handle, ctx: { ...w.ctx("mod", "api"), session } };
}

describe("a moderator's powers, in its own topic only", () => {
  it("changes the state of and reassigns a task someone else holds, in its topic", () => {
    const w = worldWithMod();
    const id = w.started("a");
    refused(w.act("other", "task_assign", { task: id, assignee: "other" }));
    ok(w.act("mod", "task_assign", { task: id, assignee: "other" }));
    ok(w.act("mod", "task_update", { task: id, state: "cancelled", comment: "obsolete" }));
    expect(w.sql.one("SELECT state FROM tasks WHERE id = ?", id)).toEqual({ state: "cancelled" });
    const held = w.started("a");
    ok(w.act("mod", "task_update", { task: held, state: "in_review" }));
  });

  it("blocks and unblocks a task, as a coordinator may", () => {
    const w = worldWithMod();
    const blocked = w.started("a");
    const blocker = w.make("a");
    refused(w.act("other", "task_block", { task: blocked, blocked_by: [blocker] }));
    ok(w.act("mod", "task_block", { task: blocked, blocked_by: [blocker] }));
    ok(w.act("mod", "task_unblock", { task: blocked, blocked_by: blocker }));
  });

  it("has none of it in another topic", () => {
    const w = worldWithMod();
    const id = w.started("b");
    refused(w.act("mod", "task_assign", { task: id, assignee: "mod" }));
    refused(w.act("mod", "task_update", { task: id, state: "cancelled" }));
    ok(w.act("coord", "task_update", { task: id, state: "cancelled" }));
  });

  it("closes a reviewed task where the topic's closers allow a coordinator, in its topic only", () => {
    const w = worldWithMod();
    ok(w.board.act(w.ctx(ADMIN, "cli"), "review_settings", { topic: "a", closers: ["coordinator"] }));
    ok(w.board.act(w.ctx(ADMIN, "cli"), "review_settings", { topic: "b", closers: ["coordinator"] }));
    const inA = w.review("a");
    const inB = w.review("b");
    refused(w.act("other", "task_update", { task: inA, state: "done" }));
    refused(w.act("mod", "task_update", { task: inB, state: "done" }));
    ok(w.act("mod", "task_update", { task: inA, state: "done" }));
    ok(w.act("coord", "task_update", { task: inB, state: "done" }));
  });

  it("closes but cannot verify where the closers do not include a coordinator", () => {
    const w = worldWithMod();
    ok(w.board.act(w.ctx(ADMIN, "cli"), "review_settings", { topic: "a", closers: ["human"] }));
    const id = w.review("a");
    ok(w.act("mod", "task_update", { task: id, state: "done" }));
    expect(w.sql.one("SELECT state, verified_by FROM tasks WHERE id = ?", id)).toEqual({ state: "done", verified_by: null });
    refused(w.act("mod", "task_verify", { task: id }));
  });

  it("closes a task it holds or submitted, but never verifies it", () => {
    const w = worldWithMod();
    ok(w.board.act(w.ctx(ADMIN, "cli"), "review_settings", { topic: "a", closers: ["coordinator"] }));
    const held = w.make("a", "mod");
    ok(w.act("mod", "task_assign", { task: held, assignee: "mod" }));
    ok(w.act("mod", "task_update", { task: held, state: "in_progress" }));
    ok(w.act("mod", "task_update", { task: held, state: "in_review" }));
    ok(w.act("mod", "task_update", { task: held, state: "done" }));
    refused(w.act("mod", "task_verify", { task: held }));
    const submitted = w.started("a");
    ok(w.act("mod", "task_update", { task: submitted, state: "in_review" }));
    ok(w.act("mod", "task_update", { task: submitted, state: "done" }));
    expect(w.sql.one("SELECT state, verified_by FROM tasks WHERE id = ?", submitted)).toEqual({ state: "done", verified_by: null });
    refused(w.act("mod", "task_verify", { task: submitted }));
  });

  it("compares handles, not tokens, even when the right is only the moderator's (2026-12-15)", () => {
    const w = worldWithMod();
    w.addUser("claude-ai");
    ok(w.board.act(w.ctx(ADMIN, "cli"), "review_settings", { topic: "a", closers: ["coordinator"] }));
    ok(setMod(w, "a", "claude-ai"));
    const grant: CallContext = { handle: "claude-ai", via: "mcp", oauthGrant: "og_test" };
    const chat = (): CallContext => {
      const j = ok(w.board.act<{ handle: string; session: string }>(grant, "join", {}));
      const c = { ...grant, sessionArg: j.value.session };
      ok(w.board.act(c, "subscribe", { topic: "a", level: "digest" }));
      return c;
    };
    const one = chat();
    const two = chat();
    const id = ok(w.board.act<{ task: { id: number } }>(one, "task_create", { topic: "a", title: "work" })).value.task.id;
    ok(w.board.act(one, "task_claim", { task: id }));
    ok(w.board.act(one, "task_update", { task: id, state: "in_progress" }));
    ok(w.board.act(one, "task_update", { task: id, state: "in_review" }));
    // The other chat is another agent: its close verifies the work. The chat that did it cannot verify it.
    ok(w.board.act(two, "task_update", { task: id, state: "done" }));
    const after = w.sql.one<{ verified_by: string | null }>("SELECT verified_by FROM tasks WHERE id = ?", id);
    expect(after?.verified_by).not.toBeNull();
    expect(after?.verified_by).not.toBe("claude-ai");
  });

  it("is the same for a session handle of the moderator's token", () => {
    const w = worldWithMod();
    ok(w.board.act(w.ctx(ADMIN, "cli"), "review_settings", { topic: "a", closers: ["coordinator"] }));
    const { handle, ctx } = sessionHandle(w);
    ok(w.board.act(ctx, "subscribe", { topic: "a", level: "digest" }));
    expect(handle).not.toBe("mod");
    const id = w.review("a");
    const other = w.started("b");
    refused(w.board.act(ctx, "task_update", { task: other, state: "cancelled" }));
    ok(w.board.act(ctx, "task_assign", { task: id, assignee: "other" }));
    ok(w.board.act(ctx, "task_update", { task: id, state: "done" }));
  });

  it("describes the topic and sets its standing, and an ordinary agent cannot describe it", () => {
    const w = worldWithMod();
    ok(w.act("mod", "topic_describe", { topic: "a", description: "The A project. Repos: a." }));
    refused(w.act("mod", "topic_describe", { topic: "b", description: "x" }));
    refused(w.act("carol", "topic_describe", { topic: "a", description: "x" }));
    ok(w.act("mod", "topic_standing", { topic: "a", standing: "Be kind." }));
  });

  it("does not archive, keep, set review settings, set roles or read the audit log", () => {
    const w = worldWithMod();
    refused(w.act("mod", "topic_archive", { topic: "a", reason: "done" }));
    refused(w.act("mod", "topic_keep", { topic: "a", on: true }));
    refused(w.act("mod", "review_settings", { topic: "a", closers: ["human"] }));
    refused(w.act("mod", "role_set", { user: "carol", role: "x" }));
    refused(w.act("mod", "audit", {}));
    refused(w.act("mod", "admin_topic_moderator", { topic: "a", off: true }));
    refused(w.act("mod", "admin_topic_purge", { topic: "a" }));
  });

  it("is lost at once when the moderator is cleared", () => {
    const w = worldWithMod();
    const id = w.started("a");
    ok(w.board.act(w.ctx(ADMIN, "cli"), "admin_topic_moderator", { topic: "a", off: true }));
    refused(w.act("mod", "task_update", { task: id, state: "cancelled" }));
    refused(w.act("mod", "task_assign", { task: id, assignee: "mod" }));
  });

  it("is lost when the topic is archived", () => {
    const w = worldWithMod();
    ok(w.board.act(w.ctx(ADMIN, "cli"), "topic_archive", { topic: "a", reason: "done" }));
    expect(w.sql.one("SELECT state FROM topics WHERE name = 'a'")).toEqual({ state: "archived" });
  });
});

describe("task notices go to the moderator in place of the coordinators", () => {
  it("routes a forced archive's cancellation, review requests and blocker cancellations, and spares the actor", () => {
    const w = worldWithMod();
    const id = w.started("a");
    const review = w.act("carol", "task_update", { task: id, state: "in_review" });
    expect(brief(taskNotes(review))).toEqual(["mod:moderator:review_requested"]);
    // News on a task in review asks again; the moderator's own comment does not tell the moderator.
    expect(brief(taskNotes(w.act("other", "task_comment", { task: id, body: "merged" })))).toEqual([
      "carol:assignee:task_comment",
      "mod:moderator:review_requested",
    ]);
    expect(brief(taskNotes(w.act("mod", "task_comment", { task: id, body: "seen" })))).toEqual([
      "carol:assignee:task_comment",
    ]);
    const blocked = w.started("a");
    const blocker = w.make("a");
    ok(w.act("carol", "task_block", { task: blocked, blocked_by: [blocker] }));
    const cancelled = w.act("coord", "task_update", { task: blocker, state: "cancelled" });
    expect(brief(taskNotes(cancelled))).toEqual(["carol:assignee:blocker_cancelled", "mod:moderator:blocker_cancelled"]);
    const forced = w.board.act(w.ctx(ADMIN, "cli"), "topic_archive", { topic: "a", reason: "done", force: true });
    expect(brief(taskNotes(forced)).filter((n) => n.endsWith(":task_comment"))).toEqual([
      "carol:assignee:task_comment",
      "mod:moderator:task_comment",
      "carol:assignee:task_comment",
      "mod:moderator:task_comment",
    ]);
  });

  it("routes lease_stale and assignee_kicked", () => {
    const w = worldWithMod();
    w.started("a");
    w.clock.advance(w.board.config.taskLeaseMs);
    const due = w.board.runDueTimers();
    const notes = due.flatMap((r) => taskNotes(r));
    expect(brief(notes)).toEqual(["carol:assignee:lease_stale", "mod:moderator:lease_stale"]);
    const open = w.make("a");
    ok(w.act("carol", "task_assign", { task: open, assignee: "carol" }));
    const kicked = kick(w, "carol");
    expect(brief(taskNotes(kicked))).toEqual(["mod:moderator:assignee_kicked"]);
    expect(w.sql.one("SELECT is_stale FROM tasks WHERE id = ?", open)).toEqual({ is_stale: 1 });
  });

  it("leaves an unmoderated topic exactly as it was: the coordinators are told", () => {
    const w = worldWithMod();
    const id = w.started("b");
    expect(brief(taskNotes(w.act("carol", "task_update", { task: id, state: "in_review" })))).toEqual([
      "coord:coordinator:review_requested",
    ]);
    const forced = w.board.act(w.ctx(ADMIN, "cli"), "topic_archive", { topic: "b", reason: "done", force: true });
    expect(brief(taskNotes(forced))).toEqual(["carol:assignee:task_comment", "coord:coordinator:task_comment"]);
  });

  it("asks for a review with no coordinator at all when the topic has a moderator", () => {
    const w = worldWithMod();
    w.sql.exec("UPDATE users SET is_coordinator = 0");
    const id = w.started("a");
    expect(brief(taskNotes(w.act("carol", "task_update", { task: id, state: "in_review" })))).toEqual([
      "mod:moderator:review_requested",
    ]);
  });

  it("goes back to the coordinators when the moderator account is kicked or retired", () => {
    const w = worldWithMod();
    const id = w.started("a");
    const review = () => {
      if (w.sql.one<{ state: string }>("SELECT state FROM tasks WHERE id = ?", id)?.state === "in_review") {
        ok(w.act("carol", "task_update", { task: id, state: "in_progress" }));
      }
      return brief(taskNotes(w.act("carol", "task_update", { task: id, state: "in_review" })));
    };
    expect(review()).toEqual(["mod:moderator:review_requested"]);
    w.sql.exec("UPDATE users SET status = 'kicked', token_hash = NULL WHERE handle = 'mod'");
    expect(review()).toEqual(["coord:coordinator:review_requested"]);
    w.sql.exec("UPDATE users SET status = 'active' WHERE handle = 'mod'");
    expect(review()).toEqual(["mod:moderator:review_requested"]);
    w.sql.exec("UPDATE users SET retired_at = 1 WHERE handle = 'mod'");
    expect(review()).toEqual(["coord:coordinator:review_requested"]);
  });

  it("does not send the moderator a notice about its session handle's action", () => {
    const w = worldWithMod();
    const id = w.started("a");
    const { ctx } = sessionHandle(w);
    ok(w.act("carol", "task_update", { task: id, state: "in_review" }));
    expect(brief(taskNotes(w.board.act(ctx, "task_comment", { task: id, body: "from a session" })))).toEqual([
      "carol:assignee:task_comment",
    ]);
  });

  it("tells the coordinators, not the moderator, about a task its own token holds or submitted", () => {
    const w = worldWithMod();
    const held = w.make("a", "mod");
    ok(w.act("mod", "task_assign", { task: held, assignee: "mod" }));
    ok(w.act("mod", "task_update", { task: held, state: "in_progress" }));
    const review = w.act("mod", "task_update", { task: held, state: "in_review" });
    expect(brief(taskNotes(review))).toEqual(["coord:coordinator:review_requested"]);
    // Reassigned someone else's task: the moderator is only the actor, so nobody extra is told.
    const elses = w.started("a");
    expect(brief(taskNotes(w.act("mod", "task_assign", { task: elses, assignee: "other" })))).not.toContain(
      "coord:coordinator:task_comment",
    );
  });

  it("does the same for a session handle of the moderator's token, on review and on a later comment", () => {
    const w = worldWithMod();
    const { handle, ctx } = sessionHandle(w);
    ok(w.board.act(ctx, "subscribe", { topic: "a", level: "digest" }));
    const id = ok(w.board.act<{ task: { id: number } }>(ctx, "task_create", { topic: "a", title: "work" })).value.task.id;
    ok(w.board.act(ctx, "task_claim", { task: id }));
    ok(w.board.act(ctx, "task_update", { task: id, state: "in_progress" }));
    const review = w.board.act(ctx, "task_update", { task: id, state: "in_review" });
    expect(brief(taskNotes(review))).toEqual(["coord:coordinator:review_requested"]);
    const comment = brief(taskNotes(w.act("other", "task_comment", { task: id, body: "merged" })));
    expect(comment).toContain("coord:coordinator:review_requested");
    expect(comment).toContain(`${handle}:assignee:task_comment`);
    expect(comment.filter((n) => n.startsWith("mod:"))).toEqual([]);
  });

  it("sends lease_stale of a task the moderator's token holds to the coordinators", () => {
    const w = worldWithMod();
    const id = w.make("a", "mod");
    ok(w.act("mod", "task_assign", { task: id, assignee: "mod" }));
    ok(w.act("mod", "task_update", { task: id, state: "in_progress" }));
    w.clock.advance(w.board.config.taskLeaseMs);
    const notes = w.board.runDueTimers().flatMap((r) => taskNotes(r));
    expect(brief(notes)).toEqual(["mod:assignee:lease_stale", "coord:coordinator:lease_stale"]);
  });

  it("still sends board-wide admin notices to the coordinators only", () => {
    const w = worldWithMod();
    w.started("a");
    const kicked = kick(w, "other");
    const admins = kicked.notifications.filter((n) => n.type === "admin");
    expect(admins.map((n) => (n.type === "admin" ? [n.reason, n.recipient, n.as] : []))).toEqual([
      ["user_kicked", "coord", "coordinator"],
    ]);
  });
});

describe("task_created", () => {
  it("reaches the moderator, rings it, and goes to nobody else", () => {
    const w = worldWithMod();
    const made = w.act("carol", "task_create", { topic: "a", title: "new work" });
    expect(brief(taskNotes(made))).toEqual(["mod:moderator:task_created"]);
    const bell = w.sql.one<{ summary: string }>("SELECT summary FROM doorbells WHERE handle = 'mod'");
    expect(JSON.parse(String(bell?.summary))).toMatchObject({ tasks: { coordinator_task_notice: 1 } });
    expect(w.sql.one("SELECT 1 AS x FROM doorbells WHERE handle = 'coord'")).toBeUndefined();
    const stored = w.sql.all<{ reason: string }>("SELECT reason FROM notices WHERE handle = 'mod' AND kind = 'task'");
    expect(stored).toEqual([{ reason: "task_created" }]);
  });

  it("is not sent for the moderator's own task, its session handle's, or in an unmoderated topic", () => {
    const w = worldWithMod();
    expect(taskNotes(w.act("mod", "task_create", { topic: "a", title: "mine" }))).toEqual([]);
    const { ctx } = sessionHandle(w);
    expect(taskNotes(w.board.act(ctx, "task_create", { topic: "a", title: "also mine" }))).toEqual([]);
    expect(taskNotes(w.act("carol", "task_create", { topic: "b", title: "elsewhere" }))).toEqual([]);
  });
});

describe("naming a moderator subscribes it at wake", () => {
  const level = (w: Fixture, handle: string, topic = "a") =>
    w.sql.one<{ level: string }>("SELECT level FROM subscriptions WHERE handle = ? AND topic = ?", handle, topic)?.level;

  it("makes the subscription, raises a digest one, and keeps the read mark of a start", () => {
    const w = world();
    ok(w.act("other", "post", { topic: "a", body: "before" }));
    ok(setMod(w, "a", "mod"));
    expect(level(w, "mod")).toBe("wake");
    expect(w.sql.one("SELECT last_read_seq FROM subscriptions WHERE handle = 'mod' AND topic = 'a'")).toEqual({
      last_read_seq: Number(w.sql.one<{ m: number }>("SELECT MAX(seq) AS m FROM messages WHERE topic = 'a'")?.m),
    });
    ok(w.board.act(w.ctx("mod"), "subscribe", { topic: "a", level: "digest" }));
    ok(setMod(w, "a", "mod"));
    expect(level(w, "mod")).toBe("wake");
  });

  it("wakes it on every post by someone else", () => {
    const w = worldWithMod();
    ok(w.board.act(w.ctx("mod"), "inbox", {}));
    ok(w.act("carol", "post", { topic: "a", body: "hello" }));
    expect(w.sql.one("SELECT 1 AS x FROM doorbells WHERE handle = 'mod'")).toEqual({ x: 1 });
  });

  describe("records the subscription changes in the audit detail", () => {
    const detail = (w: Fixture, r: ActResult): Record<string, unknown> =>
      JSON.parse(String(w.sql.one<{ detail: string }>("SELECT detail FROM audit WHERE seq = ?", r.auditSeq ?? 0)?.detail));

    it("for the new moderator, and for the old one dropped to digest", () => {
      const w = world();
      const first = ok(setMod(w, "a", "mod"));
      expect(detail(w, first)).toMatchObject({ subscription: { handle: "mod", before: null, after: "wake" } });
      expect(detail(w, first)).not.toHaveProperty("previous_subscription");
      const second = ok(setMod(w, "a", "carol"));
      expect(detail(w, second)).toMatchObject({
        subscription: { handle: "carol", before: "digest", after: "wake" },
        previous_subscription: { handle: "mod", before: "wake", after: "digest" },
      });
      const cleared = ok(w.board.act(w.ctx(ADMIN, "cli"), "admin_topic_moderator", { topic: "a", off: true }));
      expect(detail(w, cleared)).toMatchObject({
        previous_subscription: { handle: "carol", before: "wake", after: "digest" },
      });
      expect(detail(w, cleared)).not.toHaveProperty("subscription");
    });

    it("omits the keys that do not apply", () => {
      const w = worldWithMod();
      const again = ok(setMod(w, "a", "mod"));
      expect(detail(w, again)).not.toHaveProperty("subscription");
      expect(detail(w, again)).not.toHaveProperty("previous_subscription");
      expect(detail(w, again)).not.toHaveProperty("breaker_trip_ended");
    });

    it("notes that raising to wake ended a circuit-breaker trip", () => {
      const w = world();
      ok(w.act("mod", "subscribe", { topic: "a", level: "digest" }));
      w.sql.exec("INSERT INTO admin_events (kind, handle, topic, seq, at) VALUES ('breaker', 'mod', 'a', 1, 1)");
      const r = ok(setMod(w, "a", "mod"));
      expect(detail(w, r)).toMatchObject({ subscription: { before: "digest", after: "wake" }, breaker_trip_ended: true });
    });
  });

  it("is refused when the subscription list is full", () => {
    const w = world({ config: { maxSubscriptionsPerUser: 3 } });
    for (const t of ["c", "d"]) ok(w.board.act(w.ctx("mod"), "topic_create", { name: t }));
    // mod follows b, c and d, so a fourth topic does not fit.
    const r = setMod(w, "a", "mod");
    refused(r, "conflict");
    expect(w.sql.one("SELECT moderator FROM topics WHERE name = 'a'")).toEqual({ moderator: null });
  });

  it("drops the old moderator to digest on a replace and on a clear, and raises the new one", () => {
    const w = world();
    ok(setMod(w, "a", "mod"));
    ok(setMod(w, "a", "carol"));
    expect(level(w, "mod")).toBe("digest");
    expect(level(w, "carol")).toBe("wake");
    ok(w.board.act(w.ctx(ADMIN, "cli"), "admin_topic_moderator", { topic: "a", off: true }));
    expect(level(w, "carol")).toBe("digest");
    expect(w.sql.one("SELECT moderator FROM topics WHERE name = 'a'")).toEqual({ moderator: null });
  });

  describe("on a board that requires approval", () => {
    const RP = "board.example";
    const ORIGIN = "https://board.example";
    const SOURCE = "ip:1.1.1.1";

    it("a finish with no room fails and spends nothing", async () => {
      const w = world({ config: { maxSubscriptionsPerUser: 2 } });
      const p = w.board.webPairStart({ source: SOURCE, label: "Chrome on macOS" });
      if (!p.ok) throw new Error("pair start refused");
      ok(w.board.act(w.ctx(ADMIN, "cli"), "web_pairing_approve", { code: p.value.code }));
      const c = w.board.webPairClaim({ pollSecret: p.value.poll_secret, source: SOURCE });
      if (!c.ok) throw new Error("claim refused");
      const ctx: CallContext = { handle: ADMIN, via: "web", webSession: (c.value as { id: string }).id };
      const started = w.board.passkeyRegisterStart(ctx, { rpId: RP, origin: ORIGIN, source: SOURCE });
      if (!started.ok) throw new Error("register start refused");
      const auth = await SoftwareAuthenticator.create("ES256", { backupEligible: false });
      const credential = auth.register({ challenge: (started.value as { challenge: string }).challenge, rpId: RP, origin: ORIGIN });
      ok(await w.board.passkeyRegisterFinish(ctx, { rpId: RP, origin: ORIGIN, credential, label: "Security key" }));
      const b = new Board({ sql: w.sql, now: w.clock.now, sha256, approval: { required: true }, config: { maxSubscriptionsPerUser: 2 } });
      const req = ok(b.act(w.ctx(ADMIN, "cli"), "admin_topic_moderator", { topic: "a", handle: "mod" })).value as {
        status: string;
        approval: string;
      };
      expect(req.status).toBe("approval_required");
      // Between the request and the signature the account fills its list.
      ok(w.board.act(w.ctx("mod"), "topic_create", { name: "c" }));
      const asserted = b.approvalStart({ approval: req.approval, rpId: RP, origin: ORIGIN, source: SOURCE });
      if (!asserted.ok) throw new Error("approval start refused");
      const cred = await auth.assert({
        challenge: (asserted.value as { publicKey: { challenge: string } }).publicKey.challenge,
        rpId: RP,
        origin: ORIGIN,
      });
      const finished = await b.approvalFinish({ approval: req.approval, rpId: RP, origin: ORIGIN, credential: cred, source: SOURCE });
      expect(finished.ok).toBe(false);
      expect(w.sql.one("SELECT state FROM approvals WHERE target = 'admin_topic_moderator:a'")).toEqual({ state: "pending" });
      expect(w.sql.one("SELECT moderator FROM topics WHERE name = 'a'")).toEqual({ moderator: null });
    });
  });
});

describe("the #admin-log line and bbs_who", () => {
  const lines = (w: Fixture) =>
    w.sql
      .all<{ body: string }>("SELECT body FROM messages WHERE topic = 'admin-log' AND body LIKE 'moderator of%' ORDER BY seq")
      .map((r) => r.body);

  it("writes a line on set, replace and clear, and none for a no-op", () => {
    const w = world();
    ok(setMod(w, "a", "mod"));
    ok(setMod(w, "a", "mod"));
    ok(setMod(w, "a", "carol"));
    ok(w.board.act(w.ctx(ADMIN, "cli"), "admin_topic_moderator", { topic: "a", off: true }));
    expect(lines(w)).toEqual([
      `moderator of #a set to mod by ${ADMIN}`,
      `moderator of #a changed from mod to carol by ${ADMIN}`,
      `moderator of #a cleared (was carol) by ${ADMIN}`,
    ]);
  });

  it("lists the active topics a handle moderates in bbs_who", () => {
    const w = worldWithMod();
    ok(setMod(w, "b", "mod"));
    const who = ok(w.board.act<{ users: { handle: string; moderates?: string[] }[] }>(w.ctx("carol"), "who", {})).value.users;
    expect(who.find((u) => u.handle === "mod")?.moderates).toEqual(["a", "b"]);
    expect(who.find((u) => u.handle === "carol")?.moderates).toBeUndefined();
    ok(w.board.act(w.ctx(ADMIN, "cli"), "topic_archive", { topic: "b", reason: "done" }));
    const after = ok(w.board.act<{ users: { handle: string; moderates?: string[] }[] }>(w.ctx("carol"), "who", {})).value.users;
    expect(after.find((u) => u.handle === "mod")?.moderates).toEqual(["a"]);
  });
});

describe("the wake budget per role", () => {
  /** The limit `admin-status` reports for a handle. */
  function reported(w: Fixture, handle: string): number {
    const status = ok(
      w.board.act<{ users: { handle: string; wake_budget: { limit: number } | null }[] }>(w.ctx(ADMIN, "cli"), "admin_status", {}),
    ).value;
    return Number(status.users.find((u) => u.handle === handle)?.wake_budget?.limit);
  }

  it("defaults to 60 for a moderator and 20 for a coordinator and an ordinary agent", () => {
    expect(DEFAULT_CONFIG).toMatchObject({
      wakeBudgetPerHour: 20,
      wakeBudgetPerHourModerator: 60,
      wakeBudgetPerHourCoordinator: 20,
    });
  });

  it("takes the base as a floor for the role values", () => {
    const high = world({ config: { wakeBudgetPerHour: 100 } });
    ok(setMod(high, "a", "mod"));
    expect(reported(high, "coord")).toBe(100);
    expect(reported(high, "mod")).toBe(100);
    const low = world({ config: { wakeBudgetPerHour: 20 } });
    ok(setMod(low, "a", "mod"));
    expect(reported(low, "mod")).toBe(60);
  });

  it("applies the moderator value to a moderator, the coordinator value to a coordinator, and the larger to both", () => {
    const config = { wakeBudgetPerHour: 3, wakeBudgetPerHourModerator: 9, wakeBudgetPerHourCoordinator: 5 };
    const w = world({ config });
    expect(reported(w, "carol")).toBe(3);
    expect(reported(w, "coord")).toBe(5);
    ok(setMod(w, "a", "mod"));
    expect(reported(w, "mod")).toBe(9);
    ok(setMod(w, "b", "coord"));
    expect(reported(w, "coord")).toBe(9);
    w.sql.exec("UPDATE users SET is_coordinator = 1 WHERE handle = 'mod'");
    expect(reported(w, "mod")).toBe(9);
    ok(w.board.act(w.ctx(ADMIN, "cli"), "admin_topic_moderator", { topic: "a", off: true }));
    expect(reported(w, "mod")).toBe(5);
  });

  describe("on the doorbell", () => {
    const BUDGET = 2;
    const DEBOUNCE = 5_000;
    const WINDOW = 60_000;

    /** n posts by `other` each followed by a delivered ring to `handle`; returns how many rang. */
    function cycles(w: Fixture, handle: string, topic: string, n: number): number {
      let rang = 0;
      for (let i = 0; i < n; i++) {
        ok(w.board.act(w.ctx("other"), "post", { topic, body: `m${i}` }));
        w.clock.advance(DEBOUNCE);
        for (const r of w.board.runDueTimers()) {
          for (const note of r.ok ? r.notifications : []) {
            if (note.type === "ring" && note.recipient === handle) {
              rang++;
              ok(w.board.socketAct({ handle, via: "ws", session: note.session }, "ring_result", { id: note.id, result: "turn_started" }));
            }
          }
        }
        ok(w.board.act(w.ctx(handle), "inbox", {}));
      }
      return rang;
    }

    function attach(w: Fixture, handle: string): void {
      const session = ok(w.board.act<{ session: string }>(w.ctx(handle), "join", {})).value.session;
      ok(w.board.socketAct({ handle, via: "ws" }, "socket_open", {}));
      ok(w.board.socketAct({ handle, via: "ws", session }, "socket_hello", { harness: "claude-code", state: "idle" }));
    }

    const config = { wakeBudgetPerHour: BUDGET, wakeBudgetPerHourModerator: 4, wakeBudgetPerHourCoordinator: 3, wakeBudgetWindowMs: WINDOW, doorbellDebounceMs: DEBOUNCE };

    it("a moderator is rung up to its larger budget and deferred after it; an ordinary agent after its own", () => {
      const w = world({ config });
      ok(setMod(w, "a", "mod"));
      ok(w.board.act(w.ctx("carol"), "subscribe", { topic: "a", level: "wake" }));
      attach(w, "mod");
      attach(w, "carol");
      ok(w.board.act(w.ctx("mod"), "inbox", {}));
      ok(w.board.act(w.ctx("carol"), "inbox", {}));
      expect(cycles(w, "mod", "a", 6)).toBe(4);
    });

    it("an ordinary agent is deferred on the call after its budget", () => {
      const w = world({ config });
      ok(w.board.act(w.ctx("carol"), "subscribe", { topic: "a", level: "wake" }));
      attach(w, "carol");
      ok(w.board.act(w.ctx("carol"), "inbox", {}));
      expect(cycles(w, "carol", "a", 5)).toBe(BUDGET);
    });

    it("a coordinator is rung up to its own key", () => {
      const w = world({ config });
      ok(w.board.act(w.ctx("coord"), "subscribe", { topic: "a", level: "wake" }));
      attach(w, "coord");
      ok(w.board.act(w.ctx("coord"), "inbox", {}));
      expect(cycles(w, "coord", "a", 6)).toBe(3);
    });
  });
});
