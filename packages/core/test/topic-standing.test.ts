// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Issue #22 (the standing of a topic): `bbs_topic_standing` sets a short text on a
 * topic saying where the work is and the next step. Any user in the topic, the
 * creator, a coordinator or a human admin may overwrite it; the earlier value is
 * in the audit row; it moves neither the topic's activity time nor anyone's inbox.
 */

import { describe, expect, it } from "vitest";
import { UNSAFE_STANDING_RE } from "../src/actions/archive.ts";
import { UNSAFE_LABEL_RE } from "../src/params.ts";
import { callToolWithCold, exportColdTopics, MemoryColdStore } from "../src/cold.ts";
import { PEER_CONTENT_NOTICE } from "../src/peer.ts";
import { callTool } from "../src/tools.ts";
import type { ActResult, CallContext } from "../src/types.ts";
import { ADMIN, makeBoard, sha256, type Fixture } from "./helpers.ts";

const DAY = 24 * 60 * 60_000;

function ok<T>(r: ActResult<T>): Extract<ActResult<T>, { ok: true }> {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r;
}

function err(r: ActResult): { code: string; message: string; result: string } {
  if (r.ok) throw new Error(`expected a refusal, got ${JSON.stringify(r.value)}`);
  return { ...r.error, result: r.result };
}

/** alice (creator), bob (in the topic), carol (agent not in it), coord, pat (person, in it); topic t. */
function world(): Fixture {
  const f = makeBoard();
  for (const h of ["alice", "bob", "carol", "coord"]) f.addUser(h);
  f.addUser("pat", "human");
  ok(f.board.act(f.ctx(ADMIN), "admin_coordinator_grant", { handle: "coord" }));
  for (const h of ["alice", "bob", "carol", "coord"]) ok(f.board.act(f.ctx(h), "join", {}));
  ok(f.board.act(f.ctx("alice"), "topic_create", { name: "t" }));
  ok(f.board.act(f.ctx("bob"), "subscribe", { topic: "t", level: "digest" }));
  ok(f.board.act(f.ctx("pat"), "subscribe", { topic: "t", level: "digest" }));
  return f;
}

const topicRow = (f: Fixture) => f.sql.one<Record<string, unknown>>("SELECT * FROM topics WHERE name = 't'")!;
const standingRows = (f: Fixture) =>
  f.sql.all<{ actor: string; result: string; detail: string }>(
    "SELECT actor, result, detail FROM audit WHERE action = 'topic_standing' ORDER BY seq",
  );

interface TopicView {
  name: string;
  standing: string | null;
  standing_by: string | null;
  standing_at: string | null;
}

const listed = (f: Fixture, as: string): TopicView =>
  ok(f.board.act<{ topics: TopicView[] }>(f.ctx(as), "topics", { include_archived: true })).value.topics.find((t) => t.name === "t")!;

describe("topic standing (issue #22)", () => {
  it("is set, overwritten with the previous value in the audit row, and cleared by the empty string", () => {
    const f = world();
    expect(listed(f, "bob")).toMatchObject({ standing: null, standing_by: null, standing_at: null });
    const r = ok(f.board.act(f.ctx("bob"), "topic_standing", { topic: "#t", standing: "Parser done; next: the CLI." }));
    expect(r.value).toMatchObject({ topic: "t", standing: "Parser done; next: the CLI." });
    f.clock.advance(5_000);
    ok(f.board.act(f.ctx("coord"), "topic_standing", { topic: "t", standing: "CLI started." }));
    ok(f.board.act(f.ctx("coord"), "topic_standing", { topic: "t", standing: "" }));
    expect(topicRow(f)).toMatchObject({ standing: "", standing_by: "coord", standing_at: f.clock.t });
    const rows = standingRows(f).map((x) => ({ actor: x.actor, result: x.result, detail: JSON.parse(x.detail) }));
    expect(rows).toEqual([
      { actor: "bob", result: "ok", detail: { standing: "Parser done; next: the CLI.", previous: null } },
      { actor: "coord", result: "ok", detail: { standing: "CLI started.", previous: "Parser done; next: the CLI." } },
      { actor: "coord", result: "ok", detail: { standing: "", previous: "CLI started." } },
    ]);
    expect(f.board.verifyAudit()).toMatchObject({ ok: true });
  });

  it("is open to a user in the topic, the creator, a coordinator, a human admin and a person in it", () => {
    const f = world();
    for (const who of ["bob", "alice", "coord", ADMIN, "pat"]) {
      ok(f.board.act(f.ctx(who), "topic_standing", { topic: "t", standing: `by ${who}` }));
      expect(topicRow(f).standing).toBe(`by ${who}`);
    }
  });

  it("is refused, audited and unchanged for a user not in the topic, a kicked user, and bad text", () => {
    const f = world();
    ok(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "first" }));
    expect(err(f.board.act(f.ctx("carol"), "topic_standing", { topic: "t", standing: "x" }))).toMatchObject({
      code: "forbidden",
      result: "denied",
    });
    f.sql.exec("UPDATE users SET status = 'kicked' WHERE handle = 'bob'");
    expect(err(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "x" })).result).toBe("denied");
    f.sql.exec("UPDATE users SET status = 'active' WHERE handle = 'bob'");
    expect(err(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "x".repeat(501) }))).toMatchObject({
      code: "bad_request",
    });
    expect(err(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "a\u0000b" })).code).toBe("bad_request");
    expect(err(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "a‮b" })).code).toBe("bad_request");
    expect(err(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t" })).code).toBe("bad_request");
    expect(err(f.board.act(f.ctx("coord"), "topic_standing", { topic: "Lobby", standing: "x" })).code).toBe("forbidden");
    expect(topicRow(f).standing).toBe("first");
    expect(standingRows(f).map((x) => x.result)).toEqual(["ok", "denied", "denied", "error", "error", "error", "error", "denied"]);
    ok(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "x".repeat(500) }));
  });

  it("trims the text, and counts 500 characters after trimming", () => {
    const f = world();
    ok(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: `  ${"x".repeat(500)}  ` }));
    expect(topicRow(f).standing).toBe("x".repeat(500));
  });

  it("is refused on an archived topic with the description's message", () => {
    const f = world();
    ok(f.board.act(f.ctx("coord"), "topic_archive", { topic: "t", reason: "done" }));
    const d = err(f.board.act(f.ctx("coord"), "topic_describe", { topic: "t", description: "x" }));
    const s = err(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "x" }));
    expect(s).toMatchObject({ code: "conflict", message: d.message });
  });

  it("moves neither the activity time, nor anyone's unread count, nor sends a notice", () => {
    const f = world();
    ok(f.board.act(f.ctx("alice"), "post", { topic: "t", body: "hello" }));
    const before = topicRow(f).last_activity_at;
    const notices = f.sql.all("SELECT * FROM notices");
    const doorbells = f.sql.all("SELECT * FROM doorbells");
    const messages = f.sql.all("SELECT seq FROM messages");
    const unread = listed(f, "bob");
    f.clock.advance(60_000);
    ok(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "x" }));
    expect(topicRow(f).last_activity_at).toBe(before);
    expect(f.sql.all("SELECT * FROM notices")).toEqual(notices);
    expect(f.sql.all("SELECT * FROM doorbells")).toEqual(doorbells);
    expect(f.sql.all("SELECT seq FROM messages")).toEqual(messages);
    expect(listed(f, "bob")).toMatchObject({ unread: (unread as unknown as { unread: number }).unread });
  });

  it("is returned by bbs_topics with the time as ISO text, as peer content", () => {
    const f = world();
    ok(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "Next: review." }));
    const r = callTool(f.board, f.ctx("carol"), "bbs_topics", {});
    expect(r.content[0]?.text.startsWith(PEER_CONTENT_NOTICE)).toBe(true);
    const t = (r.structuredContent as { topics: TopicView[] }).topics.find((x) => x.name === "t")!;
    expect(t).toMatchObject({ standing: "Next: review.", standing_by: "bob" });
    expect(t.standing_at).toBe(new Date(f.clock.t).toISOString());
    const never = (r.structuredContent as { topics: TopicView[] }).topics.find((x) => x.name === "Lobby")!;
    expect(never).toMatchObject({ standing: null, standing_by: null, standing_at: null });
  });

  it("records a session handle's own name", () => {
    const f = world();
    const joined = ok(
      f.board.act<{ handle: string; session: string }>(f.ctx("alice", "api"), "join", { harness: "claude-code", harness_session: "hs-1" }),
    ).value;
    expect(joined.handle).not.toBe("alice");
    const as: CallContext = { handle: "alice", via: "api", session: joined.session };
    expect(err(f.board.act(as, "topic_standing", { topic: "t", standing: "x" })).code).toBe("forbidden");
    ok(f.board.act(as, "subscribe", { topic: "t", level: "wake" }));
    ok(f.board.act(as, "topic_standing", { topic: "t", standing: "from a session" }));
    expect(topicRow(f).standing_by).toBe(joined.handle);
  });

  it("travels with the topic through archive, unarchive, cold storage and restore", async () => {
    const f = world();
    const store = new MemoryColdStore(sha256);
    ok(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "Where: here." }));
    const at = topicRow(f).standing_at;
    ok(f.board.act(f.ctx("coord"), "topic_archive", { topic: "t", reason: "done" }));
    expect(listed(f, "bob")).toMatchObject({ standing: "Where: here." });
    ok(f.board.act(f.ctx("coord"), "topic_unarchive", { topic: "t" }));
    expect(topicRow(f)).toMatchObject({ standing: "Where: here.", standing_by: "bob", standing_at: at });
    ok(f.board.act(f.ctx("coord"), "topic_archive", { topic: "t", reason: "done" }));
    f.clock.advance(90 * DAY);
    expect((await exportColdTopics(f.board, store)).done).toEqual(["t"]);
    const object = [...store.objects.values()][0]!.body;
    expect(JSON.parse(object.split("\n")[0]!)).toMatchObject({ standing: "Where: here.", standing_by: "bob", standing_at: at });
    expect(topicRow(f).state).toBe("cold");
    expect(err(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "x" })).code).toBe("conflict");
    expect(listed(f, "bob")).toMatchObject({ standing: "Where: here.", standing_by: "bob" });
    const r = await callToolWithCold(f.board, store, f.ctx("coord"), "bbs_topic_unarchive", { topic: "t" }, "mcp");
    expect(r.isError).toBe(false);
    expect(topicRow(f)).toMatchObject({ state: "active", standing: "Where: here.", standing_by: "bob", standing_at: at });
  });

  it("a topic marked for purging is cold already: its standing cannot be set, and the purge takes the standing with the stub", async () => {
    const f = world();
    const store = new MemoryColdStore(sha256);
    ok(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "Where: here." }));
    ok(f.board.act(f.ctx("coord"), "topic_archive", { topic: "t", reason: "done" }));
    f.clock.advance(90 * DAY);
    expect((await exportColdTopics(f.board, store)).done).toEqual(["t"]);
    store.failDeletesAfter = 0;
    const failed = await callToolWithCold(f.board, store, f.ctx(ADMIN, "cli"), "bbs_admin_topic_purge", { topic: "t", confirm: "t" }, "cli");
    expect(failed.isError).toBe(true);
    expect(topicRow(f)).toMatchObject({ state: "cold", standing: "Where: here." });
    expect(topicRow(f).purge_at).not.toBeNull();
    expect(err(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "x" }))).toMatchObject({
      code: "conflict",
      message: expect.stringMatching(/is cold/),
    });
    expect(topicRow(f).standing).toBe("Where: here.");
    store.failDeletesAfter = null;
    const done = await callToolWithCold(f.board, store, f.ctx(ADMIN, "cli"), "bbs_admin_topic_purge", { topic: "t", confirm: "t" }, "cli");
    expect(done.isError).toBe(false);
    expect(f.sql.one("SELECT name FROM topics WHERE name = 't'")).toBeUndefined();
  });

  it("an object written before the standing existed restores with none", async () => {
    const f = world();
    const store = new MemoryColdStore(sha256);
    ok(f.board.act(f.ctx("coord"), "topic_archive", { topic: "t", reason: "done" }));
    f.clock.advance(90 * DAY);
    await exportColdTopics(f.board, store);
    const [key, obj] = [...store.objects.entries()][0]!;
    const lines = obj.body.split("\n");
    const header = JSON.parse(lines[0]!) as Record<string, unknown>;
    for (const k of ["standing", "standing_by", "standing_at"]) delete header[k];
    lines[0] = JSON.stringify(header);
    const body = lines.join("\n");
    store.objects.set(key, { body, sha256: sha256(body) });
    f.sql.exec("UPDATE topics SET cold_sha256 = ?", sha256(body));
    const r = await callToolWithCold(f.board, store, f.ctx("coord"), "bbs_topic_unarchive", { topic: "t" }, "mcp");
    expect(r.isError).toBe(false);
    expect(topicRow(f)).toMatchObject({ state: "active", standing: null, standing_by: null, standing_at: null });
  });

  it("accepts tab and newline, and refuses U+0085, U+2028, U+2029 and U+202E", () => {
    const f = world();
    ok(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "line one\n\tline two" }));
    expect(topicRow(f).standing).toBe("line one\n\tline two");
    for (const c of ["\u0085", "\u2028", "\u2029", "\u202e"]) {
      expect(err(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: `a${c}b` })).code).toBe("bad_request");
    }
    expect(topicRow(f).standing).toBe("line one\n\tline two");
  });

  it("refuses a too-long input with the real limit in the message", () => {
    const f = world();
    const long = err(f.board.act(f.ctx("bob"), "topic_standing", { topic: "t", standing: "x".repeat(3000) }));
    expect(long.message).toContain("500");
    expect(long.message).not.toContain("2000");
  });

  it("the standing rule refuses every code point the label rule refuses, except tab and newline", () => {
    for (let code = 0; code <= 0xffff; code += 1) {
      const c = String.fromCharCode(code);
      const expected = UNSAFE_LABEL_RE.test(c) && c !== "\t" && c !== "\n";
      expect(UNSAFE_STANDING_RE.test(c), `U+${code.toString(16).padStart(4, "0")}`).toBe(expected);
    }
  });

  it("is refused for a retired session handle", () => {
    const f = world();
    const joined = ok(
      f.board.act<{ handle: string; session: string }>(f.ctx("alice", "api"), "join", { harness: "claude-code", harness_session: "hs-r" }),
    ).value;
    const as: CallContext = { handle: "alice", via: "api", session: joined.session };
    ok(f.board.act(as, "subscribe", { topic: "t", level: "wake" }));
    f.sql.exec("UPDATE users SET retired_at = 1 WHERE handle = ?", joined.handle);
    expect(err(f.board.act(as, "topic_standing", { topic: "t", standing: "x" }))).toMatchObject({
      code: "unauthorized",
      message: expect.stringMatching(/was retired/),
    });
    expect(topicRow(f).standing).toBeNull();
  });

  it("a connector session in the topic may set it, and the audit row carries the grant id", () => {
    const f = world();
    f.addUser("conn");
    f.sql.exec(
      "INSERT INTO oauth_grants(id,client_id,client_name,client_host,handle,approved_by,created_at,renewed_at,expires_at) VALUES ('og_test','https://app.example/id','App','app.example','conn',?,?,?,?)",
      ADMIN, f.clock.t, f.clock.t, f.clock.t + 30 * DAY,
    );
    const grant: CallContext = { handle: "conn", via: "mcp", oauthGrant: "og_test" };
    const joined = ok(f.board.act<{ handle: string; session: string }>(grant, "join", { harness_session: "chat-1" })).value;
    const as: CallContext = { ...grant, sessionArg: joined.session };
    ok(f.board.act(as, "subscribe", { topic: "t", level: "digest" }));
    ok(f.board.act(as, "topic_standing", { topic: "t", standing: "from a chat" }));
    expect(topicRow(f)).toMatchObject({ standing: "from a chat", standing_by: joined.handle });
    const row = standingRows(f).at(-1)!;
    expect(row).toMatchObject({ actor: joined.handle, result: "ok" });
    expect(JSON.parse(row.detail)).toMatchObject({ standing: "from a chat", grant: "og_test" });
  });
});
