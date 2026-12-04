// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The Discord mirror's board side (design D14): the admin setting, the
 * pending batch in board order, and the cursors a run's finish moves.
 */

import { describe, expect, it } from "vitest";
import { type ActResult } from "../src/types.ts";
import { ADMIN, makeBoard, type Fixture } from "./helpers.ts";

const HOOK = "https://discord.com/api/webhooks/123456789/secret-token_part";

function ok<T>(r: ActResult<T>): Extract<ActResult<T>, { ok: true }> {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return r;
}

function setup(): Fixture {
  const f = makeBoard();
  f.addUser("alice");
  ok(f.board.act(f.ctx("alice"), "topic_create", { name: "iac" }));
  ok(f.board.act(f.ctx("alice"), "topic_create", { name: "web" }));
  ok(f.board.act(f.ctx("alice"), "post", { topic: "iac", body: "before the mirror" }));
  return f;
}

const post = (f: Fixture, topic: string, body: string) =>
  ok(f.board.act<{ seq: number }>(f.ctx("alice"), "post", { topic, body })).value.seq;

const gen = (f: Fixture): number => f.board.discordMirrorPending(1)?.generation ?? -1;

const mirror = (f: Fixture, params: Record<string, unknown> = {}) =>
  f.board.act<Record<string, unknown>>(f.ctx(ADMIN), "admin_discord_mirror", params);

describe("admin_discord_mirror", () => {
  it("is for a human admin only, never through /mcp", () => {
    const f = setup();
    const agent = f.board.act(f.ctx("alice"), "admin_discord_mirror", { webhook: HOOK });
    expect(agent.ok).toBe(false);
    f.addUser("pat", "human");
    expect(f.board.act(f.ctx("pat"), "admin_discord_mirror", {}).ok).toBe(false);
    expect(f.board.act(f.ctx(ADMIN, "mcp"), "admin_discord_mirror", {}).ok).toBe(false);
    expect(ok(mirror(f)).value).toEqual({ enabled: false });
  });

  it("turns on at the newest message, and never shows or audits the webhook's token", () => {
    const f = setup();
    const on = ok(mirror(f, { webhook: HOOK, skip: "#admin-log, Lobby" })).value;
    expect(on).toMatchObject({ enabled: true, webhook_id: "123456789", mode: "forum", skip: ["admin-log", "Lobby"], include_system: false, pending: 0 });
    expect(JSON.stringify(on)).not.toContain("secret-token");
    expect(JSON.stringify(f.auditRows())).not.toContain("secret-token");
    expect(f.board.discordMirrorDue()).toBe(false);
    post(f, "iac", "after");
    expect(f.board.discordMirrorDue()).toBe(true);
    const batch = f.board.discordMirrorPending(50);
    expect(batch?.setting).toEqual({ webhook: HOOK, mode: "forum", skip: ["admin-log", "Lobby"], includeSystem: false });
    expect(batch?.messages.map((m) => m.body)).toEqual(["after"]);
    expect(batch?.messages[0]?.peer_content).toBe(true);
  });

  it("refuses a webhook that is not Discord's, and a change while off", () => {
    const f = setup();
    expect(mirror(f, { webhook: "https://example.com/api/webhooks/1/x" }).ok).toBe(false);
    expect(mirror(f, { mode: "channel" }).ok).toBe(false);
    expect(mirror(f, { off: true, mode: "channel" }).ok).toBe(false);
    expect(mirror(f, { skip: "bad topic!" }).ok).toBe(false);
  });

  it("forgets forum posts when the webhook or mode changes, and everything when turned off", () => {
    const f = setup();
    ok(mirror(f, { webhook: HOOK }));
    const seq = post(f, "iac", "a");
    ok(f.board.discordMirrorFinish({ cursors: [{ topic: "iac", seq, part: 0 }], threads: [{ topic: "iac", thread_id: "77" }], posted: 1, skipped: 0, status: "ok", generation: gen(f) }));
    expect(f.board.discordMirrorPending(50)?.threads).toEqual({ iac: "77" });
    ok(mirror(f, { include_system: true }));
    expect(f.board.discordMirrorPending(50)?.threads).toEqual({ iac: "77" });
    ok(mirror(f, { mode: "channel" }));
    expect(f.board.discordMirrorPending(50)?.threads).toEqual({});
    ok(mirror(f, { off: true }));
    expect(f.board.discordMirrorPending(50)).toBeUndefined();
    expect(f.board.discordMirrorDue()).toBe(false);
    expect(f.sql.one("SELECT COUNT(*) AS n FROM discord_cursors")).toEqual({ n: 0 });
  });
});

describe("the mirror's batch and finish", () => {
  it("hands out messages in board order across topics, past each topic's cursor", () => {
    const f = setup();
    ok(mirror(f, { webhook: HOOK }));
    const a = post(f, "iac", "a");
    const b = post(f, "web", "b");
    const c = post(f, "iac", "c");
    expect(f.board.discordMirrorPending(50)?.messages.map((m) => [m.topic, m.seq])).toEqual([["iac", a], ["web", b], ["iac", c]]);
    expect(f.board.discordMirrorPending(2)?.messages).toHaveLength(2);
    // iac sent through a, and the first part of c; web untouched.
    ok(f.board.discordMirrorFinish({ cursors: [{ topic: "iac", seq: c - 1, part: 1 }], threads: [], posted: 2, skipped: 0, status: "stopped: rate limited", generation: gen(f) }));
    const next = f.board.discordMirrorPending(50);
    expect(next?.messages.map((m) => m.seq)).toEqual([b, c]);
    expect(next?.parts).toEqual({ iac: 1 });
    expect(ok(mirror(f)).value).toMatchObject({ pending: 2, last_status: "stopped: rate limited" });
  });

  it("never moves a cursor back", () => {
    const f = setup();
    ok(mirror(f, { webhook: HOOK }));
    const a = post(f, "iac", "a");
    const b = post(f, "iac", "b");
    ok(f.board.discordMirrorFinish({ cursors: [{ topic: "iac", seq: b, part: 0 }], threads: [], posted: 2, skipped: 0, status: "ok", generation: gen(f) }));
    ok(f.board.discordMirrorFinish({ cursors: [{ topic: "iac", seq: a, part: 0 }], threads: [], posted: 1, skipped: 0, status: "ok", generation: gen(f) }));
    expect(f.board.discordMirrorDue()).toBe(false);
  });

  it("mirrors a topic created after it was turned on from its first message", () => {
    const f = setup();
    ok(mirror(f, { webhook: HOOK }));
    ok(f.board.act(f.ctx("alice"), "topic_create", { name: "fresh" }));
    post(f, "fresh", "hello");
    expect(f.board.discordMirrorPending(50)?.messages.filter((m) => m.topic === "fresh").map((m) => m.body)).toEqual(["hello"]);
  });

  it("writes one audit row per finish and none for an idle check", () => {
    const f = setup();
    ok(mirror(f, { webhook: HOOK }));
    const before = f.auditRows().length;
    f.board.discordMirrorDue();
    f.board.discordMirrorPending(50);
    expect(f.auditRows().length).toBe(before);
    const seq = post(f, "iac", "a");
    const mid = f.auditRows().length;
    ok(f.board.discordMirrorFinish({ cursors: [{ topic: "iac", seq, part: 0 }], threads: [], posted: 1, skipped: 0, status: "ok", generation: gen(f) }));
    const rows = f.auditRows();
    expect(rows.length).toBe(mid + 1);
    expect(rows.at(-1)).toMatchObject({ action: "discord_mirror_finish", actor: "system" });
  });

  it("ignores a finish after the mirror was turned off", () => {
    const f = setup();
    ok(mirror(f, { webhook: HOOK }));
    const seq = post(f, "iac", "a");
    ok(mirror(f, { off: true }));
    expect(ok(f.board.discordMirrorFinish({ cursors: [{ topic: "iac", seq, part: 0 }], threads: [], posted: 1, skipped: 0, status: "ok", generation: gen(f) })).value).toEqual({ applied: false });
    expect(f.sql.one("SELECT COUNT(*) AS n FROM discord_cursors")).toEqual({ n: 0 });
  });

  it("does not replay messages that were off the board when it was turned on (an archived topic)", () => {
    const f = setup();
    const old = post(f, "web", "archived history");
    // What a cold archive does: the topic's rows leave the table, to come back with their seqs.
    const row = f.sql.one<Record<string, unknown>>("SELECT * FROM messages WHERE seq = ?", old);
    f.sql.exec("DELETE FROM messages WHERE seq = ?", old);
    ok(mirror(f, { webhook: HOOK }));
    f.sql.exec(
      "INSERT INTO messages (seq, topic, author, author_kind, via, body, mentions, is_system, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      old, row?.topic as string, row?.author as string, row?.author_kind as string, row?.via as string, row?.body as string, "[]", 0, 0,
    );
    expect(f.board.discordMirrorDue()).toBe(false);
  });

  it("moves its start up after a run, so the idle check reads only new rows", () => {
    const f = setup();
    ok(mirror(f, { webhook: HOOK }));
    const a = post(f, "iac", "a");
    const b = post(f, "web", "b");
    ok(f.board.discordMirrorFinish({ cursors: [{ topic: "iac", seq: a, part: 0 }], threads: [], posted: 1, skipped: 0, status: "ok", generation: gen(f) }));
    // web's b is still pending: the start stops just below it.
    expect(f.sql.one("SELECT start_seq FROM discord_mirror")).toEqual({ start_seq: b - 1 });
    expect(f.board.discordMirrorPending(50)?.messages.map((m) => m.seq)).toEqual([b]);
    ok(f.board.discordMirrorFinish({ cursors: [{ topic: "web", seq: b, part: 0 }], threads: [], posted: 1, skipped: 0, status: "ok", generation: gen(f) }));
    expect(f.sql.one("SELECT start_seq FROM discord_mirror")).toEqual({ start_seq: b });
    expect(f.sql.one("SELECT COUNT(*) AS n FROM discord_cursors")).toEqual({ n: 0 });
    expect(f.board.discordMirrorDue()).toBe(false);
    const c = post(f, "iac", "c");
    expect(f.board.discordMirrorPending(50)?.messages.map((m) => m.seq)).toEqual([c]);
  });

  it("keeps a part count below the start", () => {
    const f = setup();
    ok(mirror(f, { webhook: HOOK }));
    const a = post(f, "iac", "long");
    ok(f.board.discordMirrorFinish({ cursors: [{ topic: "iac", seq: a - 1, part: 2 }], threads: [], posted: 2, skipped: 0, status: "stopped", generation: gen(f) }));
    const next = f.board.discordMirrorPending(50);
    expect(next?.messages.map((m) => m.seq)).toEqual([a]);
    expect(next?.parts).toEqual({ iac: 2 });
  });

  it("records no forum post made under an older setting", () => {
    const f = setup();
    ok(mirror(f, { webhook: HOOK }));
    const a = post(f, "iac", "a");
    const old = gen(f);
    ok(mirror(f, { webhook: "https://discord.com/api/webhooks/999/other" }));
    expect(gen(f)).not.toBe(old);
    ok(f.board.discordMirrorFinish({ cursors: [{ topic: "iac", seq: a, part: 0 }], threads: [{ topic: "iac", thread_id: "77" }], posted: 1, skipped: 0, status: "ok", generation: old }));
    expect(f.board.discordMirrorPending(50)?.threads).toEqual({});
    // Nor does it move a cursor: the new setting sends the message again.
    expect(f.board.discordMirrorPending(50)?.messages.map((m) => m.seq)).toEqual([a]);
  });
});

describe("backfill", () => {
  it("turned on with backfill, hands out every message on the board, oldest first", () => {
    const f = setup();
    const on = ok(mirror(f, { webhook: HOOK, backfill: true })).value;
    expect(on).toMatchObject({ enabled: true });
    expect(on["pending"]).toBeGreaterThan(0);
    post(f, "web", "after");
    // The board's own announcements are handed out too; the Worker skips them unless include_system.
    const own = (f.board.discordMirrorPending(50)?.messages ?? []).filter((m) => !m.is_system);
    expect(own.map((m) => [m.topic, m.body])).toEqual([["iac", "before the mirror"], ["web", "after"]]);
    const row = f.auditRows().find((r) => r.action === "admin_discord_mirror");
    expect(JSON.parse(String(row?.detail))).toMatchObject({ started: true, backfill: true });
  });

  it("on a running mirror, starts over: every message again, in new forum posts", () => {
    const f = setup();
    ok(mirror(f, { webhook: HOOK }));
    const a = post(f, "iac", "a");
    const b = post(f, "web", "long");
    // iac sent through a; web's b cut short after two parts.
    ok(f.board.discordMirrorFinish({ cursors: [{ topic: "iac", seq: a, part: 0 }, { topic: "web", seq: b - 1, part: 2 }], threads: [{ topic: "iac", thread_id: "77" }], posted: 3, skipped: 0, status: "stopped", generation: gen(f) }));
    expect(f.board.discordMirrorPending(50)?.parts).toEqual({ web: 2 });
    ok(mirror(f, { backfill: true }));
    const batch = f.board.discordMirrorPending(50);
    expect(batch?.messages.filter((m) => !m.is_system).map((m) => m.body)).toEqual(["before the mirror", "a", "long"]);
    expect(batch?.threads).toEqual({});
    expect(batch?.parts).toEqual({});
  });

  it("is not cut short by a run that was in flight when it started", () => {
    const f = setup();
    ok(mirror(f, { webhook: HOOK }));
    const a = post(f, "iac", "a");
    const inFlight = gen(f);
    ok(mirror(f, { backfill: true }));
    ok(f.board.discordMirrorFinish({ cursors: [{ topic: "iac", seq: a, part: 0 }], threads: [{ topic: "iac", thread_id: "77" }], posted: 1, skipped: 0, status: "ok", generation: inFlight }));
    expect(f.board.discordMirrorPending(50)?.messages.filter((m) => !m.is_system).map((m) => m.body)).toEqual(["before the mirror", "a"]);
  });

  it("is refused with off", () => {
    const f = setup();
    ok(mirror(f, { webhook: HOOK }));
    const before = f.sql.one("SELECT start_seq, updated_at FROM discord_mirror");
    const refused = mirror(f, { off: true, backfill: true });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe("bad_request");
    expect(f.sql.one("SELECT start_seq, updated_at FROM discord_mirror")).toEqual(before);
  });
});
