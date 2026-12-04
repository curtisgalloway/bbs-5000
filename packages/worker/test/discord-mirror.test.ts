// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// The Discord mirror's sending side (design D14) against a real board (core
// on node:sqlite) and a fake Discord webhook.

import { createHash } from "node:crypto";
import { Board, type ActResult } from "@bbs-5000/core";
import { NodeSqliteSql } from "@bbs-5000/core/node-sqlite";
import { describe, expect, it } from "vitest";
import { runDiscordMirror, type DiscordResponse } from "../src/discord-mirror.ts";

const HOOK = "https://discord.com/api/webhooks/1/tok";
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function ok<T>(r: ActResult<T>): T {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.value;
}

interface Sent {
  url: string;
  body: Record<string, unknown>;
}

class Harness {
  sql = new NodeSqliteSql();
  now = Date.UTC(2026, 11, 4);
  board: Board;
  sent: Sent[] = [];
  /** Discord's answers to the next posts, in order; then 200. */
  discord: { status: number; body?: Record<string, unknown>; headers?: Record<string, string> }[] = [];
  nextThread = 9000;
  slept: number[] = [];
  logs: string[] = [];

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
    ok(this.board.act({ handle: "owner", via: "cli" }, "admin_user_add", { handle: "pat", kind: "human" }));
    for (const t of ["iac", "web"]) ok(this.board.act({ handle: "alice", via: "mcp" }, "topic_create", { name: t }));
    this.post("iac", "history");
    ok(this.board.act({ handle: "owner", via: "cli" }, "admin_discord_mirror", { webhook: HOOK, ...setting }));
  }

  post(topic: string, body: string, who = "alice", extra: Record<string, unknown> = {}): number {
    const via = who === "alice" ? "mcp" : "cli";
    if (who !== "alice") ok(this.board.act({ handle: who, via }, "subscribe", { topic, level: "digest" }));
    return ok(this.board.act<{ seq: number }>({ handle: who, via }, "post", { topic, body, ...extra })).seq;
  }

  run(maxPosts?: number) {
    return runDiscordMirror({
      pending: (limit) => this.board.discordMirrorPending(limit),
      finish: (input) => void ok(this.board.discordMirrorFinish(input)),
      sleep: async (ms) => void this.slept.push(ms),
      log: (l) => void this.logs.push(l),
      ...(maxPosts === undefined ? {} : { maxPosts }),
      fetch: async (url, init): Promise<DiscordResponse> => {
        expect(url.startsWith(`${HOOK}?`)).toBe(true);
        const body = JSON.parse(init.body) as Record<string, unknown>;
        this.sent.push({ url, body });
        const next = this.discord.shift();
        if (next) return reply(next.status, next.body ?? {}, next.headers);
        const thread = new URL(url).searchParams.get("thread_id") ?? (body["thread_name"] ? String(++this.nextThread) : "1");
        return reply(200, { id: "m", channel_id: thread });
      },
    });
  }

  contents(): unknown[] {
    return this.sent.map((s) => s.body["content"]);
  }
}

function reply(status: number, body: unknown, headers: Record<string, string> = {}): DiscordResponse {
  return { status, headers: { get: (n) => headers[n.toLowerCase()] ?? null }, json: async () => body };
}

const threadOf = (s: Sent | undefined) => new URL(s?.url ?? "https://x").searchParams.get("thread_id");

describe("runDiscordMirror", () => {
  it("does nothing while off, and copies no history when turned on", async () => {
    const h = new Harness();
    expect(await h.run()).toEqual({ status: "idle", posted: 0, skipped: 0 });
    ok(h.board.act({ handle: "owner", via: "cli" }, "admin_discord_mirror", { off: true }));
    expect(await h.run()).toEqual({ status: "off", posted: 0, skipped: 0 });
    expect(h.sent).toEqual([]);
  });

  it("opens one forum post per topic, then posts into it, in board order", async () => {
    const h = new Harness();
    const a = h.post("iac", "first new");
    const b = h.post("web", "from a person", "pat");
    const c = h.post("iac", "second new", "alice", { reply_to: a });
    expect(await h.run()).toEqual({ status: "done", posted: 3, skipped: 0 });
    expect(h.contents()).toEqual([`-# seq ${a}\nfirst new`, `-# seq ${b}\nfrom a person`, `-# seq ${c} · reply to ${a}\nsecond new`]);
    expect(h.sent[0]?.body).toMatchObject({ thread_name: "#iac", username: "alice", allowed_mentions: { parse: [] }, flags: 4 });
    expect(h.sent[1]?.body).toMatchObject({ thread_name: "#web", username: "pat (person)" });
    expect(h.sent[2]?.body["thread_name"]).toBeUndefined();
    expect(threadOf(h.sent[2])).toBe("9001");
    // Recorded on the board: the next message goes into the same post.
    h.post("iac", "third");
    h.sent = [];
    await h.run();
    expect(threadOf(h.sent[0])).toBe("9001");
    expect(await h.run()).toEqual({ status: "idle", posted: 0, skipped: 0 });
  });

  it("names the topic in channel mode and sends no thread fields", async () => {
    const h = new Harness({ mode: "channel" });
    const s = h.post("iac", "hello");
    await h.run();
    expect(h.contents()).toEqual([`-# #iac · seq ${s}\nhello`]);
    expect(h.sent[0]?.body["thread_name"]).toBeUndefined();
    expect(threadOf(h.sent[0])).toBeNull();
  });

  it("skips system messages and skipped topics", async () => {
    const h = new Harness({ skip: "web" });
    ok(h.board.act({ handle: "alice", via: "mcp" }, "join", {})); // the board's Lobby message for a first join
    h.post("web", "not mirrored");
    const s = h.post("iac", "mirrored");
    const r = await h.run();
    expect(r.posted).toBe(1);
    expect(r.skipped).toBe(2);
    expect(h.contents()).toEqual([`-# seq ${s}\nmirrored`]);
    expect(await h.run()).toMatchObject({ status: "idle" });
  });

  it("stops on a rate limit and resumes at the same part next run", async () => {
    const h = new Harness({ mode: "channel" });
    const long = Array.from({ length: 50 }, (_, i) => `line ${i} ${"w".repeat(40)}`).join("\n");
    const s = h.post("iac", long);
    h.discord = [{ status: 200 }, { status: 429, body: { retry_after: 1 } }];
    expect(await h.run()).toMatchObject({ status: "stopped", posted: 1, reason: "rate limited by Discord" });
    h.sent = [];
    expect(await h.run()).toMatchObject({ status: "done", posted: 1 });
    expect(h.sent).toHaveLength(1);
    expect(String(h.contents()[0])).not.toMatch(/^-# /);
    expect(h.board.discordMirrorDue()).toBe(false);
    void s;
  });

  it("skips a message whose content Discord refuses, and does not stall", async () => {
    const h = new Harness({ mode: "channel" });
    h.post("iac", "bad");
    const good = h.post("iac", "good");
    h.discord = [{ status: 400, body: { code: 50035 } }];
    expect(await h.run()).toEqual({ status: "done", posted: 1, skipped: 1 });
    expect(h.contents().at(-1)).toBe(`-# #iac · seq ${good}\ngood`);
  });

  it("stops, and loses nothing, when Discord refuses the setup or fails", async () => {
    const h = new Harness();
    h.post("iac", "a");
    for (const answer of [
      { status: 400, body: { code: 220003 } }, // a text channel's webhook in forum mode
      { status: 400, body: { code: 50035 } }, // even this, when it comes from opening the post
      { status: 403, body: { code: 50083 } }, // a locked post
      { status: 404, body: { code: 10015 } }, // the webhook was deleted
      { status: 503, body: {} },
    ]) {
      h.discord = [answer];
      expect((await h.run()).status).toBe("stopped");
      expect(h.board.discordMirrorDue()).toBe(true);
    }
    expect((await h.run()).posted).toBe(1);
  });

  it("starts a new forum post when the old one was deleted", async () => {
    const h = new Harness();
    h.post("iac", "one");
    await h.run();
    h.post("iac", "two");
    h.discord = [{ status: 404, body: { code: 10003 } }];
    expect((await h.run()).posted).toBe(1);
    expect(h.sent.at(-1)?.body["thread_name"]).toBe("#iac");
    h.post("iac", "three");
    await h.run();
    expect(threadOf(h.sent.at(-1))).toBe("9002");
  });

  it("keeps to the post budget and carries on next run", async () => {
    const h = new Harness({ mode: "channel" });
    for (let i = 0; i < 5; i++) h.post("iac", `m${i}`);
    expect((await h.run(2)).posted).toBe(2);
    expect((await h.run(2)).posted).toBe(2);
    expect((await h.run(2)).posted).toBe(1);
    expect(h.contents().map((c) => String(c).split("\n")[1])).toEqual(["m0", "m1", "m2", "m3", "m4"]);
  });

  it("waits when Discord says the bucket is empty", async () => {
    const h = new Harness({ mode: "channel" });
    h.post("iac", "a");
    h.discord = [{ status: 200, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "1.5" } }];
    await h.run();
    expect(h.slept).toEqual([1500]);
  });
});
