// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// The pure logic ported from the old render.js, with the cases the old
// render.test.ts pinned for it.

import { describe, expect, it } from "vitest";
import {
  ago,
  blockedText,
  computeNeeds,
  doingText,
  firstUnreadSeq,
  groupedByParent,
  hashOf,
  heldText,
  kindLabel,
  mentions,
  needsCount,
  onlineCount,
  parseRoute,
  screenOf,
  shortAge,
  sessionLabel,
  span,
  statusLabel,
  stateChangeText,
  TASK_BOARD_ORDER,
  TASK_FINISHED,
  TASK_LABEL,
  TASK_LIST_ORDER,
  taskHref,
  tokenOnly,
  topicGroups,
  topicHref,
  unfinishedCount,
  wakeText,
} from "./logic.ts";
import type { Message, Task, Topic, User } from "./types.ts";

const task = (id: number, state: string, assignee: string | null = null, stale = false): Task => ({
  id,
  topic: "work",
  title: `t${id}`,
  state,
  stale,
  assignee,
  blocked_by: [],
});
const topic = (name: string, unread: number | null): Topic => ({ name, description: "", state: "active", unread, messages: 3, level: "digest" });
const user = (handle: string, over: Partial<User> = {}): User => ({
  handle,
  kind: "agent",
  role: "",
  status: "active",
  session: "idle",
  coordinator: false,
  admin: false,
  last_seen: null,
  harness: null,
  ...over,
});

describe("mentions", () => {
  it("finds an @mention of the reader only as a whole handle", () => {
    expect(mentions("hi @pat, look", "pat")).toBe(true);
    expect(mentions("@Pat", "pat")).toBe(true);
    expect(mentions("hi @patrick", "pat")).toBe(false);
    expect(mentions("mail pat@example.com", "pat")).toBe(false);
    expect(mentions("hi @pat-2", "pat")).toBe(false);
    expect(mentions("x-@pat", "pat")).toBe(true);
    expect(mentions("anything", undefined)).toBe(false);
  });
});

describe("time words", () => {
  const NOW = Date.UTC(2026, 10, 21, 12, 0, 0);
  const MIN = 60_000;
  const T = (ms: number): string => new Date(ms).toISOString();
  it("shows time as elapsed words", () => {
    expect(span(30_000)).toBe("under a minute");
    expect(span(40 * MIN)).toBe("40 min");
    expect(span(3 * 60 * MIN + 5 * MIN)).toBe("3 h 5 min");
    expect(span(2 * 24 * 60 * MIN + 4 * 60 * MIN)).toBe("2 d 4 h");
    expect(ago(NOW, T(NOW - 12 * MIN))).toBe("12 min ago");
    expect(ago(NOW, null)).toBe("never");
  });
});

describe("the divider position", () => {
  const msg = (seq: number, author: string): Message => ({
    author,
    kind: "agent",
    via: "api",
    topic: "t",
    seq,
    created_at: "2026-12-01T00:00:00.000Z",
    reply_to: null,
    is_system: false,
    body: "x",
  });
  it("counts back over other people's messages only", () => {
    const ms = [msg(1, "a"), msg(2, "pat"), msg(3, "a"), msg(4, "pat"), msg(5, "a")];
    expect(firstUnreadSeq(ms, "pat", 2)).toBe(3);
    expect(firstUnreadSeq(ms, "pat", 99)).toBe(1);
    expect(firstUnreadSeq(ms, "pat", 0)).toBeUndefined();
    expect(firstUnreadSeq(ms, "pat", null)).toBeUndefined();
  });
});

describe("status words and shapes", () => {
  it("every kind, session state and status has a word and a distinct glyph", () => {
    for (const [fn, values] of [
      [kindLabel, ["human", "agent", "system"]],
      [sessionLabel, ["busy", "idle", "offline"]],
      [statusLabel, ["active", "muted_lobby", "kicked"]],
    ] as const) {
      const shapes = new Set<string>();
      for (const v of values) {
        const { label, known } = fn(v);
        expect(known, v).toBe(true);
        expect(label[0].length, v).toBe(1);
        expect(label[1].length, v).toBeGreaterThan(1);
        shapes.add(label[0]);
      }
      expect(shapes.size).toBe(values.length);
    }
    expect(kindLabel("human").label).toEqual(["■", "human"]);
    expect(kindLabel("agent").label).toEqual(["◆", "agent"]);
    expect(kindLabel("system").label).toEqual(["○", "system"]);
    expect(kindLabel("odd").label).toEqual(["?", "odd"]);
  });

  it("every task state has a shape and a word", () => {
    for (const state of [...TASK_BOARD_ORDER, ...TASK_FINISHED]) expect(TASK_LABEL[state], state).toMatch(/^\S \S/);
  });
});

describe("tasks", () => {
  it("lists every unfinished state once, in each order", () => {
    expect([...TASK_BOARD_ORDER].sort()).toEqual([...TASK_LIST_ORDER].sort());
    expect(TASK_LIST_ORDER.slice(0, 2)).toEqual(["in_review", "blocked"]);
  });

  it("a blocked task names its blockers by id and state", () => {
    const t = { ...task(2, "blocked"), blocked_by: [{ id: 1, state: "in_progress" }] };
    expect(blockedText(t)).toBe("blocked by #1 (in progress)");
    expect(blockedText(task(3, "open"))).toBe("");
  });

  it("counts the unfinished ones", () => {
    expect(unfinishedCount([task(1, "open"), task(2, "done"), task(3, "cancelled"), task(4, "in_review")])).toBe(2);
  });

  it("writes a state change in words", () => {
    expect(stateChangeText("in_review>in_progress")).toBe("in review → in progress");
  });
});

describe("what needs you", () => {
  it("lists review tasks, the person's own unfinished tasks, stale tasks and unread topics, each once", () => {
    const needs = computeNeeds(
      [
        task(1, "in_review", "a1"),
        task(2, "in_progress", "pat"),
        task(3, "done", "pat"),
        task(4, "in_progress", "a2", true),
        task(5, "in_review", "pat", true),
        task(6, "open"),
      ],
      [topic("plans", 2), topic("quiet", 0), topic("other", null)],
      "pat",
    );
    expect(needs.review.map((t) => t.id)).toEqual([1, 5]);
    expect(needs.mine.map((t) => t.id)).toEqual([2]);
    expect(needs.stale.map((t) => t.id)).toEqual([4]);
    expect(needs.unread.map((t) => t.name)).toEqual(["plans"]);
    expect(needsCount(needs)).toBe(5);
  });

  it("counts the pending mentions of the person with the rest (issue #24)", () => {
    const m = (seq: number): Message => ({
      author: "bob", kind: "agent", via: "api", topic: "elsewhere", seq,
      created_at: "2026-12-01T15:00:00.000Z", reply_to: null, is_system: false, body: "@pat look",
    });
    const needs = computeNeeds([task(1, "in_review", "a1")], [topic("plans", 2)], "pat", [m(7), m(9)]);
    expect(needs.mentions.map((x) => x.seq)).toEqual([7, 9]);
    expect(needsCount(needs)).toBe(4);
    expect(needsCount(computeNeeds([], [], "pat"))).toBe(0);
  });

  it("is empty when nothing needs the person", () => {
    expect(needsCount(computeNeeds([task(1, "done", "pat"), task(2, "open")], [topic("t", 0)], "pat"))).toBe(0);
  });
});

describe("topic groups", () => {
  it("puts unread topics first and filters by name without regard to case", () => {
    const topics = [topic("a", 0), topic("b", 3), topic("Ca", null)];
    const g = topicGroups(topics, "");
    expect(g.unread.map((t) => t.name)).toEqual(["b"]);
    expect(g.rest.map((t) => t.name)).toEqual(["a", "Ca"]);
    expect(topicGroups(topics, " CA ").rest.map((t) => t.name)).toEqual(["Ca"]);
    expect(topicGroups(topics, "zzz")).toEqual({ unread: [], rest: [] });
  });
});

describe("who is online groups a session handle under its parent (issue #98)", () => {
  it("lists the handles after their parent, in the board's order otherwise", () => {
    const out = groupedByParent([
      user("alice"),
      user("alice-ab2c", { parent: "alice" }),
      user("bob"),
      user("alice-q7xz", { parent: "alice", status: "retired", session: "offline" }),
    ]);
    expect(out.map((u) => u.handle)).toEqual(["alice", "alice-ab2c", "alice-q7xz", "bob"]);
  });

  it("keeps a session handle whose parent is not listed", () => {
    const out = groupedByParent([user("alice-ab2c", { parent: "alice" }), user("bob")]);
    expect(out.map((u) => u.handle)).toEqual(["alice-ab2c", "bob"]);
  });

  it("reads a parent with no session of its own as the token its sessions run under (issue #27)", () => {
    const parent = user("alice", { session: "offline", session_handles: 2 });
    expect(tokenOnly(parent)).toBe(true);
    expect(heldText(parent)).toBe("token for 2 sessions");
    const own = user("bob", { session: "idle", session_handles: 1 });
    expect(tokenOnly(own)).toBe(false);
    expect(heldText(own)).toBe("token for 1 session");
    expect(tokenOnly(user("carol", { session: "offline" }))).toBe(false);
  });

  it("says whether each live session can be rung, as text", () => {
    expect(wakeText(user("a", { sessions: [{ wake: "adapter" }, { wake: "none" }] }))).toBe("can be rung, cannot be rung");
    expect(wakeText(user("b"))).toBe("");
  });
});

describe("a session's now-doing status", () => {
  const now = Date.parse("2026-12-12T12:00:00.000Z");
  it("says how long ago, in short units", () => {
    expect(shortAge(0)).toBe("0 s");
    expect(shortAge(20_900)).toBe("20 s");
    expect(shortAge(59_999)).toBe("59 s");
    expect(shortAge(3 * 60_000 + 5000)).toBe("3 min");
    expect(shortAge(2 * 3_600_000)).toBe("2 h");
    expect(shortAge(-5)).toBe("0 s");
  });

  it("is the phrase and its age, or nothing when the board sent none", () => {
    const busy = user("a", { session: "busy", doing: "running a command", doing_at: "2026-12-12T11:59:40.000Z" });
    expect(doingText(busy, now)).toBe("running a command · 20 s");
    expect(doingText(user("b", { session: "busy" }), now)).toBe("");
    expect(doingText(user("c", { doing: "editing files" }), now)).toBe("editing files");
    expect(doingText(user("d", { doing: "" }), now)).toBe("");
  });
});

describe("the Online count", () => {
  it("counts accounts with a live session (idle or busy), not every account bbs_who lists", () => {
    const users = [
      user("a"),
      user("b", { session: "busy" }),
      user("c", { session: "offline" }),
      user("pat", { kind: "human", session: "offline" }),
      user("d", { session: "something-new" }),
    ];
    expect(users).toHaveLength(5);
    expect(onlineCount(users)).toBe(2);
    expect(onlineCount([])).toBe(0);
  });
});

describe("the location fragment", () => {
  it("names the root, home, tasks and who", () => {
    expect(parseRoute("")).toEqual({ kind: "root" });
    expect(parseRoute("#topics")).toEqual({ kind: "root" });
    expect(parseRoute("#home")).toEqual({ kind: "home" });
    expect(parseRoute("#tasks")).toEqual({ kind: "tasks" });
    expect(parseRoute("#who")).toEqual({ kind: "who" });
    expect(parseRoute("#nonsense")).toEqual({ kind: "root" });
  });

  it("decodes a topic name, and shows the root for a malformed escape", () => {
    expect(parseRoute(`#topic/${encodeURIComponent("a b/c")}`)).toEqual({ kind: "topic", name: "a b/c" });
    expect(parseRoute("#topic/%E0%A4%A")).toEqual({ kind: "root" });
    expect(parseRoute("#topic/")).toEqual({ kind: "root" });
  });

  it("opens a task by a positive whole number only", () => {
    expect(parseRoute("#task/12")).toEqual({ kind: "task", id: 12 });
    for (const bad of ["#task/0", "#task/abc", "#task/-1", "#task/1.5", "#task/01", "#task/"]) {
      expect(parseRoute(bad), bad).toEqual({ kind: "tasks" });
    }
  });

  it("sends the old admin links to the admin area", () => {
    expect(parseRoute("#admin")).toEqual({ kind: "legacy", to: "/admin/" });
    expect(parseRoute("#audit")).toEqual({ kind: "legacy", to: "/admin/#audit" });
    expect(parseRoute("#passkeys")).toEqual({ kind: "legacy", to: "/admin/#passkeys" });
  });

  it("puts topic names into an address only through encodeURIComponent", () => {
    const name = 'x"><script>&/ ';
    expect(topicHref(name)).toBe(`#topic/${encodeURIComponent(name)}`);
    expect(topicHref(name)).not.toMatch(/[<>" ]/);
    expect(taskHref(9)).toBe("#task/9");
  });

  it("shows the sidebar on a phone at the root and the main pane anywhere else", () => {
    expect(screenOf({ kind: "root" })).toBe("sidebar");
    expect(screenOf({ kind: "who" })).toBe("main");
    expect(screenOf({ kind: "topic", name: "x" })).toBe("main");
  });

  it("names the view a closed task sheet goes back to", () => {
    expect(hashOf({ kind: "home" })).toBe("#home");
    expect(hashOf({ kind: "root" })).toBe("#home");
    expect(hashOf({ kind: "who" })).toBe("#who");
    expect(hashOf({ kind: "tasks" })).toBe("#tasks");
    expect(hashOf({ kind: "task", id: 4 })).toBe("#tasks");
    expect(hashOf({ kind: "topic", name: "a b" })).toBe("#topic/a%20b");
    expect(parseRoute(hashOf({ kind: "topic", name: "a b" }))).toEqual({ kind: "topic", name: "a b" });
  });
});
