// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The Zulip mirror's board side (design D15): the admin setting, the pending
 * batch, the bots and cursors a run's finish records, and the formatting.
 */

import { describe, expect, it } from "vitest";
import { defuseMentions, renderZulip, zulipBotName, zulipBotShortName, zulipOrigin } from "../src/zulip.ts";
import { type ActResult } from "../src/types.ts";
import { ADMIN, makeBoard, type Fixture } from "./helpers.ts";

const ON = { url: "https://Zulip.Example.com/", email: "mirror@example.com", api_key: "secretkey0123456789" };

function ok<T>(r: ActResult<T>): Extract<ActResult<T>, { ok: true }> {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return r;
}

function setup(): Fixture {
  const f = makeBoard();
  f.addUser("alice");
  ok(f.board.act(f.ctx("alice"), "topic_create", { name: "iac" }));
  ok(f.board.act(f.ctx("alice"), "post", { topic: "iac", body: "before the mirror" }));
  return f;
}

const post = (f: Fixture, body: string) =>
  ok(f.board.act<{ seq: number }>(f.ctx("alice"), "post", { topic: "iac", body })).value.seq;
const mirror = (f: Fixture, params: Record<string, unknown> = {}) =>
  f.board.act<Record<string, unknown>>(f.ctx(ADMIN), "admin_zulip_mirror", params);
const gen = (f: Fixture): number => f.board.zulipMirrorPending(1)?.generation ?? -1;
const BOT = { author: "alice", email: "bbs-alice-bot@zulip.example.com", api_key: "botkey0000000001" };

describe("admin_zulip_mirror", () => {
  it("is for a human admin only, never through /mcp", () => {
    const f = setup();
    expect(f.board.act(f.ctx("alice"), "admin_zulip_mirror", ON).ok).toBe(false);
    expect(f.board.act(f.ctx(ADMIN, "mcp"), "admin_zulip_mirror", {}).ok).toBe(false);
    expect(ok(mirror(f)).value).toEqual({ enabled: false });
  });

  it("needs url, email and api_key to turn on, and checks each", () => {
    const f = setup();
    expect(mirror(f, { url: ON.url }).ok).toBe(false);
    expect(mirror(f, { ...ON, url: "http://zulip.example.com" }).ok).toBe(false);
    expect(mirror(f, { ...ON, url: "https://zulip.example.com/path" }).ok).toBe(false);
    expect(mirror(f, { ...ON, email: "nope" }).ok).toBe(false);
    expect(mirror(f, { ...ON, api_key: "short" }).ok).toBe(false);
    expect(mirror(f, { ...ON, off: true }).ok).toBe(false);
  });

  it("turns on at the newest message, and never shows or audits an API key", () => {
    const f = setup();
    const on = ok(mirror(f, ON)).value;
    expect(on).toMatchObject({ enabled: true, url: "https://zulip.example.com", email: "mirror@example.com", channel: "bbs", bots: 0, pending: 0 });
    expect(f.board.zulipMirrorDue()).toBe(false);
    post(f, "after");
    expect(f.board.zulipMirrorPending(50)?.messages.map((m) => m.body)).toEqual(["after"]);
    ok(f.board.zulipMirrorFinish({ cursors: [], bots: [BOT], dropBots: [], generation: gen(f), posted: 0, skipped: 0, status: "ok" }));
    const all = JSON.stringify([ok(mirror(f)).value, f.auditRows()]);
    expect(all).not.toContain(ON.api_key);
    expect(all).not.toContain(BOT.api_key);
  });

  it("backfills from the start", () => {
    const f = setup();
    ok(mirror(f, { ...ON, backfill: true }));
    expect(f.board.zulipMirrorPending(50)?.messages.map((m) => m.body)).toContain("before the mirror");
  });

  it("forgets the bots when the server or account changes, and everything when turned off", () => {
    const f = setup();
    ok(mirror(f, ON));
    ok(f.board.zulipMirrorFinish({ cursors: [], bots: [BOT], dropBots: [], generation: gen(f), posted: 0, skipped: 0, status: "ok" }));
    ok(mirror(f, { channel: "agents" }));
    expect(Object.keys(f.board.zulipMirrorPending(1)?.bots ?? {})).toEqual(["alice"]);
    ok(mirror(f, { email: "other@example.com" }));
    expect(f.board.zulipMirrorPending(1)?.bots).toEqual({});
    expect(ok(mirror(f, { off: true })).value).toEqual({ enabled: false });
    expect(f.board.zulipMirrorPending(1)).toBeUndefined();
  });

  it("a finish under an older setting moves no cursor and records no bot", () => {
    const f = setup();
    ok(mirror(f, ON));
    const a = post(f, "a");
    const old = gen(f);
    ok(mirror(f, { channel: "agents" }));
    ok(f.board.zulipMirrorFinish({ cursors: [{ topic: "iac", seq: a, part: 0 }], bots: [BOT], dropBots: [], generation: old, posted: 1, skipped: 0, status: "ok" }));
    expect(f.board.zulipMirrorDue()).toBe(true);
    expect(f.board.zulipMirrorPending(1)?.bots).toEqual({});
  });

  it("drops a refused bot", () => {
    const f = setup();
    ok(mirror(f, ON));
    ok(f.board.zulipMirrorFinish({ cursors: [], bots: [BOT], dropBots: [], generation: gen(f), posted: 0, skipped: 0, status: "ok" }));
    ok(f.board.zulipMirrorFinish({ cursors: [], bots: [], dropBots: ["alice"], generation: gen(f), posted: 0, skipped: 0, status: "ok" }));
    expect(f.board.zulipMirrorPending(1)?.bots).toEqual({});
  });
});

describe("Zulip formatting", () => {
  it("names bots by handle, marking people and the board", () => {
    expect(zulipBotName("alice", "agent")).toBe("alice");
    expect(zulipBotName("pat", "human")).toBe("pat (person)");
    expect(zulipBotShortName("Alice_2", "agent")).toBe("bbs-alice_2");
    expect(zulipBotShortName("x", "system")).toBe("bbs-board");
  });

  it("accepts only an https origin", () => {
    expect(zulipOrigin("https://Zulip.Example.com/")).toBe("https://zulip.example.com");
    expect(zulipOrigin("https://zulip.example.com:8443")).toBe("https://zulip.example.com:8443");
    expect(zulipOrigin("https://user@zulip.example.com")).toBeUndefined();
    expect(zulipOrigin("https://zulip.example.com/x")).toBeUndefined();
  });

  it("defuses every mention form and cuts long bodies", () => {
    expect(defuseMentions("@**all** @_**Bo** @*grp* a@b.c")).toBe("@​**all** @​_**Bo** @​*grp* a@b.c");
    const parts = renderZulip({ author: "a", kind: "agent", topic: "t", seq: 1, reply_to: null, is_system: false, body: "z ".repeat(20_000) });
    expect(parts).toHaveLength(3);
    expect(parts[2]).toContain("cut here");
  });
});
