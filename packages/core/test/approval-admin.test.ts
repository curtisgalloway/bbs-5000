// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The access-changing `admin_*` actions behind a passkey's approval (issue #17,
 * design §12 item 16): account create, reinstate, coordinator grant and remove,
 * session-handle retire and the topic purge, and (2026-12-07) the setup forms of
 * the GitHub relay and the Discord and Zulip mirrors. Each validates as it always did,
 * then asks, and changes nothing until a passkey signs its exact scope; each
 * approval is for one action (one tap per action).
 *
 * Two shapes. The coordinator flags, the retirement and the purge's mark are
 * made by the approved finish, like a passkey removal. `admin_user_add` and
 * `admin_reinstate` answer a token, and the relay's and the mirrors' setup forms
 * carry a webhook URL, API keys or make a setup link: their approval only
 * authorizes, and the admin's repeated call with the secret approval id makes
 * the change and answers, so no token or credential is stored anywhere.
 *
 * Passkeys are registered on a board with approval off, then a second board
 * over the same database starts with approval required, as in approval.test.ts.
 */

import { describe, expect, it } from "vitest";
import { Board } from "../src/act.ts";
import { callToolWithCold, exportColdTopics, MemoryColdStore } from "../src/cold.ts";
import { callTool } from "../src/tools.ts";
import type { ActResult, CallContext } from "../src/types.ts";
import { SoftwareAuthenticator } from "./authenticator.ts";
import { ADMIN, makeBoard, sha256, type Fixture } from "./helpers.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const RP = "board.example";
const ORIGIN = "https://board.example";
const SOURCE = "ip:1.1.1.1";

interface Required {
  approval: string;
  match_code: string;
  status: "approval_required";
  expires_at: number;
}

interface World {
  f: Fixture;
  /** The board with approval required (a second Board over the first one's database). */
  b: Board;
  auth: SoftwareAuthenticator;
}

const cli = (as = ADMIN): CallContext => ({ handle: as, via: "cli" });

/** A device-bound passkey for the admin, registered on the board with approval off. */
async function register(f: Fixture): Promise<SoftwareAuthenticator> {
  const p = f.board.webPairStart({ source: SOURCE, label: "Chrome on macOS" });
  if (!p.ok) throw new Error("pair start refused");
  if (!f.board.act(f.ctx(ADMIN, "cli"), "web_pairing_approve", { code: p.value.code }).ok) throw new Error("approve refused");
  const c = f.board.webPairClaim({ pollSecret: p.value.poll_secret, source: SOURCE });
  if (!c.ok) throw new Error("claim refused");
  const ctx: CallContext = { handle: ADMIN, via: "web", webSession: (c.value as { id: string }).id };
  const started = f.board.passkeyRegisterStart(ctx, { rpId: RP, origin: ORIGIN, source: SOURCE });
  if (!started.ok) throw new Error(`register start refused: ${started.error.message}`);
  const auth = await SoftwareAuthenticator.create("ES256", { backupEligible: false });
  const credential = auth.register({ challenge: (started.value as { challenge: string }).challenge, rpId: RP, origin: ORIGIN });
  const done = await f.board.passkeyRegisterFinish(ctx, { rpId: RP, origin: ORIGIN, credential, label: "Security key" });
  if (!done.ok) throw new Error(`register refused: ${done.error.message}`);
  return auth;
}

const restart = (f: Fixture): Board => new Board({ sql: f.sql, now: f.clock.now, sha256, approval: { required: true } });

/** Agents alice and bob, kicked agent carl, a session handle of alice; then the passkey and the board with approval on. */
async function world(): Promise<World> {
  const f = makeBoard();
  for (const h of ["alice", "bob", "carl"]) f.addUser(h);
  f.addUser("pat", "human");
  const joined = f.board.act<{ handle: string }>(f.ctx("alice", "api"), "join", { harness_session: "hs-one" });
  if (!joined.ok) throw new Error(`join refused: ${joined.error.message}`);
  const auth = await register(f);
  // carl is kicked after the passkey exists, with approval still off.
  f.sql.exec("UPDATE users SET status = 'kicked', token_hash = NULL WHERE handle = 'carl'");
  return { f, b: restart(f), auth };
}

function required(r: ActResult): Required {
  if (!r.ok) throw new Error(`refused: ${r.error.message}`);
  const v = r.value as Required;
  if (v.status !== "approval_required") throw new Error(`not an approval request: ${JSON.stringify(v)}`);
  return v;
}

function startOf(b: Board, secret: string) {
  const r = b.approvalStart({ approval: secret, rpId: RP, origin: ORIGIN, source: SOURCE });
  if (!r.ok) throw new Error(`start refused: ${r.error.message}`);
  return r.value as { action: string; scope: Record<string, unknown>; publicKey: { challenge: string } };
}

/** The person's signature for the request, and the finish; a request no longer open is answered as the board answers it. */
async function sign(b: Board, auth: SoftwareAuthenticator, secret: string) {
  const started = b.approvalStart({ approval: secret, rpId: RP, origin: ORIGIN, source: SOURCE });
  if (!started.ok) return started;
  const challenge = (started.value as { publicKey: { challenge: string } }).publicKey.challenge;
  const credential = await auth.assert({ challenge, rpId: RP, origin: ORIGIN });
  return b.approvalFinish({ approval: secret, rpId: RP, origin: ORIGIN, credential, source: SOURCE });
}

const rowsOf = (f: Fixture, action: string) => f.auditRows().filter((r) => r.action === action);
const count = (f: Fixture, q: string, ...p: (string | number)[]) => Number(f.sql.one<{ n: number }>(q, ...p)?.n ?? 0);
const userRow = (f: Fixture, h: string) => f.sql.one<Record<string, unknown>>("SELECT * FROM users WHERE handle = ?", h);
const why = (r: ActResult) => (r.ok ? "ok" : r.error.message);

/** What the board stores for the one request, as text, so the key order is pinned too. */
const storedScope = (f: Fixture) => String(f.sql.one<{ scope: string }>("SELECT scope FROM approvals ORDER BY created_at DESC, rowid DESC")?.scope);

describe("a board without approval required: the six actions are unchanged", () => {
  it("each makes its change at once and writes no approval", () => {
    const f = makeBoard();
    f.addUser("alice");
    f.addUser("carl");
    f.sql.exec("UPDATE users SET status = 'kicked', token_hash = NULL WHERE handle = 'carl'");
    const joined = f.board.act<{ handle: string }>(f.ctx("alice", "api"), "join", { harness_session: "hs-one" });
    if (!joined.ok) throw new Error("join refused");
    const handle = joined.value.handle;
    const admin = f.ctx(ADMIN, "cli");
    expect(f.board.act(admin, "admin_user_add", { handle: "newbie" })).toMatchObject({ ok: true, value: { handle: "newbie", token: expect.stringMatching(/^bbs_/) } });
    expect(f.board.act(admin, "admin_reinstate", { handle: "carl" })).toMatchObject({ ok: true, value: { handle: "carl", token: expect.stringMatching(/^bbs_/) } });
    expect(f.board.act(admin, "admin_coordinator_grant", { handle: "alice" })).toMatchObject({ ok: true, value: { changed: true } });
    expect(f.board.act(admin, "admin_coordinator_remove", { handle: "alice" })).toMatchObject({ ok: true, value: { changed: true } });
    expect(f.board.act(admin, "admin_session_handle_retire", { handle })).toMatchObject({ ok: true, value: { handle } });
    expect(count(f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
    expect(rowsOf(f, "approval_request")).toEqual([]);
  });

  it("the new approval argument is ignored when approval is not required", () => {
    const f = makeBoard();
    const r = f.board.act(f.ctx(ADMIN, "cli"), "admin_user_add", { handle: "newbie", approval: "whatever" });
    expect(r).toMatchObject({ ok: true, value: { handle: "newbie" } });
  });
});

describe("the finish shape: coordinator flags and session-handle retirement", () => {
  it("grant asks, changes nothing, and the signature sets the flag once", async () => {
    const w = await world();
    const asked = required(w.b.act(cli(), "admin_coordinator_grant", { handle: "alice" }));
    expect(userRow(w.f, "alice")).toMatchObject({ is_coordinator: 0 });
    expect(storedScope(w.f)).toBe(JSON.stringify({ action: "admin_coordinator_grant", handle: ADMIN, user: "alice" }));
    expect(startOf(w.b, asked.approval)).toMatchObject({ action: "admin_coordinator_grant", scope: { user: "alice" } });
    expect(rowsOf(w.f, "approval_request")).toHaveLength(1);
    expect(rowsOf(w.f, "admin_coordinator_grant").filter((r) => String(r.detail).includes("approval"))).toHaveLength(0);
    const done = await sign(w.b, w.auth, asked.approval);
    expect(done).toMatchObject({ ok: true, value: { status: "approved", action: "admin_coordinator_grant", result: { handle: "alice", coordinator: true, changed: true } } });
    expect(userRow(w.f, "alice")).toMatchObject({ is_coordinator: 1 });
    const row = rowsOf(w.f, "admin_coordinator_grant").at(-1);
    expect(row).toMatchObject({ actor: ADMIN, via: "web", result: "ok" });
    expect(JSON.parse(String(row?.detail))).toMatchObject({ after: { coordinator: true }, approval: expect.stringMatching(/^ap_/), passkey: expect.any(String) });
    // The second finish is refused and the flag was set once (one `#admin-log` line, one change row).
    expect((await sign(w.b, w.auth, asked.approval)).ok).toBe(false);
    expect(rowsOf(w.f, "admin_coordinator_grant").filter((r) => String(r.detail).includes('"approval"'))).toHaveLength(1);
    expect(count(w.f, "SELECT COUNT(*) AS n FROM messages WHERE topic = 'admin-log' AND body LIKE 'coordinator: alice granted%'")).toBe(1);
  });

  it("remove asks and the signature clears the flag", async () => {
    const w = await world();
    w.f.board.act(w.f.ctx(ADMIN, "cli"), "admin_coordinator_grant", { handle: "bob" });
    const asked = required(w.b.act(cli(), "admin_coordinator_remove", { handle: "bob" }));
    expect(userRow(w.f, "bob")).toMatchObject({ is_coordinator: 1 });
    expect(storedScope(w.f)).toBe(JSON.stringify({ action: "admin_coordinator_remove", handle: ADMIN, user: "bob" }));
    expect((await sign(w.b, w.auth, asked.approval)).ok).toBe(true);
    expect(userRow(w.f, "bob")).toMatchObject({ is_coordinator: 0 });
  });

  it("session-handle retire asks, retires nothing, and the signature retires it once", async () => {
    const w = await world();
    const handle = String(w.f.sql.one<{ handle: string }>("SELECT handle FROM users WHERE parent = 'alice'")?.handle);
    const asked = required(w.b.act(cli(), "admin_session_handle_retire", { handle }));
    expect(userRow(w.f, handle)).toMatchObject({ retired_at: null });
    expect(storedScope(w.f)).toBe(JSON.stringify({ action: "admin_session_handle_retire", handle: ADMIN, user: handle }));
    expect(await sign(w.b, w.auth, asked.approval)).toMatchObject({ ok: true, value: { action: "admin_session_handle_retire", result: { handle, parent: "alice" } } });
    expect(userRow(w.f, handle)?.retired_at).not.toBeNull();
    expect((await sign(w.b, w.auth, asked.approval)).ok).toBe(false);
    expect(rowsOf(w.f, "admin_session_handle_retire").filter((r) => String(r.detail).includes('"approval"'))).toHaveLength(1);
  });

  it("a change that can no longer run spends nothing: a user kicked before the signature cannot be made a coordinator", async () => {
    const w = await world();
    const asked = required(w.b.act(cli(), "admin_coordinator_grant", { handle: "bob" }));
    w.f.sql.exec("UPDATE users SET status = 'kicked', token_hash = NULL WHERE handle = 'bob'");
    expect((await sign(w.b, w.auth, asked.approval)).ok).toBe(false);
    expect(w.f.sql.one("SELECT state FROM approvals")).toEqual({ state: "pending" });
    expect(userRow(w.f, "bob")).toMatchObject({ is_coordinator: 0 });
  });

  it("two requests for one target make one pending request: the newer replaces the older", async () => {
    const w = await world();
    const first = required(w.b.act(cli(), "admin_coordinator_grant", { handle: "alice" }));
    const second = required(w.b.act(cli(), "admin_coordinator_grant", { handle: "alice" }));
    expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals WHERE state = 'pending'")).toBe(1);
    expect((await sign(w.b, w.auth, first.approval)).ok).toBe(false);
    expect((await sign(w.b, w.auth, second.approval)).ok).toBe(true);
  });
});

describe("the redeem shape: account create and reinstate answer a token", () => {
  const SCOPES = {
    admin_user_add: { action: "admin_user_add", handle: ADMIN, user: "newbie", kind: "agent", harness: null, role: "" },
    admin_reinstate: { action: "admin_reinstate", handle: ADMIN, user: "carl", coordinator: false },
  };
  const ARGS = { admin_user_add: { handle: "newbie" }, admin_reinstate: { handle: "carl" } } as const;
  const made = (f: Fixture, tool: keyof typeof ARGS): boolean =>
    tool === "admin_user_add" ? userRow(f, "newbie") !== undefined : userRow(f, "carl")?.status === "active";

  for (const tool of ["admin_user_add", "admin_reinstate"] as const) {
    describe(tool, () => {
      it("asks first and changes nothing; the signature changes nothing either and stores no token", async () => {
        const w = await world();
        const asked = required(w.b.act(cli(), tool, ARGS[tool]));
        expect(storedScope(w.f)).toBe(JSON.stringify(SCOPES[tool]));
        expect(made(w.f, tool)).toBe(false);
        const done = await sign(w.b, w.auth, asked.approval);
        expect(done).toMatchObject({ ok: true, value: { status: "approved", action: tool } });
        expect(JSON.stringify(done)).not.toContain("bbs_");
        expect(made(w.f, tool)).toBe(false);
        expect(w.f.sql.one("SELECT state, redeemed_at FROM approvals")).toEqual({ state: "approved", redeemed_at: null });
      });

      it("the repeated call with the approval id makes the change once and answers the token; a second redeem is refused", async () => {
        const w = await world();
        const asked = required(w.b.act(cli(), tool, ARGS[tool]));
        await sign(w.b, w.auth, asked.approval);
        const r = w.b.act<{ token: string }>(cli(), tool, { ...ARGS[tool], approval: asked.approval });
        expect(r).toMatchObject({ ok: true, value: { token: expect.stringMatching(/^bbs_/) } });
        expect(made(w.f, tool)).toBe(true);
        const row = rowsOf(w.f, tool).at(-1);
        expect(row).toMatchObject({ actor: ADMIN, via: "cli", result: "ok" });
        expect(JSON.parse(String(row?.detail))).toMatchObject({ approval: expect.stringMatching(/^ap_/), passkey: expect.any(String) });
        // Refused: for a new account the handle is taken, for a reinstatement the user is no longer kicked, and the approval is spent either way.
        expect(w.b.act(cli(), tool, { ...ARGS[tool], approval: asked.approval }).ok).toBe(false);
        const withApproval = rowsOf(w.f, tool).filter((r) => r.result === "ok" && String(r.detail).includes('"approval"'));
        expect(withApproval.map((r) => String(r.detail).includes('"phase":"authorized"'))).toEqual([true, false]);
        expect(w.f.sql.one<{ redeemed_at: number }>("SELECT redeemed_at FROM approvals")?.redeemed_at).toBe(w.f.clock.now());
      });

      it("the token is in the redeeming call's answer only: no audit row, no approvals column, no #admin-log line", async () => {
        const w = await world();
        const asked = required(w.b.act(cli(), tool, ARGS[tool]));
        const done = await sign(w.b, w.auth, asked.approval);
        const redeemed = w.b.act<{ token: string }>(cli(), tool, { ...ARGS[tool], approval: asked.approval });
        if (!redeemed.ok) throw new Error(redeemed.error.message);
        const { token } = redeemed.value;
        expect(JSON.stringify(done)).not.toContain(token);
        const everything = JSON.stringify([
          w.f.auditRows(),
          w.f.sql.all("SELECT * FROM approvals"),
          w.f.sql.all("SELECT * FROM messages"),
        ]);
        expect(everything).not.toContain(token);
        // Only its hash is kept, as for any account.
        expect(w.f.sql.one("SELECT 1 AS x FROM users WHERE token_hash = ?", sha256(token))).toEqual({ x: 1 });
      });

      it("a redeem before the signature, for another action, another target, other arguments or another person is refused", async () => {
        const w = await world();
        const asked = required(w.b.act(cli(), tool, ARGS[tool]));
        const bad = (r: ActResult) => expect(r).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^(forbidden|conflict|not_found)$/) } });
        // Not signed yet.
        bad(w.b.act(cli(), tool, { ...ARGS[tool], approval: asked.approval }));
        await sign(w.b, w.auth, asked.approval);
        // Another target (and, for user add, other arguments for the same target).
        bad(w.b.act(cli(), tool, { handle: "someone-else", approval: asked.approval }));
        if (tool === "admin_user_add") bad(w.b.act(cli(), tool, { handle: "newbie", role: "boss", approval: asked.approval }));
        if (tool === "admin_reinstate") bad(w.b.act(cli(), tool, { handle: "carl", coordinator: true, approval: asked.approval }));
        // Another action: a made-up id, and this approval offered to the other token-returning action.
        bad(w.b.act(cli(), tool, { ...ARGS[tool], approval: "not-an-id" }));
        const other = tool === "admin_user_add" ? "admin_reinstate" : "admin_user_add";
        bad(w.b.act(cli(), other, { ...ARGS[other], approval: asked.approval }));
        // Another person: the request belongs to the person it was made for.
        w.f.sql.exec("UPDATE approvals SET handle = 'pat'");
        bad(w.b.act(cli(), tool, { ...ARGS[tool], approval: asked.approval }));
        w.f.sql.exec("UPDATE approvals SET handle = ?", ADMIN);
        expect(made(w.f, tool)).toBe(false);
        // None of those spent it: the right call still works.
        expect(w.b.act(cli(), tool, { ...ARGS[tool], approval: asked.approval }).ok).toBe(true);
      });

      it("a declined request cannot be redeemed, and an approved one that expired cannot either", async () => {
        const w = await world();
        const declined = required(w.b.act(cli(), tool, ARGS[tool]));
        expect(w.b.approvalDecline({ approval: declined.approval, source: SOURCE, requestId: "r" }).ok).toBe(true);
        expect(w.b.act(cli(), tool, { ...ARGS[tool], approval: declined.approval })).toMatchObject({ ok: false, error: { code: "forbidden" } });
        expect((await sign(w.b, w.auth, declined.approval)).ok).toBe(false);
        const asked = required(w.b.act(cli(), tool, ARGS[tool]));
        await sign(w.b, w.auth, asked.approval);
        w.f.clock.advance(5 * MIN + 1);
        expect(w.b.act(cli(), tool, { ...ARGS[tool], approval: asked.approval })).toMatchObject({ ok: false, error: { code: "forbidden" } });
        expect(made(w.f, tool)).toBe(false);
      });

      it("an expired request cannot be signed", async () => {
        const w = await world();
        const asked = required(w.b.act(cli(), tool, ARGS[tool]));
        const challenge = startOf(w.b, asked.approval).publicKey.challenge;
        const credential = await w.auth.assert({ challenge, rpId: RP, origin: ORIGIN });
        w.f.clock.advance(5 * MIN + 1);
        const r = await w.b.approvalFinish({ approval: asked.approval, rpId: RP, origin: ORIGIN, credential, source: SOURCE });
        expect(r.ok).toBe(false);
        expect(w.b.act(cli(), tool, { ...ARGS[tool], approval: asked.approval }).ok).toBe(false);
        expect(made(w.f, tool)).toBe(false);
      });

      it("a change that can no longer run spends nothing, and the approval can be used again", async () => {
        const w = await world();
        const asked = required(w.b.act(cli(), tool, ARGS[tool]));
        await sign(w.b, w.auth, asked.approval);
        // The target changed in between: a user of that name appeared / the kicked user was reinstated by other means.
        if (tool === "admin_user_add") w.f.addUser("newbie");
        else w.f.sql.exec("UPDATE users SET status = 'active' WHERE handle = 'carl'");
        expect(w.b.act(cli(), tool, { ...ARGS[tool], approval: asked.approval }).ok).toBe(false);
        expect(w.f.sql.one("SELECT redeemed_at FROM approvals")).toEqual({ redeemed_at: null });
      });
    });
  }

  it("user add refuses a taken handle (case aside) before asking, with the usual message", async () => {
    const w = await world();
    expect(w.b.act(cli(), "admin_user_add", { handle: "ALICE" })).toMatchObject({ ok: false, error: { code: "exists", message: "a user named alice already exists" } });
    expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
  });

  it("user add's scope carries every field that makes the account: kind, harness and role", async () => {
    const w = await world();
    required(w.b.act(cli(), "admin_user_add", { handle: "newbie", kind: "human", harness: "web", role: "reviewer" }));
    expect(storedScope(w.f)).toBe(JSON.stringify({ action: "admin_user_add", handle: ADMIN, user: "newbie", kind: "human", harness: "web", role: "reviewer" }));
  });

  it("two redeems of one approval make one account", async () => {
    const w = await world();
    const asked = required(w.b.act(cli(), "admin_user_add", { handle: "newbie" }));
    await sign(w.b, w.auth, asked.approval);
    const results = [1, 2].map(() => w.b.act(cli(), "admin_user_add", { handle: "newbie", approval: asked.approval }));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(count(w.f, "SELECT COUNT(*) AS n FROM users WHERE handle = 'newbie'")).toBe(1);
  });

  it("the web view's session may redeem too: via web, the same rules", async () => {
    const w = await world();
    const web: CallContext = { handle: ADMIN, via: "web" };
    const asked = required(w.b.act(web, "admin_user_add", { handle: "newbie" }));
    await sign(w.b, w.auth, asked.approval);
    expect(w.b.act(web, "admin_user_add", { handle: "newbie", approval: asked.approval })).toMatchObject({ ok: true, value: { token: expect.stringMatching(/^bbs_/) } });
  });

  it("an approval for approval-off recovery: with approval turned off the same call just runs", async () => {
    const w = await world();
    const asked = required(w.b.act(cli(), "admin_user_add", { handle: "newbie" }));
    expect(w.f.board.act(cli(), "admin_user_add", { handle: "newbie", approval: asked.approval })).toMatchObject({ ok: true });
  });
});

describe("one tap per action", () => {
  it("an approval of one action does not authorize another, of the same or a different kind", async () => {
    const w = await world();
    const a = required(w.b.act(cli(), "admin_coordinator_grant", { handle: "alice" }));
    const b = required(w.b.act(cli(), "admin_coordinator_grant", { handle: "bob" }));
    expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals WHERE state = 'pending'")).toBe(2);
    expect((await sign(w.b, w.auth, a.approval)).ok).toBe(true);
    expect(userRow(w.f, "alice")).toMatchObject({ is_coordinator: 1 });
    expect(userRow(w.f, "bob")).toMatchObject({ is_coordinator: 0 });
    // A third call, with no approval, asks again: there is no window.
    required(w.b.act(cli(), "admin_coordinator_grant", { handle: "alice" }));
    expect((await sign(w.b, w.auth, b.approval)).ok).toBe(true);
  });

  it("an approved user add does not let a second account through", async () => {
    const w = await world();
    const asked = required(w.b.act(cli(), "admin_user_add", { handle: "one" }));
    await sign(w.b, w.auth, asked.approval);
    required(w.b.act(cli(), "admin_user_add", { handle: "two" }));
    expect(userRow(w.f, "two")).toBeUndefined();
  });
});

describe("refusals come first, as they always did", () => {
  const gated: [string, Record<string, unknown>][] = [
    ["admin_user_add", { handle: "newbie" }],
    ["admin_reinstate", { handle: "carl" }],
    ["admin_coordinator_grant", { handle: "alice" }],
    ["admin_coordinator_remove", { handle: "alice" }],
    ["admin_session_handle_retire", { handle: "alice" }],
  ];

  it("an agent, a coordinator and a person without the admin flag are refused with the old message, and nothing is asked", async () => {
    const w = await world();
    w.f.board.act(w.f.ctx(ADMIN, "cli"), "admin_coordinator_grant", { handle: "bob" });
    for (const [tool, args] of gated) {
      for (const who of ["alice", "bob", "pat"]) {
        const r = w.b.act(w.f.ctx(who), tool, args);
        expect(r, `${tool} as ${who}`).toMatchObject({ ok: false, result: "denied", error: { code: "forbidden" } });
        expect(why(r)).toMatch(/^only a human admin can /);
      }
    }
    expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
  });

  it("a coordinator grant to a retired person is refused before any approval is asked", async () => {
    const w = await world();
    w.f.sql.exec("UPDATE users SET retired_at = ? WHERE handle = 'pat'", w.f.clock.t);
    const r = w.b.act(cli(), "admin_coordinator_grant", { handle: "pat" });
    expect(r).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(why(r)).toMatch(/is retired and has no credential/);
    expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
    expect(count(w.f, "SELECT COUNT(*) AS n FROM audit WHERE action = 'approval_request'")).toBe(0);
    expect(userRow(w.f, "pat")).toMatchObject({ is_coordinator: 0 });
  });

  it("a bad target keeps its own code and asks nothing", async () => {
    const w = await world();
    const handle = String(w.f.sql.one<{ handle: string }>("SELECT handle FROM users WHERE parent = 'alice'")?.handle);
    expect(w.b.act(cli(), "admin_reinstate", { handle: "nobody" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(w.b.act(cli(), "admin_reinstate", { handle: "alice" })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(w.b.act(cli(), "admin_reinstate", { handle })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(w.b.act(cli(), "admin_coordinator_grant", { handle: "nobody" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(w.b.act(cli(), "admin_coordinator_grant", { handle })).toMatchObject({ ok: false, result: "denied" });
    expect(w.b.act(cli(), "admin_coordinator_grant", { handle: "carl" })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(w.b.act(cli(), "admin_session_handle_retire", { handle: "alice" })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(w.b.act(cli(), "admin_session_handle_retire", { handle: "nobody" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(w.b.act(cli(), "admin_user_add", { handle: "bad handle" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
  });

  it("is not offered on /mcp: the tools stay api and cli only", async () => {
    const w = await world();
    const r = callTool(w.b, { handle: "alice", via: "mcp" }, "bbs_admin_user_add", { handle: "newbie" }, "mcp");
    expect(r.isError).toBe(true);
    expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
  });
});

describe("fails closed", () => {
  it("with no passkey that can approve, every gated action is refused and runs nothing", async () => {
    const f = makeBoard();
    f.addUser("alice");
    f.addUser("carl");
    f.sql.exec("UPDATE users SET status = 'kicked', token_hash = NULL WHERE handle = 'carl'");
    const joined = f.board.act<{ handle: string }>(f.ctx("alice", "api"), "join", { harness_session: "hs-one" });
    if (!joined.ok) throw new Error("join refused");
    const b = restart(f);
    for (const [tool, args] of [
      ["admin_user_add", { handle: "newbie" }],
      ["admin_reinstate", { handle: "carl" }],
      ["admin_coordinator_grant", { handle: "alice" }],
      ["admin_coordinator_remove", { handle: "alice" }],
      ["admin_session_handle_retire", { handle: joined.value.handle }],
    ] as const) {
      const r = b.act(cli(), tool, args);
      expect(r, tool).toMatchObject({ ok: false, result: "denied", error: { code: "forbidden" } });
      expect(why(r)).toContain("no passkey that can approve");
      expect(why(r)).toContain("redeploy the board without --require-approval");
    }
    expect(userRow(f, "newbie")).toBeUndefined();
    expect(userRow(f, "carl")).toMatchObject({ status: "kicked" });
    expect(userRow(f, "alice")).toMatchObject({ is_coordinator: 0 });
    expect(count(f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
  });

  it("recovery is unchanged: the same call on the board redeployed with approval off just runs", () => {
    const f = makeBoard();
    f.addUser("alice");
    const b = restart(f);
    expect(b.act(cli(), "admin_coordinator_grant", { handle: "alice" }).ok).toBe(false);
    expect(f.board.act(cli(), "admin_coordinator_grant", { handle: "alice" })).toMatchObject({ ok: true });
  });
});

describe("what stays ungated with approval required", () => {
  it("role text, force-archive and unarchive of a topic, and ending a connector approval", async () => {
    const w = await world();
    const alice = w.f.ctx("alice");
    expect(w.b.act(alice, "role_set", { role: "reviewing" })).toMatchObject({ ok: true });
    expect(w.b.act(alice, "topic_create", { name: "t" })).toMatchObject({ ok: true });
    expect(w.b.act(cli(), "topic_archive", { topic: "t", reason: "done", force: true })).toMatchObject({ ok: true });
    expect(w.b.act(cli(), "topic_unarchive", { topic: "t" })).toMatchObject({ ok: true });
    expect(w.b.act(cli(), "admin_status", {})).toMatchObject({ ok: true });
    expect(w.b.act(cli(), "oauth_grant_revoke", { id: "grant_missing" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
  });
});

describe("the pending list and the audit", () => {
  it("bbs_approvals lists the new actions with their scope, and an approved one drops off", async () => {
    const w = await world();
    const a = required(w.b.act(cli(), "admin_coordinator_grant", { handle: "alice" }));
    required(w.b.act(cli(), "admin_user_add", { handle: "newbie" }));
    const listed = w.b.act<{ approvals: { action: string; scope: Record<string, unknown> }[] }>(cli(), "approvals", {});
    if (!listed.ok) throw new Error("approvals refused");
    expect(listed.value.approvals.map((x) => x.action)).toEqual(["admin_coordinator_grant", "admin_user_add"]);
    expect(listed.value.approvals[0]?.scope).toEqual({ action: "admin_coordinator_grant", handle: ADMIN, user: "alice" });
    await sign(w.b, w.auth, a.approval);
    const after = w.b.act<{ count: number }>(cli(), "approvals", {});
    expect(after).toMatchObject({ ok: true, value: { count: 1 } });
  });

  it("a request is one approval_request row with the scope and never the secret id", async () => {
    const w = await world();
    const a = required(w.b.act(cli(), "admin_user_add", { handle: "newbie", role: "r" }));
    const row = rowsOf(w.f, "approval_request").at(-1);
    expect(JSON.parse(String(row?.detail))).toMatchObject({ action: "admin_user_add", scope: { user: "newbie", role: "r" } });
    expect(JSON.stringify(w.f.auditRows())).not.toContain(a.approval);
  });

  it("the prune timer deletes an approved, unredeemed request once it has expired", async () => {
    const w = await world();
    const a = required(w.b.act(cli(), "admin_user_add", { handle: "newbie" }));
    await sign(w.b, w.auth, a.approval);
    w.f.clock.advance(25 * 60 * MIN);
    w.b.runDueTimers();
    expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
  });
});

describe("the topic purge", () => {
  async function coldWorld() {
    const w = await world();
    const alice = w.f.ctx("alice");
    for (const t of ["t", "u"]) {
      expect(w.f.board.act(alice, "topic_create", { name: t }).ok).toBe(true);
      expect(w.f.board.act(alice, "post", { topic: t, body: `a message in ${t}` }).ok).toBe(true);
    }
    w.f.board.act(w.f.ctx(ADMIN, "cli"), "admin_coordinator_grant", { handle: "bob" });
    w.f.board.act(w.f.ctx("bob"), "join", {});
    for (const t of ["t", "u"]) expect(w.f.board.act(w.f.ctx("bob"), "topic_archive", { topic: t, reason: "done" }).ok).toBe(true);
    const store = new MemoryColdStore(sha256);
    w.f.clock.advance(90 * DAY);
    expect((await exportColdTopics(w.f.board, store)).done.sort()).toEqual(["t", "u"]);
    return { ...w, store };
  }
  const purge = (w: World, store: MemoryColdStore | null, args: unknown) =>
    callToolWithCold(w.b, store, cli(), "bbs_admin_topic_purge", args, "cli");
  const topic = (f: Fixture, name: string) => f.sql.one<{ purge_at: number | null }>("SELECT purge_at FROM topics WHERE name = ?", name);

  it("asks first and touches neither the topic nor the store; the signature marks it; the repeated call finishes it", async () => {
    const w = await coldWorld();
    const keys = [...w.store.objects.keys()];
    const first = await purge(w, w.store, { topic: "t", confirm: "t" });
    expect(first.isError).toBe(false);
    const asked = first.structuredContent as unknown as Required;
    expect(asked.status).toBe("approval_required");
    expect(storedScope(w.f)).toBe(JSON.stringify({ action: "admin_topic_purge", handle: ADMIN, topic: "t" }));
    expect(topic(w.f, "t")).toEqual({ purge_at: null });
    expect([...w.store.objects.keys()]).toEqual(keys);
    const done = await sign(w.b, w.auth, asked.approval);
    expect(done).toMatchObject({ ok: true, value: { action: "admin_topic_purge", result: { topic: "t", marked: true } } });
    expect(topic(w.f, "t")?.purge_at).not.toBeNull();
    expect([...w.store.objects.keys()]).toEqual(keys);
    expect((await sign(w.b, w.auth, asked.approval)).ok).toBe(false);
    const finished = await purge(w, w.store, { topic: "t", confirm: "t" });
    expect(finished.isError).toBe(false);
    expect(finished.structuredContent).toMatchObject({ topic: "t", purged: true });
    expect(topic(w.f, "t")).toBeUndefined();
    expect([...w.store.objects.keys()].filter((k) => k.includes("/t/"))).toEqual([]);
    expect(topic(w.f, "u")).toEqual({ purge_at: null });
    const marks = rowsOf(w.f, "admin_topic_purge").filter((r) => String(r.detail).includes('"approval"'));
    expect(marks).toHaveLength(1);
    expect(JSON.parse(String(marks[0]?.detail))).toMatchObject({ phase: "started", passkey: expect.any(String) });
  });

  it("one tap per purge: another topic asks again, and a declined request marks nothing", async () => {
    const w = await coldWorld();
    const asked = (await purge(w, w.store, { topic: "t", confirm: "t" })).structuredContent as unknown as Required;
    await sign(w.b, w.auth, asked.approval);
    const other = (await purge(w, w.store, { topic: "u", confirm: "u" })).structuredContent as unknown as Required;
    expect(other.status).toBe("approval_required");
    expect(w.b.approvalDecline({ approval: other.approval, source: SOURCE, requestId: "r" }).ok).toBe(true);
    expect((await sign(w.b, w.auth, other.approval)).ok).toBe(false);
    expect(topic(w.f, "u")).toEqual({ purge_at: null });
    // The decline did not unmark #t: it was already approved, and the call finishes it.
    expect((await purge(w, w.store, { topic: "t", confirm: "t" })).structuredContent).toMatchObject({ purged: true });
  });

  it("an expired request cannot be signed and marks nothing", async () => {
    const w = await coldWorld();
    const asked = (await purge(w, w.store, { topic: "t", confirm: "t" })).structuredContent as unknown as Required;
    const challenge = startOf(w.b, asked.approval).publicKey.challenge;
    const credential = await w.auth.assert({ challenge, rpId: RP, origin: ORIGIN });
    w.f.clock.advance(5 * MIN + 1);
    expect((await w.b.approvalFinish({ approval: asked.approval, rpId: RP, origin: ORIGIN, credential, source: SOURCE })).ok).toBe(false);
    expect(topic(w.f, "t")).toEqual({ purge_at: null });
  });

  it("keeps its refusals first: not an admin, not cold, a wrong confirm; and without a store it refuses as before", async () => {
    const w = await coldWorld();
    const asAlice = await callToolWithCold(w.b, w.store, w.f.ctx("alice", "api"), "bbs_admin_topic_purge", { topic: "t", confirm: "t" }, "api");
    expect(asAlice.isError).toBe(true);
    expect(JSON.stringify(asAlice.structuredContent)).toContain("only a human admin can purge a topic");
    expect(w.f.board.act(w.f.ctx("alice"), "topic_create", { name: "hot" }).ok).toBe(true);
    expect((await purge(w, w.store, { topic: "hot", confirm: "hot" })).isError).toBe(true);
    expect((await purge(w, w.store, { topic: "t", confirm: "x" })).isError).toBe(true);
    const noStore = await purge(w, null, { topic: "t", confirm: "t" });
    expect(noStore.isError).toBe(true);
    expect(JSON.stringify(noStore.structuredContent)).toContain("no cold store");
    expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
  });

  it("fails closed with no approver, marking nothing", async () => {
    const f = makeBoard();
    f.addUser("alice");
    f.addUser("bob");
    f.board.act(f.ctx(ADMIN, "cli"), "admin_coordinator_grant", { handle: "bob" });
    f.board.act(f.ctx("alice"), "topic_create", { name: "t" });
    f.board.act(f.ctx("bob"), "join", {});
    f.board.act(f.ctx("bob"), "topic_archive", { topic: "t", reason: "done" });
    const store = new MemoryColdStore(sha256);
    f.clock.advance(90 * DAY);
    await exportColdTopics(f.board, store);
    const r = await callToolWithCold(restart(f), store, cli(), "bbs_admin_topic_purge", { topic: "t", confirm: "t" }, "cli");
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.structuredContent)).toContain("no passkey that can approve");
    expect(topic(f, "t")).toEqual({ purge_at: null });
  });
});

// ---------------------------------------------------------------------------
// The relay's and the mirrors' setup forms (issue #17, 2026-12-07).

const HOOK = "https://discord.com/api/webhooks/123456789/secret-token_part";
const OTHER_HOOK = "https://discord.com/api/webhooks/987654321/other-secret-token";
const ZULIP_KEY = "secretkey0123456789";
const ZULIP = { url: "https://Zulip.Example.com/", email: "mirror@example.com", api_key: ZULIP_KEY };

interface Setup {
  tool: "admin_discord_mirror" | "admin_zulip_mirror" | "admin_github_relay";
  /** The call that sets it, and the scope the board builds for it. */
  args: Record<string, unknown>;
  scope: Record<string, unknown>;
  /** Another call that would send bodies to a different destination, and a secret each call carries. */
  other: Record<string, unknown>;
  secrets: string[];
  /** Whether the setting exists. */
  on: (f: Fixture) => boolean;
  /** The ungated forms. */
  off: Record<string, unknown>;
}

const SETUPS: Setup[] = [
  {
    tool: "admin_discord_mirror",
    args: { webhook: HOOK, mode: "channel" },
    scope: { action: "admin_discord_mirror", handle: ADMIN, form: "start", webhook_id: "123456789", mode: "channel", skip: null, include_system: null, backfill: false },
    other: { webhook: OTHER_HOOK, mode: "channel" },
    secrets: ["secret-token", "other-secret-token"],
    on: (f) => count(f, "SELECT COUNT(*) AS n FROM discord_mirror") === 1,
    off: { off: true },
  },
  {
    tool: "admin_zulip_mirror",
    args: ZULIP,
    scope: { action: "admin_zulip_mirror", handle: ADMIN, form: "start", url: "https://zulip.example.com", email: "mirror@example.com", channel: "bbs", api_key_set: true, skip: null, include_system: null, backfill: false },
    other: { ...ZULIP, url: "https://other.example.com" },
    secrets: [ZULIP_KEY],
    on: (f) => count(f, "SELECT COUNT(*) AS n FROM zulip_mirror") === 1,
    off: { off: true },
  },
  {
    tool: "admin_github_relay",
    args: { setup: true, topic: "github-activity" },
    scope: { action: "admin_github_relay", handle: ADMIN, form: "setup", topic: "github-activity" },
    other: { setup: true, topic: "elsewhere" },
    secrets: [],
    on: (f) => count(f, "SELECT COUNT(*) AS n FROM github_setup") === 1,
    off: { off: true },
  },
];

/** The world, plus the topics the relay can post to. */
async function mirrorWorld(): Promise<World> {
  const w = await world();
  for (const name of ["github-activity", "elsewhere"]) {
    if (!w.f.board.act(w.f.ctx("alice"), "topic_create", { name }).ok) throw new Error(`topic ${name} refused`);
  }
  return w;
}

/** Everything the board keeps that must never hold a credential: audit, approvals, messages, and the setup answers. */
const keptText = (f: Fixture): string =>
  JSON.stringify([f.auditRows(), f.sql.all("SELECT * FROM approvals"), f.sql.all("SELECT * FROM messages")]);

describe("the relay's and the mirrors' setup forms", () => {
  for (const setup of SETUPS) {
    describe(setup.tool, () => {
      const { tool, args } = setup;

      it("without approval required, it sets at once and writes no approval", async () => {
        const w = await mirrorWorld();
        expect(w.f.board.act(cli(), tool, args)).toMatchObject({ ok: true });
        expect(setup.on(w.f)).toBe(true);
        expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
      });

      it("asks first with the scope the board builds, changes nothing, and the answer holds no credential", async () => {
        const w = await mirrorWorld();
        const r = w.b.act(cli(), tool, args);
        const asked = required(r);
        expect(storedScope(w.f)).toBe(JSON.stringify(setup.scope));
        expect(setup.on(w.f)).toBe(false);
        expect(count(w.f, "SELECT COUNT(*) AS n FROM github_setup")).toBe(0);
        const answer = JSON.stringify(r);
        for (const secret of setup.secrets) expect(answer + keptText(w.f)).not.toContain(secret);
        expect(JSON.parse(String(rowsOf(w.f, "approval_request").at(-1)?.detail))).toMatchObject({ action: tool });
        expect(asked.approval).toBeTruthy();
      });

      it("the signature authorizes only: nothing is set, nothing secret exists", async () => {
        const w = await mirrorWorld();
        const asked = required(w.b.act(cli(), tool, args));
        const done = await sign(w.b, w.auth, asked.approval);
        expect(done).toMatchObject({ ok: true, value: { status: "approved", action: tool, result: { authorized: true, redeem: true } } });
        expect(setup.on(w.f)).toBe(false);
        expect(count(w.f, "SELECT COUNT(*) AS n FROM github_setup")).toBe(0);
        expect(w.f.sql.one("SELECT state, redeemed_at FROM approvals")).toEqual({ state: "approved", redeemed_at: null });
        expect(JSON.parse(String(rowsOf(w.f, tool).at(-1)?.detail))).toMatchObject({ phase: "authorized", approval: expect.stringMatching(/^ap_/) });
      });

      it("the repeated call makes the change once, as audited under the action's name, with no credential kept; a second redeem is refused", async () => {
        const w = await mirrorWorld();
        const asked = required(w.b.act(cli(), tool, args));
        await sign(w.b, w.auth, asked.approval);
        const r = w.b.act(cli(), tool, { ...args, approval: asked.approval });
        expect(r).toMatchObject({ ok: true });
        expect(setup.on(w.f)).toBe(true);
        expect(JSON.parse(String(rowsOf(w.f, tool).at(-1)?.detail))).toMatchObject({ approval: expect.stringMatching(/^ap_/), passkey: expect.any(String) });
        for (const secret of setup.secrets) expect(keptText(w.f)).not.toContain(secret);
        expect(w.b.act(cli(), tool, { ...args, approval: asked.approval })).toMatchObject({ ok: false, error: { code: "forbidden" } });
        expect(w.f.sql.one<{ redeemed_at: number }>("SELECT redeemed_at FROM approvals")?.redeemed_at).toBe(w.f.clock.now());
      });

      it("a redeem for a different destination, before the signature, by another person, or with a made-up id is refused and spends nothing", async () => {
        const w = await mirrorWorld();
        const asked = required(w.b.act(cli(), tool, args));
        const bad = (x: ActResult) => expect(x).toMatchObject({ ok: false, error: { code: "forbidden" } });
        bad(w.b.act(cli(), tool, { ...args, approval: asked.approval }));
        await sign(w.b, w.auth, asked.approval);
        bad(w.b.act(cli(), tool, { ...setup.other, approval: asked.approval }));
        bad(w.b.act(cli(), tool, { ...args, approval: "not-an-id" }));
        w.f.sql.exec("UPDATE approvals SET handle = 'pat'");
        bad(w.b.act(cli(), tool, { ...args, approval: asked.approval }));
        w.f.sql.exec("UPDATE approvals SET handle = ?", ADMIN);
        expect(setup.on(w.f)).toBe(false);
        expect(w.b.act(cli(), tool, { ...args, approval: asked.approval }).ok).toBe(true);
      });

      it("a declined request and an approved one that expired cannot be redeemed, and an expired one cannot be signed", async () => {
        const w = await mirrorWorld();
        const declined = required(w.b.act(cli(), tool, args));
        expect(w.b.approvalDecline({ approval: declined.approval, source: SOURCE, requestId: "r" }).ok).toBe(true);
        expect(w.b.act(cli(), tool, { ...args, approval: declined.approval })).toMatchObject({ ok: false, error: { code: "forbidden" } });
        expect((await sign(w.b, w.auth, declined.approval)).ok).toBe(false);
        const asked = required(w.b.act(cli(), tool, args));
        await sign(w.b, w.auth, asked.approval);
        w.f.clock.advance(5 * MIN + 1);
        expect(w.b.act(cli(), tool, { ...args, approval: asked.approval })).toMatchObject({ ok: false, error: { code: "forbidden" } });
        const late = required(w.b.act(cli(), tool, args));
        const challenge = startOf(w.b, late.approval).publicKey.challenge;
        const credential = await w.auth.assert({ challenge, rpId: RP, origin: ORIGIN });
        w.f.clock.advance(5 * MIN + 1);
        expect((await w.b.approvalFinish({ approval: late.approval, rpId: RP, origin: ORIGIN, credential, source: SOURCE })).ok).toBe(false);
        expect(setup.on(w.f)).toBe(false);
      });

      it("two redeems of one approval make one change", async () => {
        const w = await mirrorWorld();
        const asked = required(w.b.act(cli(), tool, args));
        await sign(w.b, w.auth, asked.approval);
        const results = [1, 2].map(() => w.b.act(cli(), tool, { ...args, approval: asked.approval }));
        expect(results.filter((x) => x.ok)).toHaveLength(1);
      });

      it("fails closed with no passkey that can approve, and sets nothing", () => {
        const f = makeBoard();
        f.addUser("alice");
        f.board.act(f.ctx("alice"), "topic_create", { name: "github-activity" });
        const r = restart(f).act(cli(), tool, args);
        expect(r).toMatchObject({ ok: false, result: "denied", error: { code: "forbidden" } });
        expect(why(r)).toContain("no passkey that can approve");
        expect(setup.on(f)).toBe(false);
        expect(count(f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
        for (const secret of setup.secrets) expect(keptText(f) + why(r)).not.toContain(secret);
      });

      it("off and show stay ungated and ask nothing", async () => {
        const w = await mirrorWorld();
        expect(w.f.board.act(cli(), tool, args)).toMatchObject({ ok: true });
        expect(w.b.act(cli(), tool, {})).toMatchObject({ ok: true });
        expect(w.b.act(cli(), tool, setup.off)).toMatchObject({ ok: true });
        expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
      });

      it("refuses a caller who is not a human admin on the old terms, and asks nothing", async () => {
        const w = await mirrorWorld();
        for (const who of ["alice", "pat"]) {
          expect(w.b.act(w.f.ctx(who), tool, args)).toMatchObject({ ok: false, error: { code: "forbidden" } });
        }
        expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
      });
    });
  }

  describe("Discord and Zulip: every set form is gated, and the scope says what changes", () => {
    it("a change of an existing mirror asks, with the stored destination in the scope", async () => {
      const w = await mirrorWorld();
      expect(w.f.board.act(cli(), "admin_discord_mirror", { webhook: HOOK })).toMatchObject({ ok: true });
      required(w.b.act(cli(), "admin_discord_mirror", { skip: "iac", include_system: true }));
      expect(storedScope(w.f)).toBe(
        JSON.stringify({ action: "admin_discord_mirror", handle: ADMIN, form: "change", webhook_id: "123456789", mode: "forum", skip: ["iac"], include_system: true, backfill: false }),
      );
      expect(w.f.sql.one("SELECT skip, include_system FROM discord_mirror")).toEqual({ skip: "[]", include_system: 0 });
      expect(w.f.board.act(cli(), "admin_zulip_mirror", ZULIP)).toMatchObject({ ok: true });
      required(w.b.act(cli(), "admin_zulip_mirror", { channel: "other" }));
      expect(storedScope(w.f)).toBe(
        JSON.stringify({ action: "admin_zulip_mirror", handle: ADMIN, form: "change", url: "https://zulip.example.com", email: "mirror@example.com", channel: "other", api_key_set: false, skip: null, include_system: null, backfill: false }),
      );
    });

    it("a malformed set keeps its old refusal and asks nothing", async () => {
      const w = await mirrorWorld();
      expect(w.b.act(cli(), "admin_discord_mirror", { webhook: "https://example.com/x" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
      expect(w.b.act(cli(), "admin_discord_mirror", { mode: "channel" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
      expect(w.b.act(cli(), "admin_zulip_mirror", { url: ZULIP.url })).toMatchObject({ ok: false, error: { code: "bad_request" } });
      expect(w.b.act(cli(), "admin_discord_mirror", { off: true, webhook: HOOK })).toMatchObject({ ok: false, error: { code: "bad_request" } });
      expect(w.b.act(cli(), "admin_github_relay", { setup: true, topic: "nope" })).toMatchObject({ ok: false });
      expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals")).toBe(0);
    });
  });

  describe("the GitHub relay's callback", () => {
    it("has no setup state to use until an approved setup call was redeemed, and needs no second approval after", async () => {
      const w = await mirrorWorld();
      const connect = (state: string) =>
        w.f.board.githubRelayConnect({ state, webhook_secret: "whsec-0123456789abcdef", app_id: "12", app_slug: "bbs-5000-activity", app_html_url: "https://github.com/apps/bbs-5000-activity" });
      const guess = "a".repeat(64);
      const asked = required(w.b.act(cli(), "admin_github_relay", { setup: true }));
      expect(w.f.board.githubSetupTopic(guess)).toBeUndefined();
      expect(connect(guess).ok).toBe(false);
      await sign(w.b, w.auth, asked.approval);
      expect(count(w.f, "SELECT COUNT(*) AS n FROM github_setup")).toBe(0);
      expect(connect(guess).ok).toBe(false);
      const redeemed = w.b.act<{ setup_path: string }>(cli(), "admin_github_relay", { setup: true, approval: asked.approval });
      if (!redeemed.ok) throw new Error(redeemed.error.message);
      const state = redeemed.value.setup_path.replace("/github/setup?state=", "");
      expect(JSON.stringify(rowsOf(w.f, "admin_github_relay"))).not.toContain(state);
      expect(JSON.stringify(w.f.sql.all("SELECT * FROM approvals"))).not.toContain(state);
      const before = count(w.f, "SELECT COUNT(*) AS n FROM approvals");
      expect(connect(state).ok).toBe(true);
      expect(count(w.f, "SELECT COUNT(*) AS n FROM approvals")).toBe(before);
    });
  });
});

describe("the finish re-checks what would make the change impossible (review nit)", () => {
  it("user add: a handle taken between the request and the signature fails the finish and spends nothing", async () => {
    const w = await world();
    const asked = required(w.b.act(cli(), "admin_user_add", { handle: "newbie" }));
    w.f.addUser("NEWBIE");
    const r = await sign(w.b, w.auth, asked.approval);
    expect(r.ok).toBe(false);
    expect(w.f.sql.one("SELECT state FROM approvals")).toEqual({ state: "pending" });
    expect(rowsOf(w.f, "admin_user_add").filter((x) => String(x.detail).includes("authorized"))).toEqual([]);
  });

  it("reinstate: a user no longer kicked fails the finish and spends nothing", async () => {
    const w = await world();
    const asked = required(w.b.act(cli(), "admin_reinstate", { handle: "carl" }));
    w.f.sql.exec("UPDATE users SET status = 'active' WHERE handle = 'carl'");
    expect((await sign(w.b, w.auth, asked.approval)).ok).toBe(false);
    expect(w.f.sql.one("SELECT state FROM approvals")).toEqual({ state: "pending" });
  });

  it("the relay's setup: a topic archived, or a github account made that can sign in, fails the finish and spends nothing", async () => {
    const w = await mirrorWorld();
    const first = required(w.b.act(cli(), "admin_github_relay", { setup: true, topic: "elsewhere" }));
    expect(w.f.board.act(cli(), "topic_archive", { topic: "elsewhere", reason: "done", force: true })).toMatchObject({ ok: true });
    expect((await sign(w.b, w.auth, first.approval)).ok).toBe(false);
    expect(w.f.sql.one("SELECT state FROM approvals")).toEqual({ state: "pending" });
    const second = required(w.b.act(cli(), "admin_github_relay", { setup: true }));
    w.f.addUser("github");
    expect((await sign(w.b, w.auth, second.approval)).ok).toBe(false);
    expect(w.f.sql.one("SELECT COUNT(*) AS n FROM approvals WHERE state = 'approved'")).toEqual({ n: 0 });
  });

  it("the mirrors: one turned on or off between the request and the signature no longer fits, and spends nothing", async () => {
    const w = await mirrorWorld();
    const d = required(w.b.act(cli(), "admin_discord_mirror", { webhook: HOOK }));
    expect(w.f.board.act(cli(), "admin_discord_mirror", { webhook: OTHER_HOOK })).toMatchObject({ ok: true });
    expect((await sign(w.b, w.auth, d.approval)).ok).toBe(false);
    const z = required(w.b.act(cli(), "admin_zulip_mirror", ZULIP));
    expect(w.f.board.act(cli(), "admin_zulip_mirror", ZULIP)).toMatchObject({ ok: true });
    expect((await sign(w.b, w.auth, z.approval)).ok).toBe(false);
    expect(w.f.sql.one("SELECT COUNT(*) AS n FROM approvals WHERE state = 'approved'")).toEqual({ n: 0 });
  });
});

describe("the authorizing row names the handle as the scope spelled it (review nit)", () => {
  it("user add: the 'authorized' row's target is the typed spelling, like the creation row", async () => {
    const w = await world();
    const asked = required(w.b.act(cli(), "admin_user_add", { handle: "NewBie" }));
    await sign(w.b, w.auth, asked.approval);
    expect(w.b.act(cli(), "admin_user_add", { handle: "NewBie", approval: asked.approval })).toMatchObject({ ok: true });
    const rows = rowsOf(w.f, "admin_user_add").filter((r) => r.result === "ok" && String(r.detail).includes('"approval"'));
    expect(rows.map((r) => r.target_id)).toEqual(["NewBie", "NewBie"]);
    expect(String(rows[0]?.detail)).toContain("authorized");
  });
});
