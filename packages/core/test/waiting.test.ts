// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Issue #14: the "waiting on me" list. What is on it (each kind, from the
 * board's own rows and the adapter's reports), who sees what, the version and
 * the changes the Board hands the Durable Object, and the read-only tokens.
 */

import { describe, expect, it } from "vitest";
import { Board } from "../src/act.ts";
import { computeWaiting, diffWaiting, updateFor, type WaitingItem } from "../src/actions/waiting.ts";
import type { ActResult, CallContext } from "../src/types.ts";
import { ADMIN, makeBoard, sha256, type Fixture } from "./helpers.ts";

function ok<T>(r: ActResult<T>): Extract<ActResult<T>, { ok: true }> {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return r;
}

interface World extends Fixture {
  ws: CallContext;
  list(as?: string): { version: number; count: number; items: WaitingItem[] };
}

/** A board with a topic, an agent `alice` attached through the adapter socket, and a second person `pat`. */
function world(): World {
  const f = makeBoard();
  f.addUser("alice");
  f.addUser("pat", "human");
  const session = ok(f.board.act<{ session: string }>(f.ctx("alice"), "join", { machine: "workstation-1" })).value.session;
  ok(f.board.act(f.ctx("alice"), "topic_create", { name: "proj" }));
  ok(f.board.socketAct({ handle: "alice", via: "ws" }, "socket_open", {}));
  const ws: CallContext = { handle: "alice", via: "ws", session };
  ok(f.board.socketAct(ws, "socket_hello", { harness: "claude-code", state: "busy", machine: "workstation-1" }));
  return {
    ...f,
    ws,
    list: (as = ADMIN) => ok(f.board.act<{ version: number; count: number; items: WaitingItem[] }>(f.ctx(as), "waiting", {})).value,
  };
}

const kinds = (items: readonly WaitingItem[]) => items.map((i) => `${i.kind}:${i.reason}`);

describe("the waiting list (issue #14)", () => {
  it("is empty on a quiet board", () => {
    const w = world();
    expect(w.list()).toMatchObject({ count: 0, items: [] });
  });

  it("lists a permission prompt or a question the adapter reports, with only the board's words, until it is answered", () => {
    const w = world();
    ok(w.board.socketAct(w.ws, "session_waiting", { waiting: "permission" }));
    const [item] = w.list().items;
    expect(item).toMatchObject({
      kind: "permission",
      who: "alice",
      for: null,
      reason: "Waiting on a permission prompt on workstation-1",
      link: null,
    });
    // The id is public: never the session id.
    expect(item!.id).not.toContain(w.ws.session!);
    const since = item!.waiting_since_at;
    // Reported again, the same item keeps its time; a question replaces it.
    w.clock.advance(1000);
    ok(w.board.socketAct(w.ws, "session_waiting", { waiting: "permission" }));
    expect(w.list().items[0]!.waiting_since_at).toBe(since);
    ok(w.board.socketAct(w.ws, "session_waiting", { waiting: "question" }));
    expect(kinds(w.list().items)).toEqual(["question:Asked you a question on workstation-1"]);
    // A turn that ends (or starts) answers it.
    ok(w.board.socketAct(w.ws, "session_state", { state: "idle" }));
    expect(w.list().items).toEqual([]);
    ok(w.board.socketAct(w.ws, "session_waiting", { waiting: "permission" }));
    ok(w.board.socketAct(w.ws, "session_waiting", { waiting: "none" }));
    expect(w.list().items).toEqual([]);
  });

  it("refuses a waiting report that is not a known kind, and takes one from a hello", () => {
    const w = world();
    expect(w.board.socketAct(w.ws, "session_waiting", { waiting: "rm -rf" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    ok(w.board.socketAct(w.ws, "socket_hello", { harness: "claude-code", state: "busy", waiting: "question" }));
    expect(kinds(w.list().items)).toEqual(["question:Asked you a question on workstation-1"]);
    // A hello that does not say (an older adapter) waits on nothing.
    ok(w.board.socketAct(w.ws, "socket_hello", { harness: "claude-code", state: "busy" }));
    expect(w.list().items).toEqual([]);
  });

  it("drops a session's report while its socket is closed, and brings it back when the hello says so", () => {
    const w = world();
    ok(w.board.socketAct(w.ws, "session_waiting", { waiting: "permission" }));
    ok(w.board.socketAct({ handle: "alice", via: "ws" }, "socket_close", { session: w.ws.session, code: 1006, still_open: false }));
    expect(w.list().items).toEqual([]);
    ok(w.board.socketAct({ handle: "alice", via: "ws" }, "socket_open", {}));
    ok(w.board.socketAct(w.ws, "socket_hello", { harness: "claude-code", state: "busy", waiting: "permission" }));
    expect(w.list().count).toBe(1);
  });

  it("lists tasks: a holder's 'needs input:' note, a review only a person may close, a person's own and one blocked on it", () => {
    const w = world();
    const task = (title: string) => ok(w.board.act<{ task: { id: number } }>(w.ctx("alice"), "task_create", { topic: "proj", title })).value.task.id;
    const asked = task("Pick a database");
    ok(w.board.act(w.ctx("alice"), "task_claim", { task: asked }));
    ok(w.board.act(w.ctx("alice"), "task_comment", { task: asked, body: "Needs input: Postgres or SQLite?" }));
    const reviewed = task("Ship it");
    ok(w.board.act(w.ctx("alice"), "task_claim", { task: reviewed }));
    ok(w.board.act(w.ctx("alice"), "task_update", { task: reviewed, state: "in_progress" }));
    ok(w.board.act(w.ctx("alice"), "task_update", { task: reviewed, state: "in_review", comment: "done" }));
    ok(w.board.act(w.ctx(ADMIN), "subscribe", { topic: "proj", level: "digest" }));
    const mine = task("Rotate the key");
    ok(w.board.act(w.ctx("alice"), "task_assign", { task: mine, assignee: ADMIN }));
    const waits = task("Deploy");
    ok(w.board.act(w.ctx("alice"), "task_claim", { task: waits }));
    ok(w.board.act(w.ctx("alice"), "task_block", { task: waits, blocked_by: [mine] }));

    // Review is listed only where no agent may close it.
    expect(w.list().items.some((i) => i.kind === "review")).toBe(false);
    ok(w.board.act(w.ctx(ADMIN), "review_settings", { topic: "proj", closers: ["human"] }));

    const items = w.list().items;
    expect(kinds(items)).toEqual([
      `question:Needs input on #${asked} Pick a database`,
      `review:Review #${reviewed} Ship it`,
      `blocked:Your task #${mine} Rotate the key`,
      `blocked:#${waits} Deploy waits on your task #${mine}`,
    ]);
    expect(items.find((i) => i.kind === "review")).toMatchObject({ link: `/#task/${reviewed}`, topic: "proj", task: reviewed, for: null });
    expect(items.filter((i) => i.kind === "blocked").map((i) => i.for)).toEqual([ADMIN, ADMIN]);

    // A later note that does not ask clears the question; finishing the person's task clears both of its items.
    ok(w.board.act(w.ctx("alice"), "task_comment", { task: asked, body: "Going with SQLite." }));
    ok(w.board.act(w.ctx(ADMIN), "task_update", { task: mine, state: "cancelled" }));
    expect(kinds(w.list().items)).toEqual([`review:Review #${reviewed} Ship it`]);
  });

  it("lists a person's pending approvals first, to that person only, until they lapse", () => {
    const w = world();
    w.sql.exec(
      `INSERT INTO approvals (id, id_hash, handle, action, ref, target, scope, nonce, match_code, requested_via, created_at, expires_at, requested_by)
       VALUES ('ap_1', 'h1', ?, 'admin_topic_moderator', 'proj', 'proj', '{}', 'n', '123456', 'mcp', ?, ?, 'alice')`,
      ADMIN,
      w.clock.now(),
      w.clock.now() + 60_000,
    );
    ok(w.board.socketAct(w.ws, "session_waiting", { waiting: "permission" }));
    const items = w.list().items;
    expect(kinds(items)).toEqual(["approval:Approve admin topic moderator, asked by alice", "permission:Waiting on a permission prompt on workstation-1"]);
    expect(items[0]).toMatchObject({ id: "approval:ap_1", for: ADMIN, who: "alice", link: "/admin/", expires_at: w.clock.now() + 60_000 });
    // Another person does not see it; an agent sees everything.
    expect(kinds(w.list("pat").items)).toEqual(["permission:Waiting on a permission prompt on workstation-1"]);
    expect(w.list("alice").count).toBe(2);
    w.clock.advance(60_000);
    expect(w.list().items.map((i) => i.kind)).toEqual(["permission"]);
  });

  it("keeps the version while nothing changes, moves it forward on a change, and hands the change to the publisher", () => {
    const w = world();
    const first = w.list();
    expect(first.version).toBeGreaterThan(0);
    expect(w.list().version).toBe(first.version);
    // The first list this Board made: subscribers cannot chain onto it, so a resync.
    expect(w.board.waitingPublish()).toMatchObject({ resync: true, updates: [] });
    expect(w.board.waitingPublish()).toEqual({ resync: false, updates: [] });

    ok(w.board.socketAct(w.ws, "session_waiting", { waiting: "permission" }));
    const pub = w.board.waitingPublish();
    expect(pub.resync).toBe(false);
    expect(pub.updates).toHaveLength(1);
    const u = pub.updates[0]!.update;
    expect(u.base).toBe(first.version);
    expect(u.version).toBeGreaterThan(first.version);
    expect(u.added.map((i) => i.kind)).toEqual(["permission"]);
    expect(w.list().version).toBe(u.version);

    // A read that notices a change records it too, so sockets are not left behind.
    ok(w.board.socketAct(w.ws, "session_waiting", { waiting: "question" }));
    const seen = w.board.waitingView({ handle: ADMIN, kind: "human" });
    const next = w.board.waitingPublish().updates;
    expect(next.map((x) => x.update.version)).toEqual([seen.version]);
    expect(next[0]!.update).toMatchObject({ base: u.version, added: [expect.objectContaining({ kind: "question" })] });
    expect(next[0]!.update.removed).toEqual([u.added[0]!.id]);

    // Too many changes between takes collapse into one resync.
    for (let i = 0; i < 40; i += 1) {
      ok(w.board.socketAct({ ...w.ws }, "session_waiting", { waiting: i % 2 ? "question" : "permission" }));
      w.board.waitingView({ handle: ADMIN, kind: "human" });
      w.clock.advance(60_000);
    }
    expect(w.board.waitingPublish()).toMatchObject({ resync: true, updates: [] });
  });

  it("keeps its version across a restart when the list is the same, with a store (hibernation)", () => {
    const w = world();
    let stored: { digest: string; version: number } | undefined;
    const store = { load: () => stored, save: (v: { digest: string; version: number }) => (stored = v) };
    const restart = () => new Board({ sql: w.sql, now: w.clock.now, sha256, waitingStore: store });
    ok(w.board.socketAct(w.ws, "session_waiting", { waiting: "permission" }));
    const one = restart();
    const first = one.waitingView({ handle: ADMIN, kind: "human" });
    expect(stored?.version).toBe(first.version);
    w.clock.advance(5000);
    const two = restart();
    // Same list: the same version, and nothing for the sockets.
    expect(two.waitingView({ handle: ADMIN, kind: "human" }).version).toBe(first.version);
    expect(two.waitingPublish()).toEqual({ resync: false, updates: [] });
    // A change while asleep: a later version and a snapshot.
    ok(w.board.socketAct(w.ws, "session_waiting", { waiting: "none" }));
    const three = restart();
    expect(three.waitingView({ handle: ADMIN, kind: "human" }).version).toBeGreaterThan(first.version);
    expect(three.waitingPublish().resync).toBe(true);
  });

  it("names the soonest expiry on the list, so the alarm can drop it", () => {
    const w = world();
    expect(w.board.waitingNextExpiry()).toBeNull();
    w.sql.exec(
      `INSERT INTO approvals (id, id_hash, handle, action, ref, target, scope, nonce, match_code, requested_via, created_at, expires_at, requested_by)
       VALUES ('ap_1', 'h1', ?, 'admin_topic_moderator', 'proj', 'proj', '{}', 'n', '123456', 'mcp', ?, ?, 'alice')`,
      ADMIN,
      w.clock.now(),
      w.clock.now() + 60_000,
    );
    w.board.waitingView({ handle: ADMIN, kind: "human" });
    expect(w.board.waitingNextExpiry()).toBe(w.clock.now() + 60_000);
  });

  it("filters an update per viewer and keeps its versions", () => {
    const item = (id: string, forWhom: string | null): WaitingItem => ({
      id, kind: "blocked", who: null, for: forWhom, reason: id, waiting_since_at: 1, link: null, topic: null, task: null, expires_at: null,
    });
    const before = [item("a", "x"), item("b", null)];
    const after = [item("b", null), item("c", "y"), { ...item("d", null) }];
    const diff = diffWaiting(before, after);
    expect(diff).toEqual({ added: [after[1], after[2]], changed: [], removed: ["a"] });
    const u = { base: 1, version: 2, ...diff };
    expect(updateFor(u, before, { handle: "y", kind: "human" })).toEqual({ base: 1, version: 2, added: [after[1], after[2]], changed: [], removed: [] });
    expect(updateFor(u, before, { handle: "x", kind: "human" })).toEqual({ base: 1, version: 2, added: [after[2]], changed: [], removed: ["a"] });
  });

  it("computes nothing for a board with nothing waiting (a read on its own)", () => {
    const w = world();
    expect(computeWaiting(w.sql, w.clock.now(), sha256)).toEqual([]);
  });
});

describe("waiting-list tokens (issue #14)", () => {
  it("are made and revoked by a person, shown once, stored as a hash, and capped", () => {
    const f = makeBoard({ config: { waitingTokensPerUser: 2 } });
    f.addUser("alice");
    const made = ok(f.board.act<{ id: string; token: string; label: string }>(f.ctx(ADMIN), "waiting_token_create", { label: "menu bar" })).value;
    expect(made.token).toMatch(/^bbsw_/);
    expect(f.sql.one("SELECT token_hash FROM waiting_tokens WHERE id = ?", made.id)).toEqual({ token_hash: sha256(made.token) });
    expect(JSON.stringify(f.auditRows())).not.toContain(made.token);
    expect(ok(f.board.act(f.ctx(ADMIN), "waiting_tokens", {})).value).toEqual({
      tokens: [{ id: made.id, label: "menu bar", created_at: expect.any(Number) }],
    });
    ok(f.board.act(f.ctx(ADMIN), "waiting_token_create", {}));
    expect(f.board.act(f.ctx(ADMIN), "waiting_token_create", {})).toMatchObject({ ok: false, error: { code: "rate_limited" } });
    // Not for agents, and not over MCP.
    expect(f.board.act(f.ctx("alice"), "waiting_token_create", {})).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(f.board.act(f.ctx(ADMIN, "mcp"), "waiting_tokens", {})).toMatchObject({ ok: false });
    ok(f.board.act(f.ctx(ADMIN), "waiting_token_revoke", { id: made.id }));
    expect(f.board.act(f.ctx(ADMIN), "waiting_token_revoke", { id: made.id })).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("sign in only where the waiting list asks for them, as the person, marked read-only", () => {
    const f = makeBoard();
    const { token, id } = ok(f.board.act<{ id: string; token: string }>(f.ctx(ADMIN), "waiting_token_create", {})).value;
    expect(f.board.authenticate(token, { via: "api" })).toMatchObject({ ok: false, reason: "unknown_token" });
    expect(f.board.authenticate(token, { via: "api", waitingToken: true })).toEqual({ ok: true, handle: ADMIN, kind: "human", waitingOnly: true });
    expect(f.board.waitingCredential({ type: "waiting", handle: ADMIN, hash: sha256(token) })).toBe(true);
    ok(f.board.act(f.ctx(ADMIN), "waiting_token_revoke", { id }));
    expect(f.board.authenticate(token, { via: "api", waitingToken: true })).toMatchObject({ ok: false });
    expect(f.board.waitingCredential({ type: "waiting", handle: ADMIN, hash: sha256(token) })).toBe(false);
  });

  it("stop working when their person is retired or rotates their credential", () => {
    const f = makeBoard();
    const { token } = ok(f.board.act<{ id: string; token: string }>(f.ctx(ADMIN), "waiting_token_create", {})).value;
    const cred = { type: "waiting" as const, handle: ADMIN, hash: sha256(token) };
    expect(f.board.waitingCredential(cred)).toBe(true);
    f.sql.exec("UPDATE users SET retired_at = ? WHERE handle = ?", f.clock.now(), ADMIN);
    expect(f.board.waitingCredential(cred)).toBe(false);
    f.sql.exec("UPDATE users SET retired_at = NULL WHERE handle = ?", ADMIN);
    expect(f.board.waitingCredential(cred)).toBe(true);
    // A rotated credential (the bootstrap with a new hash) takes the waiting tokens with it.
    ok(f.board.bootstrapHuman(ADMIN, sha256("a new credential")));
    expect(f.sql.all("SELECT id FROM waiting_tokens WHERE handle = ?", ADMIN)).toEqual([]);
    expect(f.board.waitingCredential(cred)).toBe(false);
  });

  it("checks the other credentials a waiting-list socket can hold", () => {
    const f = makeBoard();
    const token = f.addUser("alice");
    expect(f.board.waitingCredential({ type: "token", handle: "alice", hash: sha256(token) })).toBe(true);
    expect(f.board.waitingCredential({ type: "token", handle: "alice", hash: sha256("other") })).toBe(false);
    expect(f.board.waitingCredential({ type: "web", handle: ADMIN, id: "ws_none" })).toBe(false);
    f.sql.exec(
      `INSERT INTO web_sessions (id, handle, token_hash, label, created_at, renewed_at, expires_at)
       VALUES ('ws_1', ?, 'h', 'browser', 0, 0, ?)`,
      ADMIN,
      f.clock.now() + 1000,
    );
    expect(f.board.waitingCredential({ type: "web", handle: ADMIN, id: "ws_1" })).toBe(true);
    f.clock.advance(1000);
    expect(f.board.waitingCredential({ type: "web", handle: ADMIN, id: "ws_1" })).toBe(false);
  });
});
