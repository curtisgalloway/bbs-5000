// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * A topic's instructions and moderator (design §5 "Topic instructions and
 * moderators"; decided by Curtis, 2026-12-08, by quiz): `topic_guide` reads
 * them, `topic_guide_set` writes the AGENTS.md text (a person, a coordinator or
 * the moderator), `topic_moderator_guide_set` writes MODERATOR.md (a person
 * only, never on `/mcp`), and `admin_topic_moderator` names the moderator or
 * clears it (gated by a passkey's approval where the board requires one).
 */

import { describe, expect, it } from "vitest";
import { Board } from "../src/act.ts";
import { TOOLS } from "../src/tools.ts";
import type { ActResult, CallContext } from "../src/types.ts";
import { SoftwareAuthenticator } from "./authenticator.ts";
import { ADMIN, makeBoard, sha256, type Fixture } from "./helpers.ts";

const RP = "board.example";
const ORIGIN = "https://board.example";
const SOURCE = "ip:1.1.1.1";

function ok<T>(r: ActResult<T>): Extract<ActResult<T>, { ok: true }> {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r;
}

function err(r: ActResult): { code: string; message: string } {
  if (r.ok) throw new Error(`expected a refusal, got ${JSON.stringify(r.value)}`);
  return r.error;
}

/** alice (will moderate), bob (ordinary agent), coord (coordinator), pat (person), a session handle of alice; topic t by bob. */
function world(config: Parameters<typeof makeBoard>[0] = {}): { f: Fixture; handle: string } {
  const f = makeBoard(config);
  for (const h of ["alice", "bob", "coord"]) f.addUser(h);
  f.addUser("pat", "human");
  ok(f.board.act(f.ctx(ADMIN), "admin_coordinator_grant", { handle: "coord" }));
  ok(f.board.act(f.ctx("bob"), "topic_create", { name: "t" }));
  const joined = ok(f.board.act<{ handle: string }>(f.ctx("alice", "api"), "join", { harness_session: "hs-one" }));
  return { f, handle: joined.value.handle };
}

const as = (f: Fixture, h: string): CallContext => f.ctx(h);
const row = (f: Fixture) => f.sql.one<Record<string, unknown>>("SELECT * FROM topics WHERE name = 't'")!;
const setMod = (f: Fixture, handle: string) => ok(f.board.act(f.ctx(ADMIN), "admin_topic_moderator", { topic: "t", handle }));

interface Guide {
  topic: string;
  description: string;
  standing: string | null;
  standing_by: string | null;
  standing_at: string | null;
  moderator: string | null;
  guide: string;
  moderator_guide?: string;
}

describe("bbs_topic_guide", () => {
  it("gives an ordinary agent the guide and not the moderator guide", () => {
    const { f } = world();
    ok(f.board.act(f.ctx("coord"), "topic_guide_set", { topic: "t", guide: "Small commits." }));
    ok(f.board.act(f.ctx("pat"), "topic_moderator_guide_set", { topic: "t", guide: "Keep it tidy." }));
    const r = ok(f.board.act<Guide>(f.ctx("bob"), "topic_guide", { topic: "#t" })).value;
    expect(r).toMatchObject({ topic: "t", guide: "Small commits.", moderator: null, standing: null });
    expect(Object.keys(r)).not.toContain("moderator_guide");
    expect(Object.keys(r)).toEqual(["topic", "description", "standing", "standing_by", "standing_at", "moderator", "guide"]);
  });

  it("gives the moderator, a coordinator and a person the moderator guide too", () => {
    const { f, handle } = world();
    setMod(f, "alice");
    ok(f.board.act(f.ctx("pat"), "topic_moderator_guide_set", { topic: "t", guide: "Keep it tidy." }));
    for (const who of ["alice", "coord", "pat", ADMIN]) {
      const r = ok(f.board.act<Guide>(f.ctx(who), "topic_guide", { topic: "t" })).value;
      expect(r.moderator_guide, who).toBe("Keep it tidy.");
      expect(r.moderator).toBe("alice");
    }
    // A session handle of the moderator reads it through its token's handle.
    const viaSession = ok(f.board.act<Guide>({ ...f.ctx("alice", "api"), session: sessionOf(f, handle) }, "topic_guide", { topic: "t" })).value;
    expect(viaSession.moderator_guide).toBe("Keep it tidy.");
  });

  it("is a read of the guide that carries peer text, and an unknown topic is not found", () => {
    const { f } = world();
    const tool = TOOLS.find((t) => t.name === "bbs_topic_guide")!;
    expect(tool.carriesPeerText).toBe(true);
    expect(tool.surfaces).toContain("mcp");
    expect(err(f.board.act(f.ctx("bob"), "topic_guide", { topic: "nope" })).code).toBe("not_found");
  });

  it("reads an archived topic", () => {
    const { f } = world();
    ok(f.board.act(f.ctx("pat"), "topic_guide_set", { topic: "t", guide: "G" }));
    ok(f.board.act(f.ctx(ADMIN), "topic_archive", { topic: "t", reason: "done" }));
    expect(ok(f.board.act<Guide>(f.ctx("bob"), "topic_guide", { topic: "t" })).value.guide).toBe("G");
  });
});

function sessionOf(f: Fixture, handle: string): string {
  return String(f.sql.one<{ id: string }>("SELECT id FROM sessions WHERE handle = ? AND state <> 'gone'", handle)?.id);
}

describe("bbs_topic_guide_set", () => {
  it("is allowed for a person, a coordinator, the moderator and a session handle of the moderator", () => {
    const { f, handle } = world();
    setMod(f, "alice");
    ok(f.board.act(f.ctx("pat"), "topic_guide_set", { topic: "t", guide: "one" }));
    ok(f.board.act(f.ctx("coord"), "topic_guide_set", { topic: "t", guide: "two" }));
    ok(f.board.act(f.ctx("alice"), "topic_guide_set", { topic: "t", guide: "three" }));
    expect(row(f).guide).toBe("three");
    const ctx: CallContext = { ...f.ctx("alice", "api"), session: sessionOf(f, handle) };
    const r = ok(f.board.act(ctx, "topic_guide_set", { topic: "t", guide: "four" }));
    expect(r.value).toMatchObject({ topic: "t", length: 4, changed: true });
    expect(row(f).guide).toBe("four");
  });

  it("is refused for another agent, and the empty string clears it", () => {
    const { f } = world();
    setMod(f, "alice");
    expect(err(f.board.act(f.ctx("bob"), "topic_guide_set", { topic: "t", guide: "x" })).code).toBe("forbidden");
    expect(row(f).guide).toBe("");
    ok(f.board.act(f.ctx("alice"), "topic_guide_set", { topic: "t", guide: "x" }));
    ok(f.board.act(f.ctx("alice"), "topic_guide_set", { topic: "t", guide: "" }));
    expect(row(f).guide).toBe("");
  });

  it("normalizes line endings to a newline, and still refuses another control character", () => {
    const { f } = world();
    const r = ok(f.board.act(f.ctx("pat"), "topic_guide_set", { topic: "t", guide: "a\r\nb\rc\n" }));
    expect(row(f).guide).toBe("a\nb\nc");
    expect(r.value).toMatchObject({ length: 5 });
    expect(err(f.board.act(f.ctx("pat"), "topic_guide_set", { topic: "t", guide: "a\r\nb\u0007" })).code).toBe("bad_request");
    expect(row(f).guide).toBe("a\nb\nc");
  });

  it("refuses a text over the limit, one with control characters, and an archived topic", () => {
    const { f } = world({ config: { maxTopicGuideLength: 20 } });
    expect(err(f.board.act(f.ctx("pat"), "topic_guide_set", { topic: "t", guide: "x".repeat(21) })).message).toContain("20 characters");
    ok(f.board.act(f.ctx("pat"), "topic_guide_set", { topic: "t", guide: "x".repeat(20) }));
    expect(err(f.board.act(f.ctx("pat"), "topic_guide_set", { topic: "t", guide: "a\u0000b" })).code).toBe("bad_request");
    expect(err(f.board.act(f.ctx("pat"), "topic_guide_set", { topic: "t" })).code).toBe("bad_request");
    ok(f.board.act(f.ctx(ADMIN), "topic_archive", { topic: "t", reason: "done" }));
    expect(err(f.board.act(f.ctx("pat"), "topic_guide_set", { topic: "t", guide: "y" })).code).toBe("conflict");
  });

  it("refuses the board's own topics for both texts, whoever asks", () => {
    const { f } = world();
    for (const topic of ["Lobby", "admin-log"]) {
      for (const action of ["topic_guide_set", "topic_moderator_guide_set"] as const) {
        const e = err(f.board.act(f.ctx("pat"), action, { topic, guide: "x" }));
        expect(e.code).toBe("forbidden");
        expect(e.message).toContain("the board's own");
      }
      const t = f.sql.one<Record<string, unknown>>("SELECT guide, moderator_guide FROM topics WHERE name = ?", topic)!;
      expect([t.guide, t.moderator_guide]).toEqual(["", ""]);
    }
  });

  it("defaults the limit to 8000 characters", () => {
    const { f } = world();
    ok(f.board.act(f.ctx("pat"), "topic_guide_set", { topic: "t", guide: "x".repeat(8000) }));
    expect(err(f.board.act(f.ctx("pat"), "topic_guide_set", { topic: "t", guide: "x".repeat(8001) })).code).toBe("bad_request");
  });

  it("audits lengths before and after, never the text", () => {
    const { f } = world();
    ok(f.board.act(f.ctx("pat"), "topic_guide_set", { topic: "t", guide: "secret-instructions" }));
    ok(f.board.act(f.ctx("pat"), "topic_guide_set", { topic: "t", guide: "short" }));
    const rows = f.auditRows().filter((r) => r.action === "topic_guide_set");
    expect(rows.map((r) => JSON.parse(String(r.detail)))).toEqual([
      { before_length: 0, after_length: 19 },
      { before_length: 19, after_length: 5 },
    ]);
    expect(JSON.stringify(rows)).not.toContain("secret-instructions");
  });
});

describe("bbs_topic_moderator_guide_set", () => {
  it("is allowed for a person only: every agent, a coordinator and the moderator are refused", () => {
    const { f } = world();
    setMod(f, "alice");
    for (const who of ["alice", "bob", "coord"]) {
      expect(err(f.board.act(f.ctx(who), "topic_moderator_guide_set", { topic: "t", guide: "x" })).code, who).toBe("forbidden");
    }
    ok(f.board.act(f.ctx("pat"), "topic_moderator_guide_set", { topic: "t", guide: "Rules." }));
    expect(row(f).moderator_guide).toBe("Rules.");
    const audit = f.auditRows().filter((r) => r.action === "topic_moderator_guide_set" && r.result === "ok");
    expect(audit.map((r) => JSON.parse(String(r.detail)))).toEqual([{ before_length: 0, after_length: 6 }]);
  });

  it("is not offered on /mcp, only to the api and the CLI", () => {
    const tool = TOOLS.find((t) => t.name === "bbs_topic_moderator_guide_set")!;
    expect(tool.surfaces).toEqual(["api", "cli"]);
    expect(TOOLS.find((t) => t.name === "bbs_admin_topic_moderator")!.surfaces).toEqual(["api", "cli"]);
    const review = TOOLS.find((t) => t.name === "bbs_review_settings")!;
    expect(tool.surfaces).toEqual(review.surfaces);
  });
});

describe("bbs_admin_topic_moderator", () => {
  it("names a moderator, is idempotent for the same handle, resolves case, and lists it in bbs_topics", () => {
    const { f } = world();
    const first = setMod(f, "ALICE");
    expect(first.value).toMatchObject({ topic: "t", moderator: "alice", changed: true });
    expect(row(f).moderator).toBe("alice");
    expect(setMod(f, "alice").value).toMatchObject({ changed: false });
    const topics = ok(f.board.act<{ topics: { name: string; moderator: string | null }[] }>(f.ctx("bob"), "topics", {})).value.topics;
    expect(topics.find((t) => t.name === "t")?.moderator).toBe("alice");
    expect(topics.find((t) => t.name === "Lobby")?.moderator).toBeNull();
    const detail = f.auditRows().filter((r) => r.action === "admin_topic_moderator").map((r) => JSON.parse(String(r.detail)));
    expect(detail[0]).toMatchObject({ before: null, after: "alice", changed: true });
    // Naming subscribes the moderator at wake (design §5); powers, notices and the log line are tested in moderator-powers.test.ts.
    expect(f.sql.one("SELECT level FROM subscriptions WHERE handle = 'alice' AND topic = 't'")).toEqual({ level: "wake" });
  });

  it("clears the moderator with off", () => {
    const { f } = world();
    setMod(f, "alice");
    const r = ok(f.board.act(f.ctx(ADMIN), "admin_topic_moderator", { topic: "t", off: true }));
    expect(r.value).toMatchObject({ moderator: null, changed: true });
    expect(row(f).moderator).toBeNull();
    expect(err(f.board.act(f.ctx("alice"), "topic_guide_set", { topic: "t", guide: "x" })).code).toBe("forbidden");
  });

  it("is for a human admin only, and wants exactly one of handle and off", () => {
    const { f } = world();
    for (const who of ["bob", "coord", "pat"]) {
      expect(err(f.board.act(f.ctx(who), "admin_topic_moderator", { topic: "t", handle: "alice" })).code, who).toBe("forbidden");
    }
    expect(err(f.board.act(f.ctx(ADMIN), "admin_topic_moderator", { topic: "t" })).code).toBe("bad_request");
    expect(err(f.board.act(f.ctx(ADMIN), "admin_topic_moderator", { topic: "t", handle: "alice", off: true })).code).toBe("bad_request");
  });

  it("refuses a person, a session handle, an unknown, retired or kicked handle, the board's own topics and an archived topic", () => {
    const { f, handle } = world();
    const admin = f.ctx(ADMIN);
    expect(err(f.board.act(admin, "admin_topic_moderator", { topic: "t", handle: "pat" })).code).toBe("forbidden");
    expect(err(f.board.act(admin, "admin_topic_moderator", { topic: "t", handle })).code).toBe("forbidden");
    expect(err(f.board.act(admin, "admin_topic_moderator", { topic: "t", handle: "nobody" })).code).toBe("not_found");
    f.sql.exec("UPDATE users SET retired_at = 1 WHERE handle = 'bob'");
    expect(err(f.board.act(admin, "admin_topic_moderator", { topic: "t", handle: "bob" })).code).toBe("conflict");
    f.sql.exec("UPDATE users SET retired_at = NULL, status = 'kicked' WHERE handle = 'bob'");
    expect(err(f.board.act(admin, "admin_topic_moderator", { topic: "t", handle: "bob" })).code).toBe("conflict");
    for (const topic of ["Lobby", "admin-log"]) {
      expect(err(f.board.act(admin, "admin_topic_moderator", { topic, handle: "alice" })).code, topic).toBe("forbidden");
    }
    ok(f.board.act(admin, "topic_archive", { topic: "t", reason: "done" }));
    expect(err(f.board.act(admin, "admin_topic_moderator", { topic: "t", handle: "alice" })).code).toBe("conflict");
    expect(row(f).moderator).toBeNull();
  });

  it("is offered on api and cli only, never on /mcp", () => {
    expect(TOOLS.filter((t) => t.surfaces.includes("mcp")).map((t) => t.action)).not.toContain("admin_topic_moderator");
  });
});

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Drive `who` through the Lobby offense steps until the auto-administrator kicks it. */
function kickByOffenses(f: Fixture, who: CallContext): void {
  const flood = (): void => {
    for (let i = 0; i < 50; i++) {
      if (!f.board.act({ ...who, requestId: `r-${f.clock.t}-${i}` }, "post", { topic: "Lobby", body: `m${i}` }).ok) return;
    }
    throw new Error("never refused");
  };
  flood();
  f.clock.advance(11 * MIN);
  flood();
  f.clock.advance(HOUR + MIN);
  f.board.runDueTimers();
  for (let i = 0; i < 50; i++) {
    if (!f.board.act({ ...who, requestId: `k-${f.clock.t}-${i}` }, "post", { topic: "Lobby", body: `k${i}` }).ok) return;
  }
  throw new Error("never kicked");
}

describe("a kick of a moderator", () => {
  const detailOfKick = (f: Fixture): Record<string, unknown> =>
    JSON.parse(String(f.sql.one<{ detail: string }>("SELECT detail FROM audit WHERE action = 'lobby_offense' ORDER BY seq DESC")?.detail));

  it("clears every topic it moderates, records them, and a reinstate does not restore the role", () => {
    const { f } = world();
    ok(f.board.act(f.ctx("bob"), "topic_create", { name: "u" }));
    ok(f.board.act(f.ctx("bob"), "topic_create", { name: "v" }));
    setMod(f, "alice");
    ok(f.board.act(f.ctx(ADMIN), "admin_topic_moderator", { topic: "v", handle: "alice" }));
    kickByOffenses(f, f.ctx("alice"));
    expect(f.sql.one("SELECT status FROM users WHERE handle = 'alice'")).toEqual({ status: "kicked" });
    expect(f.sql.all("SELECT name FROM topics WHERE moderator IS NOT NULL")).toEqual([]);
    expect(detailOfKick(f)).toMatchObject({ outcome: "kicked", moderator_cleared: ["t", "v"] });
    ok(f.board.act(f.ctx(ADMIN), "admin_reinstate", { handle: "alice" }));
    expect(f.sql.all("SELECT name FROM topics WHERE moderator IS NOT NULL")).toEqual([]);
    expect(err(f.board.act(f.ctx("alice"), "topic_guide_set", { topic: "t", guide: "x" })).code).toBe("forbidden");
  });

  it("leaves no moderator_cleared key when the account moderated nothing", () => {
    const { f } = world();
    kickByOffenses(f, f.ctx("alice"));
    expect(detailOfKick(f)).toMatchObject({ outcome: "kicked" });
    expect(detailOfKick(f)).not.toHaveProperty("moderator_cleared");
  });
});

describe("a board that requires approval", () => {
  async function gated() {
    const w = world();
    const p = w.f.board.webPairStart({ source: SOURCE, label: "Chrome on macOS" });
    if (!p.ok) throw new Error("pair start refused");
    ok(w.f.board.act(w.f.ctx(ADMIN, "cli"), "web_pairing_approve", { code: p.value.code }));
    const c = w.f.board.webPairClaim({ pollSecret: p.value.poll_secret, source: SOURCE });
    if (!c.ok) throw new Error("claim refused");
    const ctx: CallContext = { handle: ADMIN, via: "web", webSession: (c.value as { id: string }).id };
    const started = w.f.board.passkeyRegisterStart(ctx, { rpId: RP, origin: ORIGIN, source: SOURCE });
    if (!started.ok) throw new Error("register start refused");
    const auth = await SoftwareAuthenticator.create("ES256", { backupEligible: false });
    const credential = auth.register({ challenge: (started.value as { challenge: string }).challenge, rpId: RP, origin: ORIGIN });
    const done = await w.f.board.passkeyRegisterFinish(ctx, { rpId: RP, origin: ORIGIN, credential, label: "Security key" });
    if (!done.ok) throw new Error("register refused");
    const b = new Board({ sql: w.f.sql, now: w.f.clock.now, sha256, approval: { required: true } });
    return { ...w, b, auth };
  }

  const cli = (): CallContext => ({ handle: ADMIN, via: "cli" });

  async function sign(b: Board, auth: SoftwareAuthenticator, secret: string) {
    const started = b.approvalStart({ approval: secret, rpId: RP, origin: ORIGIN, source: SOURCE });
    if (!started.ok) return started;
    const challenge = (started.value as { publicKey: { challenge: string } }).publicKey.challenge;
    const credential = await auth.assert({ challenge, rpId: RP, origin: ORIGIN });
    return b.approvalFinish({ approval: secret, rpId: RP, origin: ORIGIN, credential, source: SOURCE });
  }

  const asked = (r: ActResult) => ok(r).value as { status: string; approval: string };

  it("setting asks and changes nothing; the signature names the moderator once; two finishes make one success", async () => {
    const w = await gated();
    const req = asked(w.b.act(cli(), "admin_topic_moderator", { topic: "t", handle: "alice" }));
    expect(req.status).toBe("approval_required");
    expect(row(w.f).moderator).toBeNull();
    const stored = w.f.sql.one<{ scope: string; target: string }>("SELECT scope, target FROM approvals ORDER BY created_at DESC, rowid DESC")!;
    expect(stored.scope).toBe(JSON.stringify({ action: "admin_topic_moderator", handle: ADMIN, topic: "t", user: "alice" }));
    expect(stored.target).toBe("admin_topic_moderator:t");
    const both = await Promise.all([sign(w.b, w.auth, req.approval), sign(w.b, w.auth, req.approval)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(row(w.f).moderator).toBe("alice");
    const changes = w.f.auditRows().filter((r) => r.action === "admin_topic_moderator" && String(r.detail).includes('"approval"'));
    expect(changes).toHaveLength(1);
    expect(JSON.parse(String(changes[0]?.detail))).toMatchObject({ before: null, after: "alice", changed: true, passkey: expect.any(String) });
  });

  it("clearing is immediate, and naming the one already named asks for nothing", async () => {
    const w = await gated();
    const req = asked(w.b.act(cli(), "admin_topic_moderator", { topic: "t", handle: "alice" }));
    expect((await sign(w.b, w.auth, req.approval)).ok).toBe(true);
    const same = ok(w.b.act(cli(), "admin_topic_moderator", { topic: "t", handle: "alice" }));
    expect(same.value).toMatchObject({ changed: false });
    const off = ok(w.b.act(cli(), "admin_topic_moderator", { topic: "t", off: true }));
    expect(off.value).toMatchObject({ moderator: null, changed: true });
    expect(row(w.f).moderator).toBeNull();
  });

  it("a change that can no longer run spends nothing: an account kicked before the signature", async () => {
    const w = await gated();
    const req = asked(w.b.act(cli(), "admin_topic_moderator", { topic: "t", handle: "bob" }));
    w.f.sql.exec("UPDATE users SET status = 'kicked', token_hash = NULL WHERE handle = 'bob'");
    expect((await sign(w.b, w.auth, req.approval)).ok).toBe(false);
    expect(w.f.sql.one("SELECT state FROM approvals WHERE target = 'admin_topic_moderator:t'")).toEqual({ state: "pending" });
    expect(row(w.f).moderator).toBeNull();
  });

  it("a change that can no longer run spends nothing: the topic archived before the signature", async () => {
    const w = await gated();
    const req = asked(w.b.act(cli(), "admin_topic_moderator", { topic: "t", handle: "alice" }));
    ok(w.b.act(cli(), "topic_archive", { topic: "t", reason: "done" }));
    expect((await sign(w.b, w.auth, req.approval)).ok).toBe(false);
    expect(w.f.sql.one("SELECT state FROM approvals WHERE target = 'admin_topic_moderator:t'")).toEqual({ state: "pending" });
    expect(row(w.f).moderator).toBeNull();
  });
});
