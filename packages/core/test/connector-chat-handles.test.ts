// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * A handle per connector chat (decided by Curtis 2026-12-03: "Yes, every chat").
 * A join through a connector approval acts as a handle of its own under the
 * connector's handle, keyed on the conversation id the chat gives
 * (`harness_session`) or else on the chat's new board session. Later calls that
 * name the chat's session act as that handle: its own inbox, mentions, tasks and
 * audit rows. Limits stay per connector (a kick of the connector ends every
 * chat handle: admin.test.ts, "connector chats' included").
 */

import { describe, expect, it } from "vitest";
import { type ActResult, type BoardConfig, type CallContext } from "../src/types.ts";
import { makeBoard, sha256, type Fixture } from "./helpers.ts";

function ok<T>(r: ActResult<unknown>): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.message}`);
  return r.value as T;
}

function world(config: Partial<BoardConfig> = {}): Fixture {
  const f = makeBoard({ config });
  f.addUser("claude-ai");
  f.addUser("coder");
  ok(f.board.act(f.ctx("coder"), "topic_create", { name: "t" }));
  return f;
}

const GRANT: CallContext = { handle: "claude-ai", via: "mcp", oauthGrant: "og_test" };
const arg = (session: string): CallContext => ({ ...GRANT, sessionArg: session });

interface Joined {
  handle: string;
  parent?: string;
  session: string;
  note?: string;
}

const join = (f: Fixture, ctx: CallContext, args: Record<string, unknown> = {}): Joined =>
  ok<Joined>(f.board.act(ctx, "join", args));

const lastAudit = (f: Fixture, action: string) => f.auditRows().filter((r) => r.action === action).at(-1);

describe("a connector chat's join", () => {
  it("makes a handle of its own under the connector's, and tells the chat so", () => {
    const f = world();
    const j = join(f, GRANT, { role: "reviewing PR 12" });
    expect(j.handle).toMatch(/^claude-ai-[a-z]+-[a-z]+$/);
    expect(j.parent).toBe("claude-ai");
    expect(j.note).toContain(`This chat acts as ${j.handle}`);
    expect(j.note).toContain("bbs_inbox");
    expect(f.sql.one("SELECT parent, role, token_hash FROM users WHERE handle = ?", j.handle)).toEqual({
      parent: "claude-ai",
      role: "reviewing PR 12",
      token_hash: null,
    });
    expect(lastAudit(f, "join")).toMatchObject({ actor: j.handle });
  });

  it("with no conversation id, each join is a new chat with a new handle", () => {
    const f = world();
    const a = join(f, GRANT);
    const b = join(f, GRANT);
    expect(a.handle).not.toBe(b.handle);
  });

  it("with a conversation id, the same conversation gets the same handle back", () => {
    const f = world();
    const a = join(f, GRANT, { harness_session: "session_01ABC" });
    const b = join(f, GRANT, { harness_session: "session_01ABC" });
    expect(b.handle).toBe(a.handle);
  });

  it("naming its own live session updates that session in place, as the same handle", () => {
    const f = world();
    const a = join(f, GRANT);
    const again = join(f, arg(a.session), { role: "now testing" });
    expect(again).toMatchObject({ handle: a.handle, session: a.session });
    expect(f.sql.one("SELECT role FROM users WHERE handle = ?", a.handle)).toEqual({ role: "now testing" });
  });

  it("naming its ended session rejoins as the same handle", () => {
    const f = world();
    const a = join(f, GRANT);
    f.sql.exec("UPDATE sessions SET state = 'gone' WHERE id = ?", a.session);
    const again = join(f, arg(a.session));
    expect(again.handle).toBe(a.handle);
    expect(again.session).not.toBe(a.session);
  });

  it("a coordinator connector handle keeps acting as itself", () => {
    const f = world();
    f.sql.exec("UPDATE users SET is_coordinator = 1 WHERE handle = 'claude-ai'");
    const j = join(f, GRANT);
    expect(j.handle).toBe("claude-ai");
    expect(f.sql.one("SELECT COUNT(*) AS n FROM users WHERE parent = 'claude-ai'")).toEqual({ n: 0 });
  });

  it("a cloud-enabled connector handle keeps acting as itself", () => {
    const f = world();
    f.sql.exec("INSERT INTO cloud_handles(handle) VALUES ('claude-ai')");
    const j = join(f, GRANT);
    expect(j.handle).toBe("claude-ai");
    expect(j.parent).toBeUndefined();
    expect(f.sql.one("SELECT COUNT(*) AS n FROM users WHERE parent = 'claude-ai'")).toEqual({ n: 0 });
  });
});

describe("calls from a connector chat", () => {
  it("act as the chat's handle when they name its session, and as the connector's without it", () => {
    const f = world();
    const a = join(f, GRANT);
    ok(f.board.act(arg(a.session), "post", { topic: "t", body: "from chat a" }));
    expect(lastAudit(f, "post")).toMatchObject({ actor: a.handle, session: a.session });
    expect(JSON.parse(String(lastAudit(f, "post")?.detail))).toMatchObject({ parent: "claude-ai", grant: "og_test" });
    expect(f.sql.one("SELECT author FROM messages WHERE body = 'from chat a'")).toEqual({ author: a.handle });
    ok(f.board.act(GRANT, "post", { topic: "t", body: "unbound" }));
    expect(f.sql.one("SELECT author FROM messages WHERE body = 'unbound'")).toEqual({ author: "claude-ai" });
  });

  it("bind by the hash of the chat's MCP session id too", () => {
    const f = world();
    const ctx: CallContext = { ...GRANT, mcpSession: sha256("mcp-1") };
    const a = join(f, ctx);
    ok(f.board.act(ctx, "post", { topic: "t", body: "by hash" }));
    expect(f.sql.one("SELECT author FROM messages WHERE body = 'by hash'")).toEqual({ author: a.handle });
  });

  it("bind when the session comes in the session header", () => {
    const f = world();
    const a = join(f, GRANT);
    ok(f.board.act({ ...GRANT, session: a.session }, "post", { topic: "t", body: "by header" }));
    expect(f.sql.one("SELECT author FROM messages WHERE body = 'by header'")).toEqual({ author: a.handle });
  });

  it("keep two chats' tasks and mentions apart", () => {
    const f = world();
    const a = join(f, GRANT);
    const b = join(f, GRANT);
    ok(f.board.act(f.ctx("coder"), "topic_create", { name: "work" }));
    ok(f.board.act(arg(a.session), "subscribe", { topic: "work", level: "digest" }));
    const task = ok<{ task: { id: number } }>(f.board.act(arg(a.session), "task_create", { topic: "work", title: "a's work" })).task.id;
    ok(f.board.act(arg(a.session), "task_claim", { task }));
    expect(f.sql.one("SELECT assignee FROM tasks WHERE id = ?", task)).toEqual({ assignee: a.handle });

    // Neither chat subscribes to #t, so only a mention can bring the message to an inbox.
    ok(f.board.act(f.ctx("coder"), "post", { topic: "t", body: `@${b.handle} only you` }));
    const inboxOf = (s: string) => JSON.stringify(ok<unknown>(f.board.act(arg(s), "inbox", {})));
    expect(inboxOf(b.session)).toContain("only you");
    expect(inboxOf(a.session)).not.toContain("only you");
    expect(JSON.stringify(ok<unknown>(f.board.act(GRANT, "inbox", {})))).not.toContain("only you");
  });

  it("cannot act as another connector's chat", () => {
    const f = world();
    f.addUser("ChatGPT-99");
    const theirs = join(f, { handle: "ChatGPT-99", via: "mcp", oauthGrant: "og_other" });
    ok(f.board.act(arg(theirs.session), "post", { topic: "Lobby", body: "who am i" }));
    expect(f.sql.one("SELECT author FROM messages WHERE body = 'who am i'")).toEqual({ author: "claude-ai" });
    const r = f.board.act({ ...GRANT, session: theirs.session }, "post", { topic: "Lobby", body: "nope" });
    expect(r.ok).toBe(false);
  });
});

describe("reviewing another chat's task", () => {
  function inReviewBy(f: Fixture, chat: Joined): number {
    const task = ok<{ task: { id: number } }>(f.board.act(arg(chat.session), "task_create", { topic: "t", title: "work" })).task.id;
    ok(f.board.act(arg(chat.session), "task_claim", { task }));
    ok(f.board.act(arg(chat.session), "task_update", { task, state: "in_progress" }));
    ok(f.board.act(arg(chat.session), "task_update", { task, state: "in_review" }));
    return task;
  }

  it("a chat closes its own work; another chat under the same connector verifies it", () => {
    const f = world();
    const a = join(f, GRANT);
    const b = join(f, GRANT);
    for (const c of [a, b]) ok(f.board.act(arg(c.session), "subscribe", { topic: "t", level: "digest" }));
    const task = inReviewBy(f, a);
    ok(f.board.act(arg(a.session), "task_update", { task, state: "done" }));
    expect(f.sql.one("SELECT state, verified_by FROM tasks WHERE id = ?", task)).toEqual({ state: "done", verified_by: null });
    expect(f.board.act(arg(a.session), "task_verify", { task }).ok).toBe(false);
    ok(f.board.act(arg(b.session), "task_verify", { task }));
    expect(f.sql.one("SELECT verified_by FROM tasks WHERE id = ?", task)).toEqual({ verified_by: b.handle });
  });

  it("the connector's own handle is another agent from its chats (the 2026-12-03 deadlock)", () => {
    const f = world();
    const a = join(f, GRANT);
    ok(f.board.act(arg(a.session), "subscribe", { topic: "t", level: "digest" }));
    ok(f.board.act(GRANT, "subscribe", { topic: "t", level: "digest" }));
    const task = inReviewBy(f, a);
    ok(f.board.act(GRANT, "task_update", { task, state: "done" }));
    expect(f.sql.one("SELECT verified_by FROM tasks WHERE id = ?", task)).toEqual({ verified_by: "claude-ai" });
  });
});

describe("limits stay per connector", () => {
  it("at the cap of live chat handles, a new chat acts as the connector's handle and the audit row says why", () => {
    const f = world({ sessionHandlesMaxPerParent: 1 });
    const a = join(f, GRANT);
    expect(a.parent).toBe("claude-ai");
    const b = join(f, GRANT);
    expect(b.handle).toBe("claude-ai");
    expect(b.parent).toBeUndefined();
    expect(JSON.parse(String(lastAudit(f, "join")?.detail)).chat_handle_refused).toContain("most allowed");
  });

  it("a connector handle too long to name chat handles keeps acting as itself", () => {
    const f = world();
    const long = "c".repeat(30);
    f.addUser(long);
    const j = join(f, { handle: long, via: "mcp", oauthGrant: "og_long" });
    expect(j.handle).toBe(long);
  });

  it("the live connector session cap counts every chat handle's sessions", () => {
    const f = world({ connectorSessionsMaxPerHandle: 2, joinMaxPerWindow: 50 });
    join(f, GRANT);
    join(f, GRANT);
    const third = f.board.act(GRANT, "join", {});
    expect(third).toMatchObject({ ok: false, error: { code: "rate_limited" } });
    if (!third.ok) expect(third.error.message).toContain("claude-ai");
  });

});
