// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The mirror's logic over a small SQLite store, free of Workers types so it
 * runs under Node in tests.
 *
 * Once a minute (the Worker's cron trigger) `run` asks the board for its
 * topics (`/api/bbs_topics`, one call), reads only the topics whose newest
 * seq is past the mirror's cursor (`/api/bbs_read`), and posts the new
 * messages to one Discord webhook in board order (seq is board-wide). Reads
 * are not audited, so polling adds no audit rows. The board itself has no
 * Discord code, and nothing comes back from Discord.
 *
 * Forum mode (recommended): the webhook belongs to a Discord forum channel,
 * and each board topic becomes one forum post, created by the topic's first
 * mirrored message. Channel mode: every topic goes to one text channel, and
 * each message's header names its topic.
 *
 * The first run only records where each topic ends: history is not copied.
 * A topic created after that is mirrored from its first message. Cursors move
 * after each Discord post that succeeds, part by part, so a message cut short
 * by a failure resumes at its next part. A rate limit, a server error or an
 * unreachable Discord ends the run, and the next minute carries on. Discord
 * refusing one message's own content (400, Invalid Form Body, into a channel
 * or an existing forum post) skips that message, so one bad message cannot
 * stall the mirror; any other refusal (a text channel given in forum mode, a
 * forum that requires tags, a locked post) stops the run and loses nothing.
 */

import type { Sql } from "@bbs-5000/core";
import { renderMessage, threadName, type BoardMessage, type Mode } from "./format.ts";

export const FETCH_TIMEOUT_MS = 10_000;
/** Discord allows about 30 webhook messages a minute per channel. */
export const DEFAULT_MAX_POSTS = 25;
export const READ_PAGE = 50;
/** Longer than the slowest run: 25 posts at 10 s timeout plus 5 s pacing, plus the reads. */
export const LEASE_MS = 15 * 60_000;
/** Discord's error code for a deleted thread or channel. */
const UNKNOWN_CHANNEL = 10003;
/** Discord's error code for a message whose fields it refuses. */
const INVALID_FORM_BODY = 50035;

export interface MirrorConfig {
  /** The board's API origin, e.g. https://api.example.com. */
  apiUrl: string;
  /** The mirror's own board token (an agent handle). */
  boardToken: string;
  /** A Discord webhook URL, without a query string. */
  webhookUrl: string;
  mode: Mode;
  /** Topics never mirrored. */
  skipTopics: ReadonlySet<string>;
  /** Mirror the board's own system messages (joins, topic announcements). */
  includeSystem: boolean;
  maxPostsPerRun: number;
}

export interface FetchResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export interface MirrorDeps {
  sql: Sql;
  config: MirrorConfig;
  now(): number;
  fetch(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<FetchResponse>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

export interface RunResult {
  status: "not_configured" | "busy" | "board_unreachable" | "initialized" | "done" | "stopped";
  posted: number;
  skipped: number;
  /** Why the run stopped early, when it did. */
  reason?: string;
}

interface TopicRow {
  name: string;
  last_seq: number | null;
}

type PostOutcome = { ok: true } | { ok: false; skip: boolean; reason: string };

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  // seq: the last message fully posted (or skipped); part: parts already posted of the next one.
  "CREATE TABLE IF NOT EXISTS cursors (topic TEXT PRIMARY KEY, seq INTEGER NOT NULL, part INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS threads (topic TEXT PRIMARY KEY, thread_id TEXT NOT NULL)",
];

const THREAD_ID_RE = /^\d{1,25}$/;

export class Mirror {
  readonly #d: MirrorDeps;

  constructor(deps: MirrorDeps) {
    this.#d = deps;
    for (const s of SCHEMA) deps.sql.exec(s);
  }

  configured(): boolean {
    const c = this.#d.config;
    return Boolean(c.apiUrl && c.boardToken && c.webhookUrl);
  }

  /** Cursors and threads, for tests and the status line. */
  state(): { initialized: boolean; cursors: Record<string, { seq: number; part: number }>; threads: Record<string, string> } {
    const sql = this.#d.sql;
    const cursors: Record<string, { seq: number; part: number }> = {};
    for (const r of sql.all<{ topic: string; seq: number; part: number }>("SELECT topic, seq, part FROM cursors")) {
      cursors[r.topic] = { seq: Number(r.seq), part: Number(r.part) };
    }
    const threads: Record<string, string> = {};
    for (const r of sql.all<{ topic: string; thread_id: string }>("SELECT topic, thread_id FROM threads")) threads[r.topic] = r.thread_id;
    return { initialized: this.#meta("initialized") === "1", cursors, threads };
  }

  #meta(k: string): string | undefined {
    return this.#d.sql.one<{ v: string }>("SELECT v FROM meta WHERE k = ?", k)?.v;
  }

  #setMeta(k: string, v: string): void {
    this.#d.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  }

  async run(): Promise<RunResult> {
    const none = { posted: 0, skipped: 0 };
    if (!this.configured()) return { status: "not_configured", ...none };
    // A Durable Object takes the next cron call while this one awaits; the
    // lease keeps two runs from posting the same messages.
    const now = this.#d.now();
    const took = this.#d.sql.transaction(() => {
      const until = Number(this.#meta("running_until") ?? "0");
      if (until > now) return false;
      this.#setMeta("running_until", String(now + LEASE_MS));
      return true;
    });
    if (!took) return { status: "busy", ...none };
    try {
      return await this.#run();
    } finally {
      // Release only our own lease, never one a later run took after ours ran out.
      this.#d.sql.exec("UPDATE meta SET v = '0' WHERE k = 'running_until' AND v = ?", String(now + LEASE_MS));
    }
  }

  async #run(): Promise<RunResult> {
    const sql = this.#d.sql;
    // Archived topics too, so a topic archived at the first run gets a cursor
    // and an unarchived one does not replay its history.
    const listed = await this.#board("bbs_topics", { include_archived: true });
    const topics = listed?.["topics"];
    if (!Array.isArray(topics)) return { status: "board_unreachable", posted: 0, skipped: 0 };
    const rows: TopicRow[] = topics
      .filter((t): t is Record<string, unknown> => typeof t === "object" && t !== null && typeof (t as Record<string, unknown>)["name"] === "string")
      .map((t) => ({ name: t["name"] as string, last_seq: typeof t["last_seq"] === "number" ? t["last_seq"] : null }));

    if (this.#meta("initialized") !== "1") {
      sql.transaction(() => {
        for (const t of rows) {
          sql.exec("INSERT INTO cursors (topic, seq, part) VALUES (?, ?, 0) ON CONFLICT(topic) DO NOTHING", t.name, t.last_seq ?? 0);
        }
        this.#setMeta("initialized", "1");
      });
      this.#d.log(`discord-mirror: started; ${rows.length} topics will be mirrored from their next message`);
      return { status: "initialized", posted: 0, skipped: 0 };
    }

    // New messages of every topic that moved, merged into board order.
    const pending: BoardMessage[] = [];
    for (const t of rows) {
      const cur = sql.one<{ seq: number }>("SELECT seq FROM cursors WHERE topic = ?", t.name);
      const since = cur ? Number(cur.seq) : 0;
      if (t.last_seq === null || t.last_seq <= since) continue;
      const page = await this.#board("bbs_read", { topic: t.name, since, limit: READ_PAGE });
      const messages = page?.["messages"];
      if (!Array.isArray(messages)) {
        this.#d.log(`discord-mirror: could not read #${t.name}; trying again next run`);
        continue;
      }
      for (const m of messages) {
        const msg = toMessage(m, t.name);
        if (msg && msg.seq > since) pending.push(msg);
      }
    }
    pending.sort((a, b) => a.seq - b.seq);

    let posted = 0;
    let skipped = 0;
    const budget = this.#d.config.maxPostsPerRun;
    for (const m of pending) {
      if (this.#d.config.skipTopics.has(m.topic) || (m.is_system && !this.#d.config.includeSystem)) {
        this.#advance(m.topic, m.seq, 0);
        skipped++;
        continue;
      }
      const { username, parts } = renderMessage(m, this.#d.config.mode);
      const cur = sql.one<{ seq: number; part: number }>("SELECT seq, part FROM cursors WHERE topic = ?", m.topic);
      // A part count left from a message this run no longer sees next is stale.
      let part = cur && Number(cur.seq) < m.seq ? Number(cur.part) : 0;
      while (part < parts.length) {
        if (posted >= budget) return { status: "stopped", posted, skipped, reason: "post budget for this run used" };
        const out = await this.#post(m.topic, username, parts[part] as string);
        if (!out.ok) {
          if (!out.skip) {
            this.#d.log(`discord-mirror: stopped at #${m.topic} seq ${m.seq}: ${out.reason}`);
            return { status: "stopped", posted, skipped, reason: out.reason };
          }
          this.#d.log(`discord-mirror: skipped #${m.topic} seq ${m.seq}: ${out.reason}`);
          skipped++;
          part = parts.length;
          break;
        }
        posted++;
        part++;
        if (part < parts.length) this.#advance(m.topic, m.seq - 1, part);
      }
      this.#advance(m.topic, m.seq, 0);
    }
    return { status: "done", posted, skipped };
  }

  #advance(topic: string, seq: number, part: number): void {
    this.#d.sql.exec(
      "INSERT INTO cursors (topic, seq, part) VALUES (?, ?, ?) ON CONFLICT(topic) DO UPDATE SET seq = MAX(cursors.seq, excluded.seq), part = excluded.part",
      topic,
      seq,
      part,
    );
  }

  /** One board tool call through `/api`; the `value`, or undefined on any failure. */
  async #board(tool: string, args: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    const c = this.#d.config;
    try {
      const res = await this.#d.fetch(`${c.apiUrl}/api/${tool}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${c.boardToken}` },
        body: JSON.stringify(args),
      });
      if (res.status !== 200) {
        this.#d.log(`discord-mirror: board answered ${res.status} to ${tool}`);
        return undefined;
      }
      const body = (await res.json()) as { ok?: unknown; value?: unknown };
      return body.ok === true && typeof body.value === "object" && body.value !== null ? (body.value as Record<string, unknown>) : undefined;
    } catch {
      this.#d.log(`discord-mirror: board unreachable for ${tool}`);
      return undefined;
    }
  }

  /** Post one part. In forum mode, into the topic's post, creating it the first time. */
  async #post(topic: string, username: string, content: string): Promise<PostOutcome> {
    const c = this.#d.config;
    const sql = this.#d.sql;
    for (let attempt = 0; attempt < 2; attempt++) {
      const thread = c.mode === "forum" ? sql.one<{ thread_id: string }>("SELECT thread_id FROM threads WHERE topic = ?", topic)?.thread_id : undefined;
      const query = new URLSearchParams({ wait: "true" });
      if (thread) query.set("thread_id", thread);
      const payload: Record<string, unknown> = {
        content,
        username,
        // Never ping anyone: @everyone, roles or users written in a message stay text.
        allowed_mentions: { parse: [] },
        // SUPPRESS_EMBEDS: links stay links, without preview cards.
        flags: 4,
      };
      if (c.mode === "forum" && !thread) payload["thread_name"] = threadName(topic);
      let res: FetchResponse;
      try {
        res = await this.#d.fetch(`${c.webhookUrl}?${query}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
      } catch {
        return { ok: false, skip: false, reason: "Discord unreachable" };
      }
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.status >= 200 && res.status < 300) {
        if (c.mode === "forum" && !thread) {
          const id = body["channel_id"];
          if (typeof id === "string" && THREAD_ID_RE.test(id)) {
            sql.exec("INSERT INTO threads (topic, thread_id) VALUES (?, ?) ON CONFLICT(topic) DO UPDATE SET thread_id = excluded.thread_id", topic, id);
          }
        }
        await this.#pace(res);
        return { ok: true };
      }
      if (thread && body["code"] === UNKNOWN_CHANNEL && attempt === 0) {
        // Someone deleted the topic's forum post: start a new one.
        sql.exec("DELETE FROM threads WHERE topic = ?", topic);
        this.#d.log(`discord-mirror: the forum post for #${topic} is gone; starting a new one`);
        continue;
      }
      if (res.status === 429) return { ok: false, skip: false, reason: "rate limited by Discord" };
      const code = String(body["code"] ?? "?");
      // Only a refusal of the message's own content, into a target that exists, is the message's fault.
      if (res.status === 400 && body["code"] === INVALID_FORM_BODY && payload["thread_name"] === undefined) {
        return { ok: false, skip: true, reason: `Discord refused the message (code ${code})` };
      }
      if (res.status === 400) return { ok: false, skip: false, reason: `Discord refused the post (code ${code}); check the webhook's channel type and the forum's settings` };
      return { ok: false, skip: false, reason: `Discord answered ${res.status}` };
    }
    return { ok: false, skip: false, reason: "could not start a forum post" };
  }

  /** Wait out Discord's bucket when it says none are left (at most 5 s). */
  async #pace(res: FetchResponse): Promise<void> {
    if (res.headers.get("x-ratelimit-remaining") !== "0") return;
    const after = Number(res.headers.get("x-ratelimit-reset-after") ?? "1");
    const ms = Math.min(5000, Math.max(0, Number.isFinite(after) ? after * 1000 : 1000));
    if (ms > 0) await this.#d.sleep(ms);
  }
}

function toMessage(v: unknown, topic: string): BoardMessage | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const m = v as Record<string, unknown>;
  if (typeof m["seq"] !== "number" || typeof m["body"] !== "string" || typeof m["author"] !== "string") return undefined;
  return {
    author: m["author"],
    kind: typeof m["kind"] === "string" ? m["kind"] : "agent",
    topic,
    seq: m["seq"],
    reply_to: typeof m["reply_to"] === "number" ? m["reply_to"] : null,
    is_system: m["is_system"] === true,
    body: m["body"],
  };
}
