// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The alert intake's board side (design D16): one task per alert key, repeats
 * as throttled comments, a new task after the old one closed, a resolved
 * comment, the topic choice, the handle's conditions and the caps.
 */

import { describe, expect, it } from "vitest";
import type { AlertRecord } from "../src/actions/alerts.ts";
import { ADMIN, makeBoard, type Fixture } from "./helpers.ts";

function alert(over: Partial<AlertRecord> = {}): AlertRecord {
  return {
    source: "cloudflare",
    key: "cloudflare:workers_issue:i-1",
    subject: "shop-api",
    title: "Worker error: shop-api: boom",
    firing: true,
    summary: "boom happened\nsecond line",
    details: "boom happened\n\n```json\n{}\n```",
    ...over,
  };
}

const deliver = (f: Fixture, alerts: AlertRecord[], extra: { topic?: string; defaultTopic?: string } = {}) => {
  const r = f.board.alertIntakeDeliver({ alerts, ...extra });
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r;
};

function topic(f: Fixture, name: string, description = ""): void {
  const r = f.board.act(f.ctx("alice"), "topic_create", { name, description });
  if (!r.ok) throw new Error(r.error.message);
}

function setup(): Fixture {
  const f = makeBoard();
  f.addUser("alice");
  topic(f, "alerts", "Alerts. Repos: none");
  return f;
}

const tasks = (f: Fixture) =>
  f.sql.all<{ id: number; topic: string; title: string; description: string; state: string; created_by: string }>(
    "SELECT id, topic, title, description, state, created_by FROM tasks ORDER BY id",
  );
const comments = (f: Fixture, task: number) =>
  f.sql.all<{ body: string; author: string }>("SELECT body, author FROM task_comments WHERE task = ? ORDER BY id", task);

describe("alert_intake_deliver", () => {
  it("files a new alert as an open task by the agent alerts, which has no credential", () => {
    const f = setup();
    const r = deliver(f, [alert()]);
    expect(r.value.filed).toEqual([{ task: 1, topic: "alerts", outcome: "created" }]);
    const [t] = tasks(f);
    expect(t).toMatchObject({ topic: "alerts", title: "Worker error: shop-api: boom", state: "open", created_by: "alerts" });
    expect(t?.description).toContain("boom happened");
    expect(t?.description).toContain("Filed by the board's alert intake from cloudflare; repeats of the same alert are added as comments here.");
    expect(f.sql.one("SELECT kind, token_hash, parent FROM users WHERE handle = 'alerts'")).toEqual({ kind: "agent", token_hash: null, parent: null });
    expect(f.sql.one("SELECT level FROM subscriptions WHERE handle = 'alerts' AND topic = 'alerts'")).toEqual({ level: "digest" });
    const audit = f.auditRows().filter((a) => a["action"] === "alert_intake_deliver");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: "system", via: "system", result: "ok" });
  });

  it("answers an empty delivery without writing", () => {
    const f = setup();
    const before = f.auditRows().length;
    expect(deliver(f, []).value.filed).toEqual([]);
    expect(f.auditRows().length).toBe(before);
  });

  it("tells the topic's moderator of a new task", () => {
    const f = setup();
    f.addUser("mod");
    f.board.act(f.ctx("mod"), "subscribe", { topic: "alerts" });
    const m = f.board.act(f.ctx(ADMIN, "cli"), "admin_topic_moderator", { topic: "alerts", handle: "mod" });
    expect(m.ok).toBe(true);
    const r = deliver(f, [alert()]);
    expect(r.notifications).toContainEqual(expect.objectContaining({ type: "task", reason: "task_created", recipient: "mod", as: "moderator", task: 1 }));
  });

  it("adds a repeat as a comment, at most one an hour, and counts every one", () => {
    const f = setup();
    deliver(f, [alert()]);
    f.clock.advance(60_000);
    const r2 = deliver(f, [alert()]);
    expect(r2.value.filed).toEqual([{ task: 1, topic: "alerts", outcome: "repeat" }]);
    expect(comments(f, 1)).toEqual([]);
    f.clock.advance(3600_000);
    deliver(f, [alert()]);
    expect(comments(f, 1)).toEqual([{ author: "alerts", body: "Seen again (3 times): boom happened" }]);
    f.clock.advance(60_000);
    deliver(f, [alert()]);
    expect(comments(f, 1)).toHaveLength(1);
    expect(f.sql.one("SELECT count FROM alert_tasks")).toEqual({ count: 4 });
    expect(tasks(f)).toHaveLength(1);
  });

  it("files a new task, naming the old one, when the old one was closed", () => {
    const f = setup();
    deliver(f, [alert()]);
    f.sql.exec("UPDATE tasks SET state = 'done' WHERE id = 1");
    const r = deliver(f, [alert()]);
    expect(r.value.filed).toEqual([{ task: 2, topic: "alerts", outcome: "reopened" }]);
    expect(tasks(f)[1]?.description).toContain("Came back after task 1 was closed.");
    expect(f.sql.one("SELECT task_id, count FROM alert_tasks")).toEqual({ task_id: 2, count: 2 });
    f.sql.exec("UPDATE tasks SET state = 'cancelled' WHERE id = 2");
    expect(deliver(f, [alert()]).value.filed[0]?.outcome).toBe("reopened");
  });

  it("comments once on a resolved alert, leaves the state, and ignores an unknown one", () => {
    const f = setup();
    expect(deliver(f, [alert({ firing: false })]).value.filed).toEqual([]);
    expect(tasks(f)).toEqual([]);
    deliver(f, [alert()]);
    f.sql.exec("UPDATE tasks SET state = 'in_progress' WHERE id = 1");
    f.clock.advance(1000);
    const r = deliver(f, [alert({ firing: false })]);
    expect(r.value.filed).toEqual([{ task: 1, topic: "alerts", outcome: "resolved" }]);
    expect(comments(f, 1)).toEqual([{ author: "alerts", body: "Resolved at the source at 2026-11-20T12:00:01.000Z; check before closing." }]);
    expect(tasks(f)[0]?.state).toBe("in_progress");
    deliver(f, [alert({ firing: false })]);
    expect(comments(f, 1)).toHaveLength(1);
    f.clock.advance(1000);
    expect(deliver(f, [alert()]).value.filed[0]?.outcome).toBe("repeat");
    expect(comments(f, 1)).toHaveLength(2);
  });

  it("ignores a resolved alert whose task is closed", () => {
    const f = setup();
    deliver(f, [alert()]);
    f.sql.exec("UPDATE tasks SET state = 'done' WHERE id = 1");
    expect(deliver(f, [alert({ firing: false })]).value.filed).toEqual([]);
    expect(comments(f, 1)).toEqual([]);
  });

  it("strips control characters from the title and the details", () => {
    const f = setup();
    deliver(f, [alert({ title: "bad\u0007 \u202etitle\nline", details: "x\u0000y\u202ez" })]);
    const [t] = tasks(f);
    expect(t?.title).toBe("bad title line");
    expect(t?.description).toContain("x y z");
  });

  it("keeps a long title and description within the board's limits", () => {
    const f = setup();
    deliver(f, [alert({ title: "t".repeat(500), details: "d".repeat(100_000) })]);
    const [t] = tasks(f);
    expect(t?.title.length).toBeLessThanOrEqual(f.board.config.maxTaskTitleLength);
    expect(t?.description.length).toBeLessThanOrEqual(f.board.config.maxTaskCommentLength);
    expect(t?.description).toContain("Filed by the board's alert intake");
  });
});

describe("alert intake topic choice", () => {
  it("matches a topic by name, with a trailing environment or role suffix removed", () => {
    const f = setup();
    topic(f, "shop-api");
    topic(f, "billing");
    const r = deliver(f, [
      alert({ key: "a", subject: "shop-api" }),
      alert({ key: "b", subject: "shop-api-staging" }),
      alert({ key: "c", subject: "Billing-Worker" }),
      alert({ key: "d", subject: "billing-receiver" }),
    ]);
    expect(r.value.filed.map((x) => x.topic)).toEqual(["shop-api", "shop-api", "billing", "billing"]);
  });

  it("matches a topic whose description lists the subject under Repos:", () => {
    const f = setup();
    topic(f, "storefront", "The shop. Repos: example/shop-api, example/web-ui");
    topic(f, "other", "Something else. Repos: elsewhere");
    const r = deliver(f, [alert({ key: "a", subject: "shop-api" }), alert({ key: "b", subject: "web-ui-prod" }), alert({ key: "c", subject: "example/shop-api" })]);
    expect(r.value.filed.map((x) => x.topic)).toEqual(["storefront", "storefront", "storefront"]);
  });

  it("prefers a name match over a Repos match", () => {
    const f = setup();
    topic(f, "aaa", "Repos: shop-api");
    topic(f, "shop-api");
    expect(deliver(f, [alert()]).value.filed[0]?.topic).toBe("shop-api");
  });

  it("uses ?topic when it names an active topic, and the default otherwise", () => {
    const f = setup();
    topic(f, "shop-api");
    topic(f, "pinned");
    expect(deliver(f, [alert({ key: "a" })], { topic: "pinned" }).value.filed[0]?.topic).toBe("pinned");
    expect(deliver(f, [alert({ key: "b" })], { topic: "nonesuch" }).value.filed[0]?.topic).toBe("alerts");
    expect(deliver(f, [alert({ key: "c", subject: null })]).value.filed[0]?.topic).toBe("alerts");
  });

  it("never files in the Lobby or #admin-log, even when named", () => {
    const f = setup();
    expect(deliver(f, [alert({ key: "a" })], { topic: "Lobby" }).value.filed[0]?.topic).toBe("alerts");
    expect(deliver(f, [alert({ key: "b", subject: "lobby" })]).value.filed[0]?.topic).toBe("alerts");
    expect(deliver(f, [alert({ key: "c" })], { topic: "#admin-log" }).value.filed[0]?.topic).toBe("alerts");
  });

  it("falls back to the default topic when the matched topic is archived", () => {
    const f = setup();
    topic(f, "shop-api");
    f.sql.exec("UPDATE topics SET state = 'archived' WHERE name = 'shop-api'");
    expect(deliver(f, [alert()]).value.filed[0]?.topic).toBe("alerts");
  });

  it("makes the default topic, owned by the board and announced, when it does not exist", () => {
    const f = makeBoard();
    const r = deliver(f, [alert()]);
    expect(r.value.filed).toEqual([{ task: 1, topic: "alerts", outcome: "created" }]);
    expect(f.sql.one("SELECT created_by, state, description FROM topics WHERE name = 'alerts'")).toEqual({
      created_by: "system",
      state: "active",
      description: "Monitoring alerts filed by the board's alert intake; one task per problem. Repos: none.",
    });
    const lobby = f.sql.all<{ body: string }>("SELECT body FROM messages WHERE topic = 'Lobby' AND is_system = 1");
    expect(lobby.some((m) => m.body.includes("#alerts"))).toBe(true);
    expect(r.notifications.some((n) => n.type === "message")).toBe(true);
  });

  it("uses the named default topic, and refuses when it exists but is not active", () => {
    const f = makeBoard();
    const r = deliver(f, [alert()], { defaultTopic: "monitoring" });
    expect(r.value.filed[0]?.topic).toBe("monitoring");
    f.sql.exec("UPDATE topics SET state = 'archived' WHERE name = 'monitoring'");
    const bad = f.board.alertIntakeDeliver({ alerts: [alert({ key: "z" })], defaultTopic: "monitoring" });
    expect(bad.ok).toBe(false);
    expect(tasks(f)).toHaveLength(1);
  });
});

describe("alert intake handle", () => {
  it("refuses when an account named alerts can sign in", () => {
    const f = makeBoard();
    f.addUser("alerts");
    const r = f.board.alertIntakeDeliver({ alerts: [alert()] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("already exists");
    expect(tasks(f)).toEqual([]);
  });

  it("refuses a case variant, and a human account", () => {
    const f = makeBoard();
    f.addUser("Alerts");
    expect(f.board.alertIntakeDeliver({ alerts: [alert()] }).ok).toBe(false);
    const g = makeBoard();
    g.addUser("alerts", "human");
    expect(g.board.alertIntakeDeliver({ alerts: [alert()] }).ok).toBe(false);
  });

  it("accepts its own earlier account", () => {
    const f = setup();
    deliver(f, [alert({ key: "a" })]);
    expect(deliver(f, [alert({ key: "b" })]).value.filed[0]?.outcome).toBe("created");
  });
});

describe("alert intake caps", () => {
  const many = (n: number, prefix = "k") => Array.from({ length: n }, (_, i) => alert({ key: `${prefix}${i}`, title: `Alert ${prefix}${i}` }));

  it("takes at most 20 alerts a delivery", () => {
    const f = setup();
    const r = deliver(f, many(25));
    expect(r.value.filed).toHaveLength(20);
    expect(r.value.dropped).toBe(5);
    expect(tasks(f)).toHaveLength(20);
  });

  it("files at most 50 new tasks an hour, and one flood task counts the rest", () => {
    const f = setup();
    deliver(f, many(20, "a"));
    deliver(f, many(20, "b"));
    const r = deliver(f, many(20, "c"));
    const outcomes = r.value.filed.map((x) => x.outcome);
    expect(outcomes.filter((o) => o === "created")).toHaveLength(10);
    expect(outcomes.filter((o) => o === "suppressed")).toHaveLength(10);
    const flood = tasks(f).filter((t) => t.title.startsWith("Alert flood"));
    expect(flood).toHaveLength(1);
    expect(flood[0]).toMatchObject({ title: "Alert flood: 10 alerts suppressed", topic: "alerts" });
    deliver(f, many(3, "d"));
    expect(tasks(f).filter((t) => t.title.startsWith("Alert flood"))[0]?.title).toBe("Alert flood: 13 alerts suppressed");
    expect(tasks(f)).toHaveLength(51);
    expect(f.sql.one("SELECT COUNT(*) AS n FROM alert_tasks")).toEqual({ n: 63 });
  });

  it("files a held-back alert once the hour has passed, and comments on a repeat of a filed one", () => {
    const f = setup();
    deliver(f, many(20, "a"));
    deliver(f, many(20, "b"));
    deliver(f, many(20, "c"));
    expect(deliver(f, [alert({ key: "c19", title: "Alert c19" })]).value.filed[0]?.outcome).toBe("suppressed");
    expect(deliver(f, [alert({ key: "a0", title: "Alert a0" })]).value.filed[0]?.outcome).toBe("repeat");
    f.clock.advance(3600_001);
    expect(deliver(f, [alert({ key: "c19", title: "Alert c19" })]).value.filed[0]?.outcome).toBe("created");
  });

  it("starts a new flood task in the next hour", () => {
    const f = setup();
    deliver(f, many(20, "a"));
    deliver(f, many(20, "b"));
    deliver(f, many(20, "c"));
    f.clock.advance(3600_001);
    deliver(f, many(20, "d"));
    deliver(f, many(20, "e"));
    deliver(f, many(20, "f"));
    expect(tasks(f).filter((t) => t.title.startsWith("Alert flood"))).toHaveLength(2);
  });
});
