// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Approval by the Shoephone app (design §12 item 18). The board offers its
 * statement in the `approval_required` answer; the person's CLI has the phone
 * sign it through `shoephone attest`; the board rebuilds the statement from
 * its own stored scope and nonce and checks the phone's assertion against an
 * approver key pinned at deploy time. No passkey is involved.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Board } from "../src/act.ts";
import { shoephoneFields, shoephoneStatement, validShoephone } from "../src/actions/approval.ts";
import type { ActResult, CallContext } from "../src/types.ts";
import { SoftwareAuthenticator } from "./authenticator.ts";
import { ADMIN, makeBoard, sha256, type Fixture } from "./helpers.ts";

const SHOEPHONE_ORIGIN = "https://approve.example";
const SHOEPHONE_RP = "approve.example";
const SOURCE = "ip:1.1.1.1";
const DAEMON_NONCE = "ab".repeat(32);

interface Offer {
  service: string;
  fields: { key: string; value: string }[];
  service_nonce: string;
}

interface Required {
  status: "approval_required";
  approval: string;
  match_code: string;
  shoephone?: Offer;
}

interface World {
  f: Fixture;
  b: Board;
  phone: SoftwareAuthenticator;
}

const cli = (as = ADMIN): CallContext => ({ handle: as, via: "cli" });

function b64u(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function hexToB64u(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return b64u(bytes);
}

function approverOf(phone: SoftwareAuthenticator, name = "phone") {
  const jwk = phone.publicJwk();
  return { name, credential_id: b64u(phone.credentialId), alg: -7, jwk: { kty: "EC", crv: "P-256", x: String(jwk.x), y: String(jwk.y) } };
}

/** A board that requires approval, whose admin has no passkey at all, and one pinned Shoephone phone. */
async function world(): Promise<World> {
  const f = makeBoard();
  for (const h of ["alice", "bob"]) f.addUser(h);
  const phone = await SoftwareAuthenticator.create("ES256", { backupEligible: false });
  const b = new Board({
    sql: f.sql,
    now: f.clock.now,
    sha256,
    approval: { required: true, shoephone: { origin: SHOEPHONE_ORIGIN, approvers: [approverOf(phone)] } },
  });
  return { f, b, phone };
}

function required(r: ActResult): Required {
  if (!r.ok) throw new Error(`refused: ${r.error.message}`);
  const v = r.value as Required;
  if (v.status !== "approval_required") throw new Error(`not an approval request: ${JSON.stringify(v)}`);
  return v;
}

/** What the phone signs for an offer: the statement Shoephone builds, with the daemon's nonce. */
function challengeOf(offer: Offer, nonce = DAEMON_NONCE): string {
  return hexToB64u(sha256(shoephoneStatement(offer.fields, offer.service_nonce, nonce)));
}

async function approve(
  w: World,
  asked: Required,
  o: { nonce?: string; challenge?: string; origin?: string; rpId?: string; userVerified?: boolean; phone?: SoftwareAuthenticator } = {},
) {
  const offer = asked.shoephone as Offer;
  const nonce = o.nonce ?? DAEMON_NONCE;
  const assertion = await (o.phone ?? w.phone).assert({
    challenge: o.challenge ?? challengeOf(offer, nonce),
    rpId: o.rpId ?? SHOEPHONE_RP,
    origin: o.origin ?? SHOEPHONE_ORIGIN,
    ...(o.userVerified !== undefined ? { userVerified: o.userVerified } : {}),
  });
  return w.b.approvalShoephone({ approval: asked.approval, nonce, assertion, source: SOURCE });
}

const why = (r: ActResult) => (r.ok ? "ok" : r.error.message);
const rowsOf = (f: Fixture, action: string) => f.auditRows().filter((r) => r.action === action);

describe("Shoephone approval", () => {
  it("offers the statement, and the phone's signature makes the change once, with no passkey anywhere", async () => {
    const w = await world();
    expect(Number(w.f.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM passkeys")?.n)).toBe(0);
    const asked = required(w.b.act(cli(), "admin_coordinator_grant", { handle: "alice" }));
    expect(asked.shoephone).toEqual({
      service: "bbs-5000",
      fields: [
        { key: "action", value: "admin_coordinator_grant" },
        { key: "handle", value: ADMIN },
        { key: "user", value: "alice" },
      ],
      service_nonce: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    const done = await approve(w, asked);
    expect(done).toMatchObject({ ok: true, value: { status: "approved", action: "admin_coordinator_grant", result: { handle: "alice", coordinator: true } } });
    expect(w.f.sql.one("SELECT is_coordinator FROM users WHERE handle = 'alice'")).toEqual({ is_coordinator: 1 });
    const row = rowsOf(w.f, "admin_coordinator_grant").at(-1);
    expect(row).toMatchObject({ actor: ADMIN, via: "cli", result: "ok" });
    expect(JSON.parse(String(row?.detail))).toMatchObject({ approval: expect.stringMatching(/^ap_/), passkey: "shoephone:phone" });
    // The status the CLI polls says approved; a replay is refused.
    expect(w.b.act(cli(), "approval_status", { approval: asked.approval })).toMatchObject({ ok: true, value: { status: "approved" } });
    expect((await approve(w, asked)).ok).toBe(false);
  });

  it("the redeem shape: the phone authorizes, and the repeated call answers the token", async () => {
    const w = await world();
    const asked = required(w.b.act(cli(), "admin_user_add", { handle: "newbie" }));
    expect(asked.shoephone?.fields.map((f) => f.key)).toEqual(["action", "handle", "user", "kind", "harness", "role"]);
    expect(asked.shoephone?.fields.find((f) => f.key === "harness")?.value).toBe("null");
    expect((await approve(w, asked)).ok).toBe(true);
    const r = w.b.act<{ token: string }>(cli(), "admin_user_add", { handle: "newbie", approval: asked.approval });
    expect(r).toMatchObject({ ok: true, value: { handle: "newbie", token: expect.stringMatching(/^bbs_/) } });
  });

  it("refuses a signature over anything but this request's statement", async () => {
    const w = await world();
    const asked = required(w.b.act(cli(), "admin_coordinator_grant", { handle: "alice" }));
    const offer = asked.shoephone as Offer;
    const other: Offer = { ...offer, fields: offer.fields.map((f) => (f.key === "user" ? { key: "user", value: "bob" } : f)) };
    const stranger = await SoftwareAuthenticator.create("ES256");
    const cases: [string, Parameters<typeof approve>[2]][] = [
      ["another statement", { challenge: challengeOf(other) }],
      ["a different daemon nonce than the one posted", { challenge: challengeOf(offer, "cd".repeat(32)) }],
      ["the board's own origin", { origin: "https://board.example" }],
      ["another relying party", { rpId: "evil.example" }],
      ["no user verification", { userVerified: false }],
      ["an unpinned key", { phone: stranger }],
    ];
    for (const [name, o] of cases) {
      const r = await approve(w, asked, o);
      expect(r.ok, name).toBe(false);
    }
    expect(w.f.sql.one("SELECT state FROM approvals")).toEqual({ state: "pending" });
    expect(w.f.sql.one("SELECT is_coordinator FROM users WHERE handle = 'alice'")).toEqual({ is_coordinator: 0 });
    // A malformed daemon nonce is refused before anything is checked.
    expect(why(await w.b.approvalShoephone({ approval: asked.approval, nonce: "x", assertion: {}, source: SOURCE }))).not.toBe("ok");
    expect((await approve(w, asked)).ok).toBe(true);
  });

  it("refuses a backup-eligible credential even when it is pinned", async () => {
    const w = await world();
    const asked = required(w.b.act(cli(), "admin_coordinator_grant", { handle: "alice" }));
    w.phone.backupEligible = true;
    expect((await approve(w, asked)).ok).toBe(false);
  });

  it("an agent cannot approve, and a request for someone else is not opened", async () => {
    const w = await world();
    const asked = required(w.b.act(cli(), "admin_coordinator_grant", { handle: "alice" }));
    expect((await w.b.approvalShoephone({ approval: "not-the-secret", nonce: DAEMON_NONCE, assertion: {}, source: SOURCE })).ok).toBe(false);
    expect((await approve(w, asked)).ok).toBe(true);
  });

  it("without Shoephone settings: no offer, and with no passkey the board still fails closed", async () => {
    const f = makeBoard();
    f.addUser("alice");
    const b = new Board({ sql: f.sql, now: f.clock.now, sha256, approval: { required: true } });
    const r = b.act(cli(), "admin_coordinator_grant", { handle: "alice" });
    expect(r.ok).toBe(false);
  });
});

describe("the statement", () => {
  it("matches Shoephone's shared vectors", () => {
    const doc = JSON.parse(readFileSync(new URL("./fixtures/shoephone-attest-vectors.json", import.meta.url), "utf8")) as {
      vectors: { service: string; fields: { key: string; value: string }[]; service_nonce: string; nonce: string; bytes_to_sign: string; challenge_sha256_hex: string }[];
    };
    const ours = doc.vectors.filter((v) => v.service === "bbs-5000");
    expect(ours.length).toBeGreaterThan(0);
    for (const v of ours) {
      expect(shoephoneStatement(v.fields, v.service_nonce, v.nonce)).toBe(v.bytes_to_sign);
      expect(sha256(v.bytes_to_sign)).toBe(v.challenge_sha256_hex);
    }
  });

  it("renders a scope as one safe line per key", () => {
    expect(shoephoneFields(JSON.stringify({ action: "a", flag: true, n: 3, none: null, empty: "", obj: { x: 1 } }))).toEqual([
      { key: "action", value: "a" },
      { key: "flag", value: "true" },
      { key: "n", value: "3" },
      { key: "none", value: "null" },
      { key: "empty", value: '""' },
      { key: "obj", value: '{"x":1}' },
    ]);
    expect(shoephoneFields(JSON.stringify({ role: "two\nlines ‮ here" }))).toEqual([{ key: "role", value: "two\\u{000A}lines \\u{202E} here" }]);
    expect(shoephoneFields(JSON.stringify({ Bad: "x" }))).toBeUndefined();
    expect(shoephoneFields(JSON.stringify({ nonce: "x" }))).toBeUndefined();
    expect(shoephoneFields(JSON.stringify({ role: "x".repeat(513) }))).toBeUndefined();
    expect(shoephoneFields(JSON.stringify({}))).toBeUndefined();
  });

  it("reads only usable settings", async () => {
    const phone = await SoftwareAuthenticator.create("ES256");
    const good = approverOf(phone);
    expect(validShoephone({ origin: SHOEPHONE_ORIGIN, approvers: [good] })).toMatchObject({ rpId: SHOEPHONE_RP, approvers: [{ name: "phone" }] });
    expect(validShoephone({ origin: "http://approve.example", approvers: [good] })).toBeUndefined();
    expect(validShoephone({ origin: "https://approve.example/path", approvers: [good] })).toBeUndefined();
    expect(validShoephone({ origin: SHOEPHONE_ORIGIN, approvers: [{ ...good, alg: -257 }] })).toBeUndefined();
    expect(validShoephone({ origin: SHOEPHONE_ORIGIN, approvers: [] })).toBeUndefined();
    expect(validShoephone(undefined)).toBeUndefined();
  });
});
