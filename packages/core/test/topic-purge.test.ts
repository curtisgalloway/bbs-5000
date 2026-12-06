// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Purging a cold topic (design §14, issue #6, 2026-12-04): `bbs_admin_topic_purge`
 * is a human admin power, works only on a cold topic with its name as `confirm`,
 * marks the stub, has the store delete every object under the topic's prefix,
 * and only then deletes the rows. A failed delete leaves the mark and the rows,
 * and the same call again finishes the job.
 */

import { describe, expect, it } from "vitest";
import { callToolWithCold, exportColdTopics, MemoryColdStore } from "../src/cold.ts";
import { coldKey, coldPrefix } from "../src/cold-object.ts";
import { callTool, mcpTools, TOOLS } from "../src/tools.ts";
import type { ActResult } from "../src/types.ts";
import { ADMIN, makeBoard, sha256, type Fixture } from "./helpers.ts";

const DAY = 24 * 60 * 60_000;

function ok<T>(r: ActResult<T>): Extract<ActResult<T>, { ok: true }> {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r;
}

const count = (f: Fixture, q: string, ...p: (string | number)[]) => Number(f.sql.one<{ n: number }>(q, ...p)?.n ?? 0);
const topicRow = (f: Fixture, name = "t") => f.sql.one<Record<string, unknown>>("SELECT * FROM topics WHERE name = ?", name);
const purgeRows = (f: Fixture) =>
  f.sql.all<{ action: string; result: string; actor: string; detail: string; request_id: string | null }>(
    "SELECT action, result, actor, detail, request_id FROM audit WHERE action LIKE 'admin_topic_purge%' ORDER BY seq",
  );

/**
 * alice, bob, coord (coordinator agents), pat (person, no flags); topic t by alice, then cold.
 * `otherFirst`: #other (whose task 3 is blocked by t's task 2) is archived and goes cold before t.
 */
async function coldWorld(otherFirst = false) {
  const f = makeBoard();
  for (const h of ["alice", "bob", "coord"]) f.addUser(h);
  f.addUser("pat", "human");
  ok(f.board.act(f.ctx(ADMIN), "admin_coordinator_grant", { handle: "coord" }));
  for (const h of ["alice", "bob", "coord"]) ok(f.board.act(f.ctx(h), "join", {}));
  ok(f.board.act(f.ctx("alice"), "topic_create", { name: "t" }));
  ok(f.board.act(f.ctx("alice"), "topic_create", { name: "other" }));
  ok(f.board.act(f.ctx("bob"), "subscribe", { topic: "t", level: "wake" }));
  ok(f.board.act(f.ctx("alice"), "post", { topic: "t", body: "first secret body" }));
  ok(f.board.act(f.ctx("bob"), "post", { topic: "t", body: "hey @alice" }));
  ok(f.board.act(f.ctx("alice"), "task_create", { topic: "t", title: "a" })); // 1
  ok(f.board.act(f.ctx("alice"), "task_create", { topic: "t", title: "b" })); // 2
  ok(f.board.act(f.ctx("alice"), "task_create", { topic: "other", title: "o" })); // 3
  ok(f.board.act(f.ctx("bob"), "task_claim", { task: 1 }));
  ok(f.board.act(f.ctx("alice"), "task_claim", { task: 3 }));
  ok(f.board.act(f.ctx("alice"), "task_block", { task: 3, blocked_by: [2] }));
  ok(f.board.act(f.ctx("alice"), "task_update", { task: 2, state: "cancelled" }));
  ok(f.board.act(f.ctx("bob"), "task_update", { task: 1, state: "cancelled" }));
  ok(f.board.act(f.ctx("alice"), "task_update", { task: 3, state: "cancelled" }));
  if (otherFirst) ok(f.board.act(f.ctx("coord"), "topic_archive", { topic: "other", reason: "r" }));
  f.clock.advance(1);
  ok(f.board.act(f.ctx("coord"), "topic_archive", { topic: "t", reason: "done" }));
  const store = new MemoryColdStore(sha256);
  f.clock.advance(90 * DAY);
  expect((await exportColdTopics(f.board, store)).done).toEqual(otherFirst ? ["other", "t"] : ["t"]);
  return { f, store };
}

const purge = (f: Fixture, store: MemoryColdStore | null, who: string, args: unknown, surface: "api" | "cli" = "cli") =>
  callToolWithCold(f.board, store, f.ctx(who, surface), "bbs_admin_topic_purge", args, surface);

const message = (r: { structuredContent: Record<string, unknown> }) => (r.structuredContent.error as { message: string }).message;

describe("admin_topic_purge: who and when", () => {
  it("is refused for every agent, a coordinator included, and a person without admin, each audited; nothing changes", async () => {
    const { f, store } = await coldWorld();
    ok(f.board.act(f.ctx(ADMIN), "admin_coordinator_grant", { handle: "pat" }));
    const keys = [...store.objects.keys()];
    for (const who of ["alice", "coord", "pat"]) {
      const r = await purge(f, store, who, { topic: "t", confirm: "t" }, who === "pat" ? "cli" : "api");
      expect(r.isError, who).toBe(true);
      expect(message(r), who).toBe("only a human admin can purge a topic, from the CLI or /api");
    }
    expect(purgeRows(f).map((r) => [r.action, r.result, r.actor])).toEqual([
      ["admin_topic_purge", "denied", "alice"],
      ["admin_topic_purge", "denied", "coord"],
      ["admin_topic_purge", "denied", "pat"],
    ]);
    expect(topicRow(f)).toMatchObject({ state: "cold", purge_at: null });
    expect([...store.objects.keys()]).toEqual(keys);
    expect(count(f, "SELECT COUNT(*) AS n FROM subscriptions WHERE topic = 't'")).toBe(2);
  });

  it("is refused for a hot, an archived and an unknown topic and for a wrong or missing confirm, each audited", async () => {
    const { f, store } = await coldWorld();
    ok(f.board.act(f.ctx("alice"), "topic_create", { name: "hot" }));
    ok(f.board.act(f.ctx("alice"), "topic_create", { name: "arch" }));
    ok(f.board.act(f.ctx("coord"), "topic_archive", { topic: "arch", reason: "r" }));
    const refusals: [unknown, RegExp][] = [
      [{ topic: "hot", confirm: "hot" }, /^#hot is active, not cold; only a topic in cold storage can be purged$/],
      [{ topic: "arch", confirm: "arch" }, /^#arch is archived, not cold/],
      [{ topic: "nope", confirm: "nope" }, /^no topic named #nope$/],
      [{ topic: "t", confirm: "other" }, /^confirm must be the topic's name \(t\); a purge cannot be undone$/],
      [{ topic: "t", confirm: "T" }, /^confirm must be the topic's name/],
      [{ topic: "t" }, /^confirm is required$/],
    ];
    for (const [args, re] of refusals) {
      const r = await purge(f, store, ADMIN, args);
      expect(r.isError).toBe(true);
      expect(message(r)).toMatch(re);
    }
    const rows = purgeRows(f);
    expect(rows).toHaveLength(refusals.length);
    expect(rows.every((r) => r.action === "admin_topic_purge" && r.result === "error")).toBe(true);
    expect(topicRow(f)).toMatchObject({ state: "cold", purge_at: null });
    expect(topicRow(f, "hot")).toMatchObject({ state: "active" });
    expect(store.objects.size).toBe(1);
    expect(count(f, "SELECT COUNT(*) AS n FROM cold_tasks WHERE topic = 't'")).toBe(2);
  });

  it("is refused for the human admin through a web session, audited, and nothing is marked or deleted", async () => {
    const { f, store } = await coldWorld();
    const keys = [...store.objects.keys()];
    const r = await callToolWithCold(f.board, store, f.ctx(ADMIN, "web"), "bbs_admin_topic_purge", { topic: "t", confirm: "t" }, "api");
    expect(r.isError).toBe(true);
    expect(message(r)).toBe("only a human admin can purge a topic, from the CLI or /api");
    expect(purgeRows(f).map((x) => [x.action, x.result, x.actor])).toEqual([["admin_topic_purge", "denied", ADMIN]]);
    expect(topicRow(f)).toMatchObject({ state: "cold", purge_at: null });
    expect([...store.objects.keys()]).toEqual(keys);
    expect(count(f, "SELECT COUNT(*) AS n FROM subscriptions WHERE topic = 't'")).toBe(2);
  });

  it("a board with no cold store refuses, and marks nothing, through the tool", async () => {
    const { f } = await coldWorld();
    const r = await purge(f, null, ADMIN, { topic: "t", confirm: "t" });
    expect(message(r)).toBe("this board has no cold store to purge #t's objects from");
    const sync = callTool(f.board, f.ctx(ADMIN), "bbs_admin_topic_purge", { topic: "t", confirm: "t" }, "cli");
    expect(sync.isError).toBe(true);
    expect(topicRow(f)).toMatchObject({ state: "cold", purge_at: null });
    expect(purgeRows(f).map((x) => x.result)).toEqual(["error", "error"]);
    // Refused like any other by someone who may not.
    const agent = await purge(f, null, "coord", { topic: "t", confirm: "t" }, "api");
    expect(message(agent)).toBe("only a human admin can purge a topic, from the CLI or /api");
  });

  it("is not offered on /mcp: absent from the tool list, and a call there is refused and audited", async () => {
    const { f, store } = await coldWorld();
    const tool = TOOLS.find((t) => t.name === "bbs_admin_topic_purge");
    expect(tool?.surfaces).toEqual(["api", "cli"]);
    expect(tool?.cli).toEqual(["admin", "topic", "purge"]);
    expect(mcpTools().map((t) => t.name)).not.toContain("bbs_admin_topic_purge");
    const r = await callToolWithCold(f.board, store, f.ctx("coord"), "bbs_admin_topic_purge", { topic: "t", confirm: "t" }, "mcp");
    expect(r.isError).toBe(true);
    expect(message(r)).toMatch(/not offered on mcp/);
    const sync = callTool(f.board, f.ctx("coord"), "bbs_admin_topic_purge", { topic: "t", confirm: "t" }, "mcp");
    expect(sync.isError).toBe(true);
    expect(topicRow(f)).toMatchObject({ state: "cold", purge_at: null });
    expect(store.objects.size).toBe(1);
  });
});

describe("admin_topic_purge: the purge", () => {
  it("removes every object under the prefix and every row naming the topic, leaves two audit rows, frees the name", async () => {
    const { f, store } = await coldWorld();
    // Objects left by a restore, a conflict and an earlier archive time, and neighbors that must stay.
    for (const k of ["topics/t/1.ndjson", "topics/t/999.ndjson", "topics/t/sub/2.ndjson", "topics/tt/1.ndjson", "topics/other/1.ndjson", "topics/t"]) {
      store.objects.set(k, { body: "x\n", sha256: sha256("x\n") });
    }
    // Rows that name the cold topic besides the stub, its task ids and its subscriptions.
    f.sql.exec("INSERT INTO discord_cursors (topic, seq, part) VALUES ('t', 4, 0), ('other', 5, 0)");
    f.sql.exec("INSERT INTO discord_threads (topic, thread_id) VALUES ('t', '111'), ('other', '222')");
    f.sql.exec("INSERT INTO zulip_cursors (topic, seq, part) VALUES ('t', 4, 0), ('other', 5, 0)");
    f.sql.exec("INSERT INTO admin_events (kind, handle, topic, seq, at) VALUES ('breaker', 'alice', 't', 2, 1), ('breaker', 'alice', 'other', 9, 1)");
    expect(count(f, "SELECT COUNT(*) AS n FROM cold_tasks WHERE topic = 't'")).toBe(2);
    const objectsBefore = [...store.objects.keys()].filter((k) => k.startsWith(coldPrefix("t")));
    expect(objectsBefore).toHaveLength(4);

    const r = await purge(f, store, ADMIN, { topic: "#t", confirm: "t" });
    expect(r.isError).toBe(false);
    expect(r.structuredContent).toEqual({
      topic: "t",
      purged: true,
      objects_deleted: 4,
      deleted: {
        subscriptions: 2,
        cold_blocks: 0,
        cold_tasks: 2,
        admin_events: 1,
        discord_cursors: 1,
        discord_threads: 1,
        zulip_cursors: 1,
      },
    });
    expect([...store.objects.keys()].sort()).toEqual(["topics/other/1.ndjson", "topics/t", "topics/tt/1.ndjson"]);
    expect(topicRow(f)).toBeUndefined();
    for (const q of [
      "SELECT COUNT(*) AS n FROM subscriptions WHERE topic = 't'",
      "SELECT COUNT(*) AS n FROM cold_tasks",
      "SELECT COUNT(*) AS n FROM discord_cursors WHERE topic = 't'",
      "SELECT COUNT(*) AS n FROM discord_threads WHERE topic = 't'",
      "SELECT COUNT(*) AS n FROM zulip_cursors WHERE topic = 't'",
      "SELECT COUNT(*) AS n FROM admin_events WHERE topic = 't'",
      "SELECT COUNT(*) AS n FROM messages WHERE topic = 't'",
      "SELECT COUNT(*) AS n FROM tasks WHERE topic = 't'",
    ]) {
      expect(count(f, q), q).toBe(0);
    }
    // The neighbor topic's rows are untouched.
    expect(count(f, "SELECT COUNT(*) AS n FROM discord_cursors WHERE topic = 'other'")).toBe(1);
    expect(count(f, "SELECT COUNT(*) AS n FROM admin_events WHERE topic = 'other'")).toBe(1);
    expect(count(f, "SELECT COUNT(*) AS n FROM tasks WHERE topic = 'other'")).toBe(1);

    const rows = purgeRows(f);
    expect(rows.map((x) => [x.action, x.result, x.actor])).toEqual([
      ["admin_topic_purge", "ok", ADMIN],
      ["admin_topic_purge_done", "ok", ADMIN],
    ]);
    expect(rows[0]!.request_id).toBe(rows[1]!.request_id);
    expect(JSON.parse(rows[0]!.detail)).toMatchObject({ phase: "started", prefix: "topics/t/" });
    expect(JSON.parse(rows[1]!.detail)).toMatchObject({ outcome: "purged", objects_deleted: 4 });
    // Topic name, counts and outcome only: never a message body.
    expect(JSON.stringify(rows)).not.toMatch(/secret body|hey @alice/);
    expect(f.board.verifyAudit()).toMatchObject({ ok: true });

    // Gone for good: nothing to restore or unarchive; the name is free again.
    const restore = await callToolWithCold(f.board, store, f.ctx("coord"), "bbs_topic_unarchive", { topic: "t" }, "mcp");
    expect(message(restore)).toBe("no topic named #t");
    expect(f.board.act(f.ctx("coord"), "topic_unarchive", { topic: "t" }).ok).toBe(false);
    ok(f.board.act(f.ctx("alice"), "topic_create", { name: "t" }));
    expect(ok(f.board.act(f.ctx("alice"), "post", { topic: "t", body: "new" })).value).toMatchObject({ seq: expect.any(Number) });
    expect(ok(f.board.act(f.ctx("alice"), "read", { topic: "t" })).value).toMatchObject({ state: "active" });
  });

  it("a blocker row waiting for a purged task is deleted, so a later restore of the other topic has no dangling block", async () => {
    // #other went cold first, so its object holds the row (3 blocked by 2) that t's going cold deleted.
    const { f, store } = await coldWorld(true);
    // Restoring #other while #t is still cold parks the row in cold_blocks.
    const back = await callToolWithCold(f.board, store, f.ctx(ADMIN), "bbs_topic_unarchive", { topic: "other" }, "cli");
    expect(back.structuredContent).toMatchObject({ state: "active", blocks_pending: 1 });
    expect(count(f, "SELECT COUNT(*) AS n FROM cold_blocks")).toBe(1);
    expect(count(f, "SELECT COUNT(*) AS n FROM task_blocks")).toBe(0);

    const r = await purge(f, store, ADMIN, { topic: "t", confirm: "t" });
    expect(r.structuredContent).toMatchObject({ purged: true, deleted: { cold_blocks: 1, cold_tasks: 2 } });
    expect(count(f, "SELECT COUNT(*) AS n FROM cold_blocks")).toBe(0);
    expect(count(f, "SELECT COUNT(*) AS n FROM task_blocks")).toBe(0);
    // Task 3 in #other is untouched, and the purged task ids are no longer known.
    expect(count(f, "SELECT COUNT(*) AS n FROM tasks WHERE id = 3")).toBe(1);
    expect(f.board.verifyAudit()).toMatchObject({ ok: true });
  });

  it("a restore of another cold topic drops a blocker row whose task was purged, and counts it", async () => {
    // #other went cold first and #t is purged while #other is still cold: its object still holds 3 blocked by 2.
    const { f, store } = await coldWorld(true);
    const r = await purge(f, store, ADMIN, { topic: "t", confirm: "t" });
    expect(r.structuredContent).toMatchObject({ purged: true });
    const back = await callToolWithCold(f.board, store, f.ctx(ADMIN), "bbs_topic_unarchive", { topic: "other" }, "cli");
    expect(back.structuredContent).toMatchObject({ state: "active", blocks_pending: 0, blocks_dropped: 1 });
    expect(count(f, "SELECT COUNT(*) AS n FROM cold_blocks")).toBe(0);
    expect(count(f, "SELECT COUNT(*) AS n FROM task_blocks")).toBe(0);
    expect(count(f, "SELECT COUNT(*) AS n FROM tasks WHERE id = 3")).toBe(1);
    const row = f.sql.one<{ detail: string }>("SELECT detail FROM audit WHERE action = 'topic_restore' ORDER BY seq DESC LIMIT 1");
    expect(JSON.parse(row!.detail)).toMatchObject({ blocks_dropped: 1 });
    expect(f.board.verifyAudit()).toMatchObject({ ok: true });
  });

  it("a restore parks a blocker row only while the missing task is still in cold_tasks", async () => {
    const { f, store } = await coldWorld(true);
    const back = await callToolWithCold(f.board, store, f.ctx(ADMIN), "bbs_topic_unarchive", { topic: "other" }, "cli");
    expect(back.structuredContent).toMatchObject({ blocks_pending: 1, blocks_dropped: 0 });
    expect(count(f, "SELECT COUNT(*) AS n FROM cold_blocks")).toBe(1);
  });

  it("a 1000-character store error still audits admin_topic_purge_failed and tells the caller to run the purge again", async () => {
    const { f, store } = await coldWorld();
    store.deletePrefix = async () => {
      throw new Error("x".repeat(1000));
    };
    const failed = await purge(f, store, ADMIN, { topic: "t", confirm: "t" });
    expect(failed.isError).toBe(true);
    expect(message(failed)).toMatch(/run the purge again to finish it\.$/);
    expect(purgeRows(f).map((x) => [x.action, x.result])).toEqual([
      ["admin_topic_purge", "ok"],
      ["admin_topic_purge_failed", "error"],
    ]);
    expect(topicRow(f)).toMatchObject({ state: "cold" });
  });

  it("a failed object delete leaves the marked stub and its rows; the same command finishes the job", async () => {
    const { f, store } = await coldWorld();
    for (const k of ["topics/t/1.ndjson", "topics/t/2.ndjson"]) store.objects.set(k, { body: "x\n", sha256: sha256("x\n") });
    store.failDeletesAfter = 1;
    const failed = await purge(f, store, ADMIN, { topic: "t", confirm: "t" });
    expect(failed.isError).toBe(true);
    expect(message(failed)).toBe(
      "could not delete #t's cold objects: store unavailable. The topic stays marked for purging; run the purge again to finish it.",
    );
    // One object went; the rows and the stub stay, marked.
    expect(store.objects.size).toBe(2);
    expect(topicRow(f)).toMatchObject({ state: "cold", purge_at: f.clock.t });
    expect(count(f, "SELECT COUNT(*) AS n FROM subscriptions WHERE topic = 't'")).toBe(2);
    expect(count(f, "SELECT COUNT(*) AS n FROM cold_tasks WHERE topic = 't'")).toBe(2);
    expect(purgeRows(f).map((x) => [x.action, x.result])).toEqual([
      ["admin_topic_purge", "ok"],
      ["admin_topic_purge_failed", "error"],
    ]);

    // Marked: it cannot be restored, unarchived or posted to, by anyone who could before.
    const markedAt = f.clock.t;
    f.clock.advance(1000);
    const restore = await callToolWithCold(f.board, store, f.ctx("coord"), "bbs_topic_unarchive", { topic: "t" }, "mcp");
    expect(message(restore)).toBe("#t is being purged and cannot be restored; a human admin can finish the purge");
    const admin = await callToolWithCold(f.board, store, f.ctx(ADMIN), "bbs_topic_unarchive", { topic: "t" }, "cli");
    expect(message(admin)).toMatch(/is being purged/);
    expect(f.board.act(f.ctx("coord"), "topic_unarchive", { topic: "t" }).ok).toBe(false);
    expect(f.board.act(f.ctx("bob"), "post", { topic: "t", body: "x" }).ok).toBe(false);
    expect(topicRow(f)).toMatchObject({ state: "cold", purge_at: markedAt });

    // The rerun lists what is left and finishes; it keeps the first mark and says so.
    const done = await purge(f, store, ADMIN, { topic: "t", confirm: "t" });
    expect(done.isError).toBe(false);
    expect(done.structuredContent).toMatchObject({ purged: true, objects_deleted: 2 });
    expect(store.objects.size).toBe(0);
    expect(topicRow(f)).toBeUndefined();
    const begin = purgeRows(f).filter((x) => x.action === "admin_topic_purge" && x.result === "ok");
    expect(begin.map((x) => JSON.parse(x.detail).phase)).toEqual(["started", "resumed"]);
    expect(purgeRows(f).at(-1)).toMatchObject({ action: "admin_topic_purge_done", result: "ok" });
    expect(f.board.verifyAudit()).toMatchObject({ ok: true });
  });

  it("the stub is never deleted before the objects: the rows survive every refused or failed step", async () => {
    const { f, store } = await coldWorld();
    store.failDeletesAfter = 0;
    expect((await purge(f, store, ADMIN, { topic: "t", confirm: "t" })).isError).toBe(true);
    expect(store.objects.has(coldKey("t", Number(topicRow(f)?.archived_at)))).toBe(true);
    expect(topicRow(f)).toMatchObject({ state: "cold" });
    expect(count(f, "SELECT COUNT(*) AS n FROM subscriptions WHERE topic = 't'")).toBe(2);
  });
});
