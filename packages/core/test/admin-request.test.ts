// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * An agent asks for an admin change that the person approves on the phone
 * alone (design §12 item 19). The board makes the request as its human
 * admin, its relay hands the statement (with `requested_by`) to Shoephone,
 * and the phone's signature, checked against the pinned key, makes the
 * change as the person.
 */

import { describe, expect, it } from "vitest";
import type { Board } from "../src/act.ts";
import { ADMIN_REQUESTS_PER_HOUR } from "../src/actions/admin-request.ts";
import { shoephoneStatement } from "../src/actions/approval.ts";
import type { ActResult, CallContext } from "../src/types.ts";
import { SoftwareAuthenticator } from "./authenticator.ts";
import { ADMIN, makeBoard, sha256, type Fixture } from "./helpers.ts";

const SHOEPHONE_ORIGIN = "https://approve.example";
const SHOEPHONE_RP = "approve.example";
const DAEMON_NONCE = "cd".repeat(32);

interface World {
  f: Fixture;
  b: Board;
  phone: SoftwareAuthenticator;
}

const agent = (h: string): CallContext => ({ handle: h, via: "mcp" });

function b64u(bytes: Uint8Array): string {
  let bin = "";
  for (const x of bytes) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function hexToB64u(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return b64u(bytes);
}

async function world(relay = true): Promise<World> {
  const f = makeBoard();
  for (const h of ["alice", "bob", "carol"]) f.addUser(h);
  if (!f.board.act(f.ctx(ADMIN), "topic_create", { name: "proj" }).ok) throw new Error("topic");
  const phone = await SoftwareAuthenticator.create("ES256", { backupEligible: false });
  const jwk = phone.publicJwk();
  const b = f.withApproval({
    required: true,
    shoephone: {
      origin: SHOEPHONE_ORIGIN,
      ...(relay ? { relay: true } : {}),
      approvers: [{ name: "phone", credential_id: b64u(phone.credentialId), alg: -7, jwk: { kty: "EC", crv: "P-256", x: String(jwk.x), y: String(jwk.y) } }],
    },
  });
  return { f, b, phone };
}

function ask(w: World, as = "alice", args: Record<string, unknown> = { topic: "proj", handle: "bob" }): ActResult {
  return w.b.act(agent(as), "request_admin_action", { tool: "bbs_admin_topic_moderator", args, reason: "bob should tidy #proj" });
}

async function phoneApproves(w: World, id: string, o: { fields?: { key: string; value: string }[] } = {}) {
  const item = w.b.relayOpen().find((i) => i.id === id);
  if (!item) throw new Error("not open");
  const assertion = await w.phone.assert({
    challenge: hexToB64u(sha256(shoephoneStatement(o.fields ?? item.fields, item.service_nonce, DAEMON_NONCE))),
    rpId: SHOEPHONE_RP,
    origin: SHOEPHONE_ORIGIN,
  });
  return w.b.relayApproved({ id, nonce: DAEMON_NONCE, assertion });
}

const moderator = (f: Fixture) => f.sql.one<{ moderator: string | null }>("SELECT moderator FROM topics WHERE name = 'proj'")?.moderator;

describe("an agent's admin request, approved on the phone", () => {
  it("makes the request as the person, offers requested_by to the phone, and the phone's yes makes the change", async () => {
    const w = await world();
    const r = ask(w);
    expect(r.ok, r.ok ? "" : r.error.message).toBe(true);
    const v = (r as { value: { status: string; request: string } }).value;
    expect(v.status).toBe("requested");
    expect(moderator(w.f)).toBeNull();
    const [item] = w.b.relayOpen();
    expect(item).toMatchObject({ id: v.request, requested_by: "alice", reason: "bob should tidy #proj", attest_id: null });
    expect(item?.fields.at(-1)).toEqual({ key: "requested_by", value: "alice" });
    // The request is the person's own, with no secret handed to the agent.
    expect(JSON.stringify(r)).not.toMatch(/shoephone|match_code/);
    expect(w.f.sql.one("SELECT handle, requested_by FROM approvals WHERE id = ?", v.request)).toEqual({ handle: ADMIN, requested_by: "alice" });

    const sent = w.b.relayUpdate({ id: v.request, outcome: "sent", attest_id: "42" });
    expect(sent.ok && sent.value.changed).toBe(1);
    expect(w.b.relayOpen()[0]?.attest_id).toBe("42");

    const done = await phoneApproves(w, v.request);
    expect(done.ok, done.ok ? "" : done.error.message).toBe(true);
    expect(moderator(w.f)).toBe("bob");
    const row = w.f.auditRows().filter((a) => a.action === "admin_topic_moderator").at(-1);
    expect(row).toMatchObject({ actor: ADMIN, via: "cli" });
    expect(w.b.relayOpen()).toEqual([]);
    const st = w.b.act(agent("alice"), "request_admin_action_status", { request: v.request });
    expect(st.ok && (st.value as { state: string }).state).toBe("done");
  });

  it("refuses a signature over a statement without requested_by, and only an agent's request is relayed", async () => {
    const w = await world();
    const r = ask(w);
    const id = (r as { value: { request: string } }).value.request;
    const item = w.b.relayOpen()[0];
    const bad = await phoneApproves(w, id, { fields: item?.fields.slice(0, -1) ?? [] });
    expect(bad.ok).toBe(false);
    expect(moderator(w.f)).toBeNull();
    // A person's own request is not found by public id through the relay.
    const own = w.b.act({ handle: ADMIN, via: "cli" }, "admin_coordinator_grant", { handle: "carol" });
    expect(own.ok).toBe(true);
    const ownId = w.f.sql.one<{ id: string }>("SELECT id FROM approvals WHERE requested_by IS NULL")?.id ?? "";
    const assertion = await w.phone.assert({ challenge: "x", rpId: SHOEPHONE_RP, origin: SHOEPHONE_ORIGIN });
    const viaRelay = await w.b.relayApproved({ id: ownId, nonce: DAEMON_NONCE, assertion });
    expect(viaRelay.ok).toBe(false);
  });

  it("a decline or a lapse on the phone closes the request and changes nothing", async () => {
    const w = await world();
    const id = (ask(w) as { value: { request: string } }).value.request;
    expect(w.b.relayUpdate({ id, outcome: "declined" }).ok).toBe(true);
    expect(moderator(w.f)).toBeNull();
    expect(w.b.relayOpen()).toEqual([]);
    const st = w.b.act(agent("alice"), "request_admin_action_status", { request: id });
    expect(st.ok && (st.value as { state: string }).state).toBe("declined");
    // A late approval of a declined request does nothing.
    const assertion = await w.phone.assert({ challenge: "x", rpId: SHOEPHONE_RP, origin: SHOEPHONE_ORIGIN });
    expect((await w.b.relayApproved({ id, nonce: DAEMON_NONCE, assertion })).ok).toBe(false);
  });

  it("refuses, and rolls back, a change that needs no approval", async () => {
    const w = await world();
    const before = w.f.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM approvals")?.n;
    // Clearing a moderator is ungated: it would run at once, so it is not something to ask for.
    const r = ask(w, "alice", { topic: "proj", handle: null });
    expect(r.ok).toBe(false);
    expect(w.f.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM approvals")?.n).toBe(before);
  });

  it("limits: one waiting request per agent, a board-wide hourly cap, agents only, a relay required", async () => {
    const w = await world();
    const first = ask(w);
    expect(first.ok).toBe(true);
    const same = ask(w, "bob", { topic: "proj", handle: "carol" });
    expect(!same.ok && same.error.message).toMatch(/same change is already waiting/);
    const again = w.b.act(agent("alice"), "request_admin_action", { tool: "bbs_admin_coordinator_grant", args: { handle: "carol" }, reason: "x" });
    expect(!again.ok && again.error.message).toMatch(/one of yours waiting at a time/);
    expect(w.b.act({ handle: ADMIN, via: "cli" }, "request_admin_action", { tool: "bbs_admin_topic_moderator", args: { topic: "proj", handle: "bob" }, reason: "x" }).ok).toBe(false);
    expect(w.b.act(agent("bob"), "request_admin_action", { tool: "bbs_admin_user_add", args: {}, reason: "x" }).ok).toBe(false);
    expect(w.b.act(agent("bob"), "request_admin_action", { tool: "bbs_admin_topic_moderator", args: { topic: "proj", handle: "carol" } }).ok).toBe(false);
    w.b.relayUpdate({ id: (first as { value: { request: string } }).value.request, outcome: "declined" });

    for (let i = 1; i < ADMIN_REQUESTS_PER_HOUR; i++) {
      w.f.addUser(`agent${i}`);
      const g = w.b.act(agent(`agent${i}`), "request_admin_action", { tool: "bbs_admin_coordinator_grant", args: { handle: `agent${i}` }, reason: "x" });
      expect(g.ok, g.ok ? "" : g.error.message).toBe(true);
      // Declined at once, so the person's own cap on waiting requests is not what stops the next.
      w.b.relayUpdate({ id: (g as { value: { request: string } }).value.request, outcome: "declined" });
    }
    w.f.addUser("late");
    const capped = w.b.act(agent("late"), "request_admin_action", { tool: "bbs_admin_coordinator_grant", args: { handle: "late" }, reason: "x" });
    expect(!capped.ok && capped.error.message).toMatch(/six an hour/);

    const off = await world(false);
    const refused = ask(off);
    expect(!refused.ok && refused.error.message).toMatch(/relay not configured/);
    expect(off.b.relayOpen()).toEqual([]);
  });

  it("status is the asking agent's own only", async () => {
    const w = await world();
    const id = (ask(w) as { value: { request: string } }).value.request;
    expect(w.b.act(agent("bob"), "request_admin_action_status", { request: id }).ok).toBe(false);
    const st = w.b.act(agent("alice"), "request_admin_action_status", { request: id });
    expect(st.ok && (st.value as { state: string; reason: string }).reason).toBe("bob should tidy #proj");
  });

  it("neither replaces nor is replaced by the person's own request, and does not use the person's slots", async () => {
    const w = await world();
    const cli = { handle: ADMIN, via: "cli" as const };
    // The person's own request for a change, then an agent's for the same one: refused, the person's kept.
    expect(w.b.act(cli, "admin_coordinator_grant", { handle: "carol" }).ok).toBe(true);
    const same = w.b.act(agent("alice"), "request_admin_action", { tool: "bbs_admin_coordinator_grant", args: { handle: "carol" }, reason: "x" });
    expect(same.ok).toBe(false);
    expect(w.f.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM approvals WHERE requested_by IS NULL AND state = 'pending'")?.n).toBe(1);
    // An agent's request, then the person asks for the same change: the agent's is kept beside it.
    const id = (ask(w) as { value: { request: string } }).value.request;
    expect(w.b.act(cli, "admin_topic_moderator", { topic: "proj", handle: "bob" }).ok).toBe(true);
    expect(w.f.sql.one<{ state: string }>("SELECT state FROM approvals WHERE id = ?", id)?.state).toBe("pending");
    // Agents' requests do not count against the person's cap of waiting requests.
    for (const [h, who] of [["bob", "bob"], ["carol", "alice"]] as const) {
      const r = w.b.act(agent(h), "request_admin_action", { tool: "bbs_admin_coordinator_grant", args: { handle: who }, reason: "x" });
      expect(r.ok, r.ok ? "" : r.error.message).toBe(true);
    }
    // The person's third waiting request (six in all on the board) is still allowed.
    const third = w.b.act(cli, "admin_coordinator_grant", { handle: "bob" });
    expect(third.ok, third.ok ? "" : third.error.message).toBe(true);
  });

  it("a request sent to the phone gets the phone's full time, and is polled past its expiry until answered", async () => {
    const w = await world();
    const id = (ask(w) as { value: { request: string } }).value.request;
    w.f.clock.advance(4 * 60_000);
    w.b.relayUpdate({ id, outcome: "sent", attest_id: "9" });
    const exp = w.f.sql.one<{ expires_at: number }>("SELECT expires_at FROM approvals WHERE id = ?", id)?.expires_at;
    expect(Number(exp)).toBe(w.f.clock.now() + 5 * 60_000);
    w.f.clock.advance(6 * 60_000);
    expect(w.b.relayOpen().map((i) => i.id)).toEqual([id]);
    expect(w.b.relayUpdate({ id, outcome: "expired" }).ok).toBe(true);
    expect(w.b.relayOpen()).toEqual([]);
    // An unsent request that expired is not sent.
    const late = (ask(w, "bob", { topic: "proj", handle: "carol" }) as { value: { request: string } }).value.request;
    w.f.clock.advance(6 * 60_000);
    expect(w.b.relayOpen()).toEqual([]);
    expect(w.b.relayUpdate({ id: late, outcome: "sent", attest_id: "10" }).ok && w.f.sql.one<{ attest_id: string | null }>("SELECT attest_id FROM approvals WHERE id = ?", late)?.attest_id).toBe(null);
  });
});
