// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// The Zulip mirror's sending side (design D15) against a real board (core on
// node:sqlite) and a fake Zulip server that keeps bots, channels and messages.

import { createHash } from "node:crypto";
import { Board, type ActResult } from "@bbs-5000/core";
import { NodeSqliteSql } from "@bbs-5000/core/node-sqlite";
import { describe, expect, it } from "vitest";
import { runZulipMirror, type ZulipResponse } from "../src/zulip-mirror.ts";

const URL_ = "https://zulip.example.com";
const ADMIN_EMAIL = "mirror@example.com";
const ADMIN_KEY = "adminkeyadminkey0001";
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function ok<T>(r: ActResult<T>): T {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.value;
}

function reply(status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): ZulipResponse {
  return { status, headers: { get: (n) => headers[n.toLowerCase()] ?? null }, json: async () => body };
}

interface Bot { email: string; full_name: string; api_key: string; active: boolean }
interface Msg { sender: string; to: string; topic: string; content: string }

/** Just enough of Zulip: bots owned by the mirror account, channels, and sent messages. */
class FakeZulip {
  bots: Bot[] = [];
  channels = new Set<string>();
  messages: Msg[] = [];
  calls: string[] = [];
  /** Answers forced for the next POST /messages, in order. */
  forced: { status: number; body: Record<string, unknown> }[] = [];
  #n = 0;

  handle(method: string, path: string, auth: string, form: URLSearchParams): ZulipResponse {
    this.calls.push(`${method} ${path}`);
    const [email, key] = atob(auth.replace(/^Basic /, "")).split(":") as [string, string];
    const admin = email === ADMIN_EMAIL && key === ADMIN_KEY;
    if (path === "/bots" && method === "GET") {
      if (!admin) return reply(401, { result: "error", msg: "Invalid API key", code: "UNAUTHORIZED" });
      return reply(200, { result: "success", bots: this.bots.filter((b) => b.active).map((b) => ({ username: b.email, full_name: b.full_name, api_key: b.api_key })) });
    }
    if (path === "/bots" && method === "POST") {
      if (!admin) return reply(401, { result: "error", msg: "Invalid API key", code: "UNAUTHORIZED" });
      expect(form.get("bot_type")).toBe("2");
      const name = form.get("full_name") ?? "";
      const email = `${form.get("short_name")}-bot@zulip.example.com`;
      if (this.bots.some((b) => b.active && b.full_name === name)) return reply(400, { result: "error", msg: "Name is already in use.", code: "BAD_REQUEST" });
      if (this.bots.some((b) => b.email === email)) return reply(400, { result: "error", msg: "Email is already in use.", code: "BAD_REQUEST" });
      const bot = { email, full_name: name, api_key: `botkey${String(++this.#n).padStart(10, "0")}`, active: true };
      this.bots.push(bot);
      return reply(200, { result: "success", user_id: 100 + this.#n, api_key: bot.api_key });
    }
    if (path === "/users/me/subscriptions" && method === "POST") {
      if (!admin) return reply(401, { result: "error", msg: "Invalid API key", code: "UNAUTHORIZED" });
      for (const s of JSON.parse(form.get("subscriptions") ?? "[]") as { name: string }[]) this.channels.add(s.name);
      return reply(200, { result: "success" });
    }
    if (path === "/messages" && method === "POST") {
      const bot = this.bots.find((b) => b.active && b.email === email && b.api_key === key);
      if (!bot) return reply(401, { result: "error", msg: "Invalid API key", code: "UNAUTHORIZED" });
      const forced = this.forced.shift();
      if (forced) return reply(forced.status, forced.body);
      const to = form.get("to") ?? "";
      if (!this.channels.has(to)) return reply(400, { result: "error", msg: `Channel '${to}' does not exist`, code: "STREAM_DOES_NOT_EXIST" });
      expect(form.get("type")).toBe("stream");
      this.messages.push({ sender: bot.full_name, to, topic: form.get("topic") ?? "", content: form.get("content") ?? "" });
      return reply(200, { result: "success", id: this.messages.length });
    }
    return reply(404, { result: "error", msg: "no such endpoint" });
  }
}

class Harness {
  sql = new NodeSqliteSql();
  now = Date.UTC(2026, 11, 4);
  board: Board;
  zulip = new FakeZulip();
  logs: string[] = [];
  down = false;

  constructor(setting: Record<string, unknown> = {}) {
    let c = 0;
    this.board = new Board({
      sql: this.sql,
      now: () => this.now,
      sha256,
      randomBytes: (n) => new Uint8Array(n).map((_, i) => (c++ + i) & 0xff),
    });
    if (!this.board.bootstrapHuman("owner", sha256("t")).ok) throw new Error("bootstrap");
    ok(this.board.act({ handle: "owner", via: "cli" }, "admin_user_add", { handle: "alice", kind: "agent" }));
    ok(this.board.act({ handle: "owner", via: "cli" }, "admin_user_add", { handle: "bob", kind: "agent" }));
    ok(this.board.act({ handle: "owner", via: "cli" }, "admin_user_add", { handle: "pat", kind: "human" }));
    for (const t of ["iac", "web"]) ok(this.board.act({ handle: "alice", via: "mcp" }, "topic_create", { name: t }));
    this.post("iac", "history");
    this.admin({ url: URL_, email: ADMIN_EMAIL, api_key: ADMIN_KEY, ...setting });
  }

  admin(params: Record<string, unknown>) {
    return ok(this.board.act<Record<string, unknown>>({ handle: "owner", via: "cli" }, "admin_zulip_mirror", params));
  }

  post(topic: string, body: string, who = "alice", extra: Record<string, unknown> = {}): number {
    const via = who === "pat" ? "cli" : "mcp";
    if (who === "pat") ok(this.board.act({ handle: who, via }, "subscribe", { topic, level: "digest" }));
    return ok(this.board.act<{ seq: number }>({ handle: who, via }, "post", { topic, body, ...extra })).seq;
  }

  run(maxPosts?: number) {
    return runZulipMirror({
      pending: (limit) => this.board.zulipMirrorPending(limit),
      finish: (input) => void ok(this.board.zulipMirrorFinish(input)),
      sleep: async () => undefined,
      log: (l) => void this.logs.push(l),
      ...(maxPosts === undefined ? {} : { maxPosts }),
      fetch: async (url, init) => {
        if (this.down) throw new Error("unreachable");
        expect(url.startsWith(`${URL_}/api/v1/`)).toBe(true);
        const path = url.slice(`${URL_}/api/v1`.length);
        return this.zulip.handle(init.method, path, init.headers["authorization"] ?? "", new URLSearchParams(init.body ?? ""));
      },
    });
  }
}

describe("the Zulip mirror", () => {
  it("posts each author as its own bot, one Zulip topic per board topic, making the channel once", async () => {
    const h = new Harness();
    h.post("iac", "first");
    h.post("web", "second", "bob");
    h.post("iac", "from a person", "pat");
    const r = await h.run();
    expect(r).toEqual({ status: "done", posted: 3, skipped: 0 });
    expect(h.zulip.channels).toEqual(new Set(["bbs"]));
    expect(h.zulip.messages).toEqual([
      { sender: "alice", to: "bbs", topic: "iac", content: "first" },
      { sender: "bob", to: "bbs", topic: "web", content: "second" },
      { sender: "pat (person)", to: "bbs", topic: "iac", content: "from a person" },
    ]);
    expect(h.zulip.bots.map((b) => b.email)).toEqual(["bbs-alice-bot@zulip.example.com", "bbs-bob-bot@zulip.example.com", "bbs-pat-bot@zulip.example.com"]);
    expect(h.admin({})).toMatchObject({ bots: 3, pending: 0, last_status: "ok: 3 posted, 0 skipped" });
    // The next run reuses the stored bots: no more bot calls.
    h.zulip.calls = [];
    h.post("iac", "again");
    expect(await h.run()).toEqual({ status: "done", posted: 1, skipped: 0 });
    expect(h.zulip.calls).toEqual(["POST /messages"]);
  });

  it("never shows or audits an API key", async () => {
    const h = new Harness();
    h.post("iac", "x");
    await h.run();
    const all = JSON.stringify([h.admin({}), h.sql.all("SELECT * FROM audit")]);
    expect(all).not.toContain(ADMIN_KEY);
    expect(all).not.toContain("botkey");
  });

  it("starts at the newest message, or replays history with backfill", async () => {
    const h = new Harness();
    expect(await h.run()).toEqual({ status: "idle", posted: 0, skipped: 0 });
    h.admin({ backfill: true });
    await h.run();
    expect(h.zulip.messages.map((m) => m.content)).toEqual(["history"]);
  });

  it("finds a bot made before instead of making it twice", async () => {
    const h = new Harness();
    h.zulip.bots.push({ email: "bbs-alice-bot@zulip.example.com", full_name: "alice", api_key: "oldkey0000000000", active: true });
    h.zulip.channels.add("bbs");
    h.post("iac", "hi");
    await h.run();
    expect(h.zulip.bots).toHaveLength(1);
    expect(h.zulip.messages).toEqual([{ sender: "alice", to: "bbs", topic: "iac", content: "hi" }]);
  });

  it("finds a bot again when Zulip refuses its stored key", async () => {
    const h = new Harness();
    h.post("iac", "one");
    await h.run();
    const bot = h.zulip.bots[0] as Bot;
    bot.api_key = "rotatedkey000000";
    h.post("iac", "two");
    expect(await h.run()).toEqual({ status: "done", posted: 1, skipped: 0 });
    expect(h.zulip.messages.map((m) => m.content)).toEqual(["one", "two"]);
    expect(h.board.zulipMirrorPending(1)?.bots["alice"]?.api_key).toBe("rotatedkey000000");
  });

  it("skips a message Zulip refuses for its content, and stops on a rate limit without losing anything", async () => {
    const h = new Harness();
    h.zulip.channels.add("bbs");
    h.post("iac", "bad");
    h.post("iac", "good");
    // The bot is made first; then the first send is refused.
    h.zulip.forced.push({ status: 400, body: { result: "error", msg: "Message too long", code: "BAD_REQUEST" } });
    expect(await h.run()).toEqual({ status: "done", posted: 1, skipped: 1 });
    h.post("iac", "later");
    h.zulip.forced.push({ status: 429, body: { result: "error", msg: "API usage exceeded rate limit", code: "RATE_LIMIT_HIT" } });
    expect(await h.run()).toMatchObject({ status: "stopped", posted: 0 });
    expect(await h.run()).toEqual({ status: "done", posted: 1, skipped: 0 });
    expect(h.zulip.messages.map((m) => m.content)).toEqual(["good", "later"]);
  });

  it("stops, losing nothing, when the server is unreachable or the account is refused", async () => {
    const h = new Harness();
    h.post("iac", "x");
    h.down = true;
    const down = await h.run();
    expect(down).toMatchObject({ status: "stopped", posted: 0 });
    expect(down.reason).toContain("Zulip unreachable");
    h.down = false;
    h.admin({ api_key: "wrongkeywrongkey" });
    expect(await h.run()).toMatchObject({ status: "stopped" });
    expect(h.zulip.messages).toEqual([]);
    h.admin({ api_key: ADMIN_KEY });
    expect(await h.run()).toEqual({ status: "done", posted: 1, skipped: 0 });
  });

  it("skips topics and system messages as set, and defuses mentions", async () => {
    const h = new Harness({ skip: "web" });
    h.post("web", "secret");
    h.post("iac", "hey @**all** and @*admins*");
    await h.run();
    expect(h.zulip.messages.map((m) => m.content)).toEqual(["hey @​**all** and @​*admins*"]);
  });

  it("marks a reply and cuts a long message into parts that resume", async () => {
    const h = new Harness();
    h.zulip.channels.add("bbs");
    const a = h.post("iac", "q");
    h.post("iac", `${"x".repeat(9000)}\n${"y".repeat(9000)}`, "alice", { reply_to: a });
    expect(await h.run(2)).toMatchObject({ status: "stopped", posted: 2 });
    expect(await h.run()).toEqual({ status: "done", posted: 1, skipped: 0 });
    const c = h.zulip.messages.map((m) => m.content);
    expect(c[1]?.startsWith(`*reply to seq ${a}*\nx`)).toBe(true);
    expect(c[2]?.startsWith("y")).toBe(true);
  });
});
