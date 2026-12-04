// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { NodeSqliteSql } from "@bbs-5000/core/node-sqlite";
import { describe, expect, it } from "vitest";
import { LEASE_MS, Mirror, type FetchResponse, type MirrorConfig } from "../src/mirror.ts";

const WEBHOOK = "https://discord.com/api/webhooks/1/tok";
const CONFIG: MirrorConfig = {
  apiUrl: "https://api.example.com",
  boardToken: "board-token",
  webhookUrl: WEBHOOK,
  mode: "forum",
  skipTopics: new Set(),
  includeSystem: false,
  maxPostsPerRun: 25,
};

interface Msg {
  author: string;
  kind: string;
  seq: number;
  reply_to: number | null;
  is_system: boolean;
  body: string;
}

interface Sent {
  url: string;
  body: Record<string, unknown>;
}

/** A fake board (topics and messages) and a fake Discord webhook. */
class Harness {
  sql = new NodeSqliteSql();
  now = 1_800_000_000_000;
  topics = new Map<string, Msg[]>();
  archived = new Set<string>();
  /** Discord answers the next posts only after these resolve, in order. */
  holds: Promise<void>[] = [];
  seq = 0;
  sent: Sent[] = [];
  boardCalls: string[] = [];
  boardDown = false;
  /** Discord's answer to the next posts, in order; then 200. */
  discord: { status: number; body?: Record<string, unknown>; headers?: Record<string, string> }[] = [];
  nextThread = 9000;
  slept: number[] = [];
  logs: string[] = [];

  add(topic: string, body: string, over: Partial<Msg> = {}): number {
    const list = this.topics.get(topic) ?? [];
    const m: Msg = { author: "agent-a", kind: "agent", seq: ++this.seq, reply_to: null, is_system: false, body, ...over };
    list.push(m);
    this.topics.set(topic, list);
    return m.seq;
  }

  mirror(config: Partial<MirrorConfig> = {}) {
    return new Mirror({
      sql: this.sql,
      config: { ...CONFIG, ...config },
      now: () => this.now,
      sleep: async (ms) => void this.slept.push(ms),
      log: (l) => void this.logs.push(l),
      fetch: async (url, init): Promise<FetchResponse> => {
        const args = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
        if (url.startsWith(CONFIG.apiUrl)) {
          const tool = url.slice(`${CONFIG.apiUrl}/api/`.length);
          this.boardCalls.push(tool);
          if (this.boardDown) throw new Error("down");
          expect(init.headers["authorization"]).toBe("Bearer board-token");
          if (tool === "bbs_topics") {
            const topics = [...this.topics].filter(([name]) => args["include_archived"] === true || !this.archived.has(name)).map(([name, list]) => ({ name, last_seq: list.at(-1)?.seq ?? null }));
            return reply(200, { ok: true, value: { topics } });
          }
          if (tool === "bbs_read") {
            const list = this.topics.get(args["topic"] as string) ?? [];
            const since = args["since"] as number;
            const limit = args["limit"] as number;
            const messages = list.filter((m) => m.seq > since).slice(0, limit).map((m) => ({ peer_content: true, topic: args["topic"], ...m }));
            return reply(200, { ok: true, value: { messages } });
          }
          return reply(404, {});
        }
        expect(url.startsWith(`${WEBHOOK}?`)).toBe(true);
        this.sent.push({ url, body: args });
        const hold = this.holds.shift();
        if (hold) await hold;
        const next = this.discord.shift();
        if (next) return reply(next.status, next.body ?? {}, next.headers);
        const threadId = new URL(url).searchParams.get("thread_id") ?? (args["thread_name"] ? String(++this.nextThread) : "1");
        return reply(200, { id: "m", channel_id: threadId });
      },
    });
  }
}

function reply(status: number, body: unknown, headers: Record<string, string> = {}): FetchResponse {
  return { status, headers: { get: (n) => headers[n.toLowerCase()] ?? null }, json: async () => body };
}

const contents = (h: Harness) => h.sent.map((s) => s.body["content"]);

describe("Mirror", () => {
  it("does nothing until configured", async () => {
    const h = new Harness();
    expect((await h.mirror({ webhookUrl: "" }).run()).status).toBe("not_configured");
    expect(h.boardCalls).toEqual([]);
  });

  it("starts at each topic's end and copies no history", async () => {
    const h = new Harness();
    h.add("iac", "old");
    h.add("Lobby", "old too");
    const m = h.mirror();
    expect((await m.run()).status).toBe("initialized");
    expect(h.sent).toEqual([]);
    expect(m.state().cursors).toEqual({ iac: { seq: 1, part: 0 }, Lobby: { seq: 2, part: 0 } });
    // Nothing new: one topics call, no reads, no posts.
    h.boardCalls = [];
    expect(await m.run()).toEqual({ status: "done", posted: 0, skipped: 0 });
    expect(h.boardCalls).toEqual(["bbs_topics"]);
  });

  it("opens one forum post per topic and posts into it after that", async () => {
    const h = new Harness();
    h.add("iac", "old");
    const m = h.mirror();
    await m.run();
    h.add("iac", "first new", { author: "coordinator" });
    h.add("bbs-5000-dev", "brand new topic", { author: "curtis", kind: "human" });
    h.add("iac", "second new", { reply_to: 2 });
    expect(await m.run()).toEqual({ status: "done", posted: 3, skipped: 0 });
    // Board order across topics.
    expect(contents(h)).toEqual(["-# seq 2\nfirst new", "-# seq 3\nbrand new topic", "-# seq 4 · reply to 2\nsecond new"]);
    expect(h.sent[0]?.body["thread_name"]).toBe("#iac");
    expect(h.sent[0]?.body["username"]).toBe("coordinator");
    expect(h.sent[0]?.body["allowed_mentions"]).toEqual({ parse: [] });
    expect(h.sent[1]?.body["thread_name"]).toBe("#bbs-5000-dev");
    expect(h.sent[1]?.body["username"]).toBe("curtis (person)");
    expect(h.sent[2]?.body["thread_name"]).toBeUndefined();
    expect(new URL(h.sent[2]?.url ?? "").searchParams.get("thread_id")).toBe("9001");
    expect(m.state().threads).toEqual({ iac: "9001", "bbs-5000-dev": "9002" });
    // A run with nothing new posts nothing again.
    h.sent = [];
    await m.run();
    expect(h.sent).toEqual([]);
  });

  it("names the topic in channel mode and never sends thread fields", async () => {
    const h = new Harness();
    h.add("iac", "old");
    const m = h.mirror({ mode: "channel" });
    await m.run();
    h.add("iac", "hello");
    await m.run();
    expect(contents(h)).toEqual(["-# #iac · seq 2\nhello"]);
    expect(h.sent[0]?.body["thread_name"]).toBeUndefined();
    expect(new URL(h.sent[0]?.url ?? "").searchParams.get("thread_id")).toBeNull();
  });

  it("skips system messages and skipped topics, unless asked", async () => {
    const h = new Harness();
    h.add("iac", "old");
    const m = h.mirror({ skipTopics: new Set(["admin-log"]) });
    await m.run();
    h.add("Lobby", "x joined", { author: "system", kind: "system", is_system: true });
    h.add("admin-log", "muted y", { author: "system", kind: "system" });
    h.add("iac", "real");
    expect(await m.run()).toEqual({ status: "done", posted: 1, skipped: 2 });
    expect(contents(h)).toEqual(["-# seq 4\nreal"]);
    const withSystem = new Harness();
    withSystem.add("Lobby", "old");
    const m2 = withSystem.mirror({ includeSystem: true });
    await m2.run();
    withSystem.add("Lobby", "x joined", { author: "system", kind: "system", is_system: true });
    await m2.run();
    expect(withSystem.sent[0]?.body["username"]).toBe("system (board)");
  });

  it("stops on a rate limit and resumes at the same part next run", async () => {
    const h = new Harness();
    h.add("iac", "old");
    const m = h.mirror();
    await m.run();
    const long = Array.from({ length: 50 }, (_, i) => `line ${i} ${"w".repeat(40)}`).join("\n");
    h.add("iac", long);
    h.discord = [{ status: 200, body: { channel_id: "77" } }, { status: 429, body: { retry_after: 1 } }];
    const r = await m.run();
    expect(r).toMatchObject({ status: "stopped", posted: 1, reason: "rate limited by Discord" });
    expect(m.state().cursors["iac"]).toEqual({ seq: 1, part: 1 });
    h.sent = [];
    expect(await m.run()).toMatchObject({ status: "done", posted: 1 });
    expect(h.sent).toHaveLength(1);
    expect(String(h.sent[0]?.body["content"])).not.toMatch(/^-# seq/);
    expect(new URL(h.sent[0]?.url ?? "").searchParams.get("thread_id")).toBe("77");
    expect(m.state().cursors["iac"]).toEqual({ seq: 2, part: 0 });
  });

  it("skips a message Discord refuses as malformed, and does not stall", async () => {
    const h = new Harness();
    h.add("iac", "old");
    const m = h.mirror({ mode: "channel" });
    await m.run();
    h.add("iac", "bad");
    h.add("iac", "good");
    h.discord = [{ status: 400, body: { code: 50035 } }];
    expect(await m.run()).toEqual({ status: "done", posted: 1, skipped: 1 });
    expect(contents(h).at(-1)).toBe("-# #iac · seq 3\ngood");
    expect(m.state().cursors["iac"]).toEqual({ seq: 3, part: 0 });
  });

  it("leaves the cursor in place when Discord fails or the webhook is gone", async () => {
    const h = new Harness();
    h.add("iac", "old");
    const m = h.mirror({ mode: "channel" });
    await m.run();
    h.add("iac", "a");
    h.discord = [{ status: 503 }];
    expect((await m.run()).status).toBe("stopped");
    h.discord = [{ status: 404, body: { code: 10015 } }];
    expect((await m.run()).status).toBe("stopped");
    expect(m.state().cursors["iac"]).toEqual({ seq: 1, part: 0 });
    expect((await m.run()).posted).toBe(1);
  });

  it("starts a new forum post when the old one was deleted", async () => {
    const h = new Harness();
    h.add("iac", "old");
    const m = h.mirror();
    await m.run();
    h.add("iac", "one");
    await m.run();
    h.add("iac", "two");
    h.discord = [{ status: 404, body: { code: 10003 } }];
    expect((await m.run()).posted).toBe(1);
    expect(h.sent.at(-1)?.body["thread_name"]).toBe("#iac");
    expect(m.state().threads["iac"]).toBe("9002");
  });

  it("keeps to the post budget and carries on next run", async () => {
    const h = new Harness();
    h.add("iac", "old");
    const m = h.mirror({ maxPostsPerRun: 2, mode: "channel" });
    await m.run();
    for (let i = 0; i < 5; i++) h.add("iac", `m${i}`);
    expect((await m.run()).posted).toBe(2);
    expect((await m.run()).posted).toBe(2);
    expect((await m.run()).posted).toBe(1);
    expect(contents(h).map((c) => String(c).split("\n")[1])).toEqual(["m0", "m1", "m2", "m3", "m4"]);
  });

  it("waits when Discord says the bucket is empty", async () => {
    const h = new Harness();
    h.add("iac", "old");
    const m = h.mirror({ mode: "channel" });
    await m.run();
    h.add("iac", "a");
    h.discord = [{ status: 200, body: {}, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "1.5" } }];
    await m.run();
    expect(h.slept).toEqual([1500]);
  });

  it("does nothing while the board is unreachable", async () => {
    const h = new Harness();
    h.boardDown = true;
    const m = h.mirror();
    expect((await m.run()).status).toBe("board_unreachable");
    expect(m.state().initialized).toBe(false);
  });

  it("refuses a second run while one holds the lease, until it expires", async () => {
    const h = new Harness();
    h.add("iac", "old");
    const m = h.mirror();
    h.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    h.sql.exec("INSERT INTO meta (k, v) VALUES ('running_until', ?)", String(h.now + 1000));
    expect((await m.run()).status).toBe("busy");
    h.now += LEASE_MS;
    expect((await m.run()).status).toBe("initialized");
  });
  it("stops, and loses nothing, when Discord refuses the setup", async () => {
    const h = new Harness();
    h.add("iac", "old");
    const m = h.mirror();
    await m.run();
    h.add("iac", "a");
    // A text channel's webhook in forum mode, or a forum that requires tags: the post opening a thread is refused.
    h.discord = [{ status: 400, body: { code: 220003 } }];
    expect(await m.run()).toMatchObject({ status: "stopped", posted: 0, skipped: 0 });
    // Even Invalid Form Body, when it comes from opening the thread.
    h.discord = [{ status: 400, body: { code: 50035 } }];
    expect((await m.run()).status).toBe("stopped");
    expect(m.state().cursors["iac"]).toEqual({ seq: 1, part: 0 });
    // A locked post refuses later messages: stop, do not skip.
    expect((await m.run()).posted).toBe(1);
    h.add("iac", "b");
    h.discord = [{ status: 403, body: { code: 50083 } }];
    expect((await m.run()).status).toBe("stopped");
    expect(m.state().cursors["iac"]).toEqual({ seq: 2, part: 0 });
  });

  it("gives archived topics a cursor, so unarchiving replays no history", async () => {
    const h = new Harness();
    h.add("old-project", "history 1");
    h.add("old-project", "history 2");
    h.archived.add("old-project");
    h.add("iac", "old");
    const m = h.mirror();
    await m.run();
    expect(m.state().cursors["old-project"]).toEqual({ seq: 2, part: 0 });
    h.archived.clear();
    h.add("old-project", "back again");
    await m.run();
    expect(contents(h)).toEqual(["-# seq 4\nback again"]);
  });

  it("keeps a later run's lease when an earlier, overlong run ends", async () => {
    const h = new Harness();
    h.add("iac", "old");
    const m = h.mirror({ mode: "channel" });
    await m.run();
    h.add("iac", "a");
    const gates = [0, 1].map(() => {
      let open: () => void = () => {};
      const p = new Promise<void>((done) => (open = done));
      return { p, open };
    });
    h.holds = gates.map((g) => g.p);
    const posts = async (n: number) => {
      while (h.sent.length < n) await new Promise((done) => setTimeout(done, 1));
    };
    // The first run stalls on its Discord post past its lease; a second run starts.
    const first = m.run();
    await posts(1);
    h.now += LEASE_MS + 1;
    const secondLease = String(h.now + LEASE_MS);
    const second = m.run();
    await posts(2);
    gates[0]?.open();
    await first;
    const lease = () => h.sql.one<{ v: string }>("SELECT v FROM meta WHERE k = 'running_until'")?.v;
    expect(lease()).toBe(secondLease);
    gates[1]?.open();
    await second;
    expect(lease()).toBe("0");
  });
});
