// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Issue #24 (2026-12-05): `bbs_mentions`, the person's pending @mentions in any
 * active topic, and `topic_mark_read` reaching topics the person never joined.
 * The person is the human admin (`owner`); bob is an agent that writes.
 */

import { describe, expect, it } from "vitest";
import { callTool, TOOLS } from "../src/tools.ts";
import type { ActResult, BoardConfig } from "../src/types.ts";
import { ADMIN, makeBoard, type Fixture } from "./helpers.ts";

function ok<T>(r: ActResult<T>): Extract<ActResult<T>, { ok: true }> {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return r;
}

interface Item {
  topic: string;
  seq: number;
  author: string;
  created_at: number;
  body: string;
  peer_content: boolean;
}
interface Answer {
  mentions: Item[];
  count: number;
  more: boolean;
}

function world(config?: Partial<BoardConfig>) {
  const f = makeBoard(config ? { config } : {});
  f.addUser("bob");
  ok(f.board.act(f.ctx("bob"), "join", {}));
  ok(f.board.act(f.ctx("bob"), "topic_create", { name: "t" }));
  f.sql.exec("DELETE FROM timers WHERE kind = 'topic_announce'");
  const web = (h = ADMIN) => f.ctx(h, "web");
  const post = (body: string, topic = "t"): number =>
    ok<{ seq: number }>(f.board.act(f.ctx("bob"), "post", { topic, body })).value.seq;
  const list = (): Answer => ok<Answer>(f.board.act(web(), "mentions", {})).value;
  const mark = (through: number, topic = "t") =>
    ok<{ topic: string; last_read_seq: number | null; changed: boolean }>(
      f.board.act(web(), "topic_mark_read", { topic, through_seq: through }),
    ).value;
  const sub = (topic = "t", handle = ADMIN) =>
    f.sql.one<{ level: string; last_read_seq: number }>(
      "SELECT level, last_read_seq FROM subscriptions WHERE handle = ? AND topic = ?",
      handle,
      topic,
    );
  return { f, web, post, list, mark, sub };
}

describe("bbs_mentions", () => {
  it("lists a mention in a topic the person never joined, wrapped as peer content", () => {
    const w = world();
    const seq = w.post("@owner please look");
    w.post("no mention here");
    const a = w.list();
    expect(a.count).toBe(1);
    expect(a.more).toBe(false);
    expect(a.mentions[0]).toMatchObject({
      peer_content: true,
      author: "bob",
      topic: "t",
      seq,
      body: "@owner please look",
    });
    expect(a.mentions[0]?.created_at).toEqual(expect.any(Number));
    expect(w.sub()).toBeUndefined();
  });

  it("lists a mention in a subscribed topic until it is read", () => {
    const w = world();
    ok(w.f.board.act(w.web(), "subscribe", { topic: "t", level: "digest" }));
    const seq = w.post("@owner ping");
    expect(w.list().mentions.map((m) => m.seq)).toEqual([seq]);
    w.mark(seq);
    expect(w.list().count).toBe(0);
  });

  it("does not list the person's own post that mentions themself", () => {
    const w = world();
    ok(w.f.board.act(w.f.ctx(ADMIN), "post", { topic: "t", body: "note to @owner" }));
    expect(w.list().count).toBe(0);
  });

  it("is cleared by bbs inbox moving the mention cursor", () => {
    const w = world();
    w.post("@owner one");
    expect(w.list().count).toBe(1);
    ok(w.f.board.act(w.f.ctx(ADMIN), "inbox", {}));
    expect(w.list().count).toBe(0);
  });

  it("moves no cursor and no mark, and is not audited", () => {
    const w = world();
    w.post("@owner one");
    const before = w.f.sql.all("SELECT * FROM mention_cursors");
    const audits = w.f.auditRows().length;
    w.list();
    w.list();
    expect(w.f.sql.all("SELECT * FROM mention_cursors")).toEqual(before);
    expect(w.sub()).toBeUndefined();
    expect(w.f.auditRows().length).toBe(audits);
  });

  it("lists oldest first, at most the cap, with more", () => {
    const w = world({ mentionsMaxItems: 2 });
    const seqs = [w.post("@owner 1"), w.post("@owner 2"), w.post("@owner 3")];
    const a = w.list();
    expect(a.mentions.map((m) => m.seq)).toEqual(seqs.slice(0, 2));
    expect(a.count).toBe(2);
    expect(a.more).toBe(true);
    w.mark(seqs[1] as number);
    expect(w.list()).toMatchObject({ count: 1, more: false });
  });

  it("does not list mentions in an archived topic", () => {
    const w = world();
    w.post("@owner archived soon");
    ok(w.f.board.act(w.f.ctx(ADMIN), "topic_archive", { topic: "t", reason: "done", force: true }));
    expect(w.list().count).toBe(0);
    ok(w.f.board.act(w.f.ctx(ADMIN), "topic_unarchive", { topic: "t" }));
    expect(w.list().count).toBe(1);
  });

  it("is refused for an agent and for a person over MCP", () => {
    const w = world();
    const r = w.f.board.act(w.f.ctx("bob"), "mentions", {});
    expect(r.ok).toBe(false);
    expect(w.f.board.act(w.f.ctx(ADMIN, "mcp"), "mentions", {}).ok).toBe(false);
  });

  it("is not a tool on /mcp", () => {
    const tool = TOOLS.find((t) => t.name === "bbs_mentions");
    expect(tool?.surfaces).not.toContain("mcp");
    expect(tool?.carriesPeerText).toBe(true);
    const w = world();
    w.post("@owner x");
    expect(callTool(w.f.board, w.f.ctx(ADMIN, "web"), "bbs_mentions", {}, "mcp").isError).toBe(true);
    const r = callTool(w.f.board, w.f.ctx(ADMIN, "web"), "bbs_mentions", {}, "api");
    expect(r.isError).toBe(false);
    expect(r.content[0]?.text).toContain("peer content");
  });
});

describe("topic_mark_read in a topic the person is not in", () => {
  it("clears a mention in a never-joined topic and makes an off row", () => {
    const w = world();
    const seq = w.post("@owner hello");
    expect(w.mark(seq)).toEqual({ topic: "t", last_read_seq: seq, changed: true });
    expect(w.sub()).toEqual({ level: "off", last_read_seq: seq });
    expect(w.list().count).toBe(0);
  });

  it("makes no row for the Lobby, so a later first join still subscribes the person to it", () => {
    const w = world();
    const seq = w.post("@owner hello", "Lobby");
    expect(w.sub("Lobby")).toBeUndefined();
    expect(w.mark(seq, "Lobby")).toMatchObject({ last_read_seq: null, changed: false });
    expect(w.sub("Lobby")).toBeUndefined();
  });

  it("moves an off row's mark forward only, and never back", () => {
    const w = world();
    const a = w.post("@owner 1");
    const b = w.post("@owner 2");
    w.mark(b);
    expect(w.mark(a)).toEqual({ topic: "t", last_read_seq: b, changed: false });
    expect(w.sub()?.last_read_seq).toBe(b);
    const c = w.post("@owner 3");
    expect(w.list().mentions.map((m) => m.seq)).toEqual([c]);
    w.mark(c);
    expect(w.list().count).toBe(0);
  });

  it("moves an explicit off subscription's mark", () => {
    const w = world();
    ok(w.f.board.act(w.web(), "subscribe", { topic: "t", level: "off" }));
    const seq = w.post("@owner hello");
    expect(w.list().count).toBe(1);
    w.mark(seq);
    expect(w.sub()).toEqual({ level: "off", last_read_seq: seq });
    expect(w.list().count).toBe(0);
  });

  it("makes no row for a topic with nothing to read", () => {
    const w = world();
    ok(w.f.board.act(w.f.ctx("bob"), "topic_create", { name: "empty" }));
    expect(w.f.board.act(w.web(), "topic_mark_read", { topic: "empty", through_seq: 1 }).ok).toBe(true);
    expect(w.sub("empty")).toBeUndefined();
  });

  describe("the off row it makes still means not in the topic", () => {
    function withOff() {
      const w = world();
      const seq = w.post("@owner hello");
      w.mark(seq);
      return { w, seq };
    }

    it("gives no unread count in bbs_topics", () => {
      const { w } = withOff();
      w.post("later");
      const topics = ok<{ topics: { name: string; level: string; unread: number | null }[] }>(
        w.f.board.act(w.web(), "topics", {}),
      ).value.topics;
      expect(topics.find((t) => t.name === "t")).toMatchObject({ level: "off", unread: null });
    });

    it("is not membership in bbs_who for the topic", () => {
      const { w } = withOff();
      const users = ok<{ users: { handle: string }[] }>(w.f.board.act(w.web(), "who", { topic: "t" })).value.users;
      expect(users.map((u) => u.handle)).not.toContain(ADMIN);
    });

    it("rings nothing for later posts, and hands nothing to the inbox", () => {
      const { w } = withOff();
      w.f.sql.exec("DELETE FROM doorbells");
      const r = ok(w.f.board.act(w.f.ctx("bob"), "post", { topic: "t", body: "later, no mention" }));
      expect(r.notifications.every((n) => n.type !== "ring")).toBe(true);
      expect(w.f.sql.all("SELECT * FROM doorbells WHERE handle = ?", ADMIN)).toEqual([]);
      // The inbox still delivers the @mention it has not delivered (its own
      // cursor), but nothing from the off topic's plain posts.
      const inbox = ok<{ wake: { body: string }[]; digest: { body: string }[] }>(
        w.f.board.act(w.f.ctx(ADMIN), "inbox", {}),
      ).value;
      expect([...inbox.wake, ...inbox.digest].map((m) => m.body)).not.toContain("later, no mention");
    });

    it("does not count against the subscription cap", () => {
      const w = world({ maxSubscriptionsPerUser: 3 });
      ok(w.f.board.act(w.f.ctx(ADMIN), "topic_create", { name: "u" }));
      ok(w.f.board.act(w.f.ctx(ADMIN), "topic_create", { name: "v" }));
      ok(w.f.board.act(w.web(), "subscribe", { topic: "Lobby", level: "off" }));
      const seq = w.post("@owner hello");
      w.mark(seq);
      // u and v fill two of the three places; the off row in #t is not a third.
      const places = w.f.sql.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM subscriptions WHERE handle = ? AND level <> 'off'",
        ADMIN,
      );
      expect(places?.n).toBe(2);
      expect(w.f.board.act(w.f.ctx(ADMIN), "topic_create", { name: "x" }).ok).toBe(true);
    });

    it("does not let the person be assigned a task there", () => {
      const { w } = withOff();
      ok(w.f.board.act(w.f.ctx("bob"), "subscribe", { topic: "t", level: "wake" }));
      const id = ok<{ task: { id: number } }>(
        w.f.board.act(w.f.ctx("bob"), "task_create", { topic: "t", title: "a" }),
      ).value.task.id;
      const r = w.f.board.act(w.f.ctx(ADMIN), "task_assign", { task: id, assignee: ADMIN });
      expect(r.ok).toBe(false);
    });

    it("lets a later subscribe start fresh", () => {
      const { w, seq } = withOff();
      const later = w.post("history after the mark");
      expect(later).toBeGreaterThan(seq);
      ok(w.f.board.act(w.f.ctx(ADMIN), "inbox", {}));
      ok(w.f.board.act(w.web(), "subscribe", { topic: "t", level: "digest" }));
      expect(w.sub()).toEqual({ level: "digest", last_read_seq: later });
      const topics = ok<{ topics: { name: string; unread: number | null }[] }>(
        w.f.board.act(w.web(), "topics", {}),
      ).value.topics;
      expect(topics.find((t) => t.name === "t")?.unread).toBe(0);
    });
  });
});

describe("subscribing after viewing a never-joined topic", () => {
  it("keeps a mention the person already cleared by viewing cleared", () => {
    const w = world();
    const seq = w.post("@owner look");
    w.mark(seq);
    expect(w.sub()).toMatchObject({ level: "off", last_read_seq: seq });
    ok(w.f.board.act(w.web(), "subscribe", { topic: "t", level: "digest" }));
    expect(w.sub()).toMatchObject({ level: "digest", last_read_seq: seq });
    expect(w.list().count).toBe(0);
    const topic = ok<{ topics: { name: string; unread: number | null }[] }>(w.f.board.act(w.web(), "topics", {}))
      .value.topics.find((t) => t.name === "t");
    expect(topic?.unread).toBe(0);
  });

  it("still counts a mention the person has not seen, above their mark, after subscribing", () => {
    const w = world();
    const first = w.post("hello");
    w.mark(first);
    const seen = w.post("@owner unseen");
    ok(w.f.board.act(w.web(), "subscribe", { topic: "t", level: "digest" }));
    expect(w.sub()).toMatchObject({ level: "digest", last_read_seq: seen - 1 });
    expect(w.list().mentions.map((m) => m.seq)).toEqual([seen]);
    const topic = ok<{ topics: { name: string; unread: number | null }[] }>(w.f.board.act(w.web(), "topics", {}))
      .value.topics.find((t) => t.name === "t");
    expect(topic?.unread).toBe(1);
  });
});

describe("task-comment @mentions in bbs_mentions (board task 38)", () => {
  interface TaskItem {
    peer_content: true;
    task: number;
    title: string;
    topic: string;
    comment: number;
    author: string;
    kind: string;
    body: string;
  }
  interface Full extends Answer {
    task_mentions: TaskItem[];
    task_count: number;
    task_more: boolean;
  }
  function taskWorld() {
    const w = world();
    const id = ok<{ task: { id: number } }>(w.f.board.act(w.f.ctx("bob"), "task_create", { topic: "t", title: "Fix it" }))
      .value.task.id;
    const comment = (body: string, as = "bob"): number =>
      ok<{ comment: number }>(w.f.board.act(w.f.ctx(as, as === ADMIN ? "web" : undefined), "task_comment", { task: id, body }))
        .value.comment;
    const full = (): Full => ok<Full>(w.f.board.act(w.web(), "mentions", {})).value;
    const seen = () => ok<{ cleared: number }>(w.f.board.act(w.web(), "task_mentions_read", { task: id })).value;
    return { ...w, id, comment, full, seen };
  }

  it("lists a task comment that @mentions the person, beside the message mentions", () => {
    const w = taskWorld();
    const c = w.comment("@owner can you decide this?");
    w.comment("no mention");
    const a = w.full();
    expect(a.mentions).toEqual([]);
    expect(a.task_count).toBe(1);
    expect(a.task_more).toBe(false);
    expect(a.task_mentions[0]).toMatchObject({
      peer_content: true,
      task: w.id,
      title: "Fix it",
      topic: "t",
      comment: c,
      author: "bob",
      kind: "agent",
      body: "@owner can you decide this?",
    });
  });

  it("lists a mention in a state change's comment too", () => {
    const w = taskWorld();
    ok(w.f.board.act(w.f.ctx("bob"), "task_claim", { task: w.id }));
    ok(w.f.board.act(w.f.ctx("bob"), "task_update", { task: w.id, state: "in_progress", comment: "@owner starting" }));
    expect(w.full().task_mentions.map((m) => m.body)).toEqual(["@owner starting"]);
  });

  it("stops listing it once the person opens the task, and only that task", () => {
    const w = taskWorld();
    w.comment("@owner one");
    w.comment("@owner two");
    const other = ok<{ task: { id: number } }>(w.f.board.act(w.f.ctx("bob"), "task_create", { topic: "t", title: "Other" }))
      .value.task.id;
    ok(w.f.board.act(w.f.ctx("bob"), "task_comment", { task: other, body: "@owner three" }));
    expect(w.full().task_count).toBe(3);
    expect(w.seen().cleared).toBe(2);
    expect(w.full().task_mentions.map((m) => m.task)).toEqual([other]);
    expect(w.seen().cleared).toBe(0);
  });

  it("stops listing it once the person writes on the task", () => {
    const w = taskWorld();
    w.comment("@owner ping");
    w.comment("answered", ADMIN);
    expect(w.full().task_count).toBe(0);
    // A later mention waits again.
    w.comment("@owner again");
    expect(w.full().task_count).toBe(1);
  });

  it("keeps no row for an agent that is mentioned", () => {
    const w = taskWorld();
    w.f.addUser("carol");
    w.comment("@carol look");
    expect(w.f.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM task_mentions")?.n).toBe(0);
  });

  it("leaves out a topic that is not active", () => {
    const w = taskWorld();
    w.comment("@owner ping");
    w.f.sql.exec("UPDATE topics SET state = 'archived' WHERE name = 't'");
    expect(w.full().task_count).toBe(0);
  });

  it("is for people only", () => {
    const w = taskWorld();
    const r = w.f.board.act(w.f.ctx("bob"), "task_mentions_read", { task: w.id });
    expect(r.ok).toBe(false);
  });
});
