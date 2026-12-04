// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The Discord mirror's sending side (design D14). Core holds the setting and
 * cursors and hands out what is pending (`Board.discordMirrorPending`); this
 * posts it to the Discord webhook and reports back once
 * (`Board.discordMirrorFinish`). The board Worker's cron trigger runs it
 * once a minute through the Durable Object. Free of Workers types, so it is
 * tested under Node.
 *
 * Forum mode: each board topic becomes one forum post, created by the
 * topic's first mirrored message (`thread_name`) and posted into after that
 * (`thread_id`); a post someone deleted is started again. Channel mode: every
 * topic goes to one text channel, and each message's header names its topic.
 *
 * Cursors move per part sent, so a long message cut short resumes at its next
 * part. A rate limit, a Discord error or an unreachable Discord ends the run,
 * and the next minute carries on. Only Discord refusing a message's own
 * content (400, Invalid Form Body, into a channel or an existing forum post)
 * skips that message, so one bad message cannot stall the mirror; any other
 * refusal (a text channel's webhook in forum mode, a forum that requires
 * tags, a locked post) stops the run and loses nothing. Every post disables
 * mentions, so nothing written on the board pings anyone in Discord.
 */

import { renderMessage, threadName, type DiscordFinishInput, type DiscordMirrorPending, type PeerMessage } from "@bbs-5000/core";

export const DISCORD_FETCH_TIMEOUT_MS = 10_000;
/** Discord allows about 30 webhook messages a minute per channel. */
export const DISCORD_MAX_POSTS = 25;
export const DISCORD_BATCH = 50;
/** Discord's error codes: a deleted thread or channel, and fields it refuses. */
const UNKNOWN_CHANNEL = 10003;
const INVALID_FORM_BODY = 50035;
const THREAD_ID_RE = /^\d{1,25}$/;

export interface DiscordResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export interface DiscordMirrorDeps {
  pending(limit: number): DiscordMirrorPending | undefined;
  finish(input: DiscordFinishInput): void;
  fetch(url: string, init: { method: string; headers: Record<string, string>; body: string }): Promise<DiscordResponse>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  maxPosts?: number;
}

export interface DiscordRunResult {
  status: "off" | "idle" | "done" | "stopped";
  posted: number;
  skipped: number;
  reason?: string;
}

type PostOutcome = { ok: true; thread?: string } | { ok: false; skip: boolean; reason: string; threadGone?: boolean };

export async function runDiscordMirror(deps: DiscordMirrorDeps): Promise<DiscordRunResult> {
  const batch = deps.pending(DISCORD_BATCH);
  if (!batch) return { status: "off", posted: 0, skipped: 0 };
  if (batch.messages.length === 0) return { status: "idle", posted: 0, skipped: 0 };
  const { setting } = batch;
  const skipTopics = new Set(setting.skip);
  const threads = new Map(Object.entries(batch.threads));
  const parts = new Map(Object.entries(batch.parts));
  const cursors = new Map<string, { seq: number; part: number }>();
  const newThreads = new Map<string, string>();
  const budget = deps.maxPosts ?? DISCORD_MAX_POSTS;
  let posted = 0;
  let skipped = 0;
  let stop: string | undefined;

  outer: for (const m of batch.messages) {
    if (skipTopics.has(m.topic) || (m.is_system && !setting.includeSystem)) {
      cursors.set(m.topic, { seq: m.seq, part: 0 });
      parts.delete(m.topic);
      skipped++;
      continue;
    }
    const { username, parts: content } = renderMessage(m, setting.mode);
    // A part count applies to the topic's first pending message only.
    let part = Math.min(parts.get(m.topic) ?? 0, content.length);
    parts.delete(m.topic);
    while (part < content.length) {
      if (posted >= budget) {
        stop = "post budget for this run used";
        break outer;
      }
      const out = await post(deps, setting.webhook, setting.mode, m, username, content[part] as string, threads);
      if (out.ok) {
        if (out.thread) {
          threads.set(m.topic, out.thread);
          newThreads.set(m.topic, out.thread);
        }
        posted++;
        part++;
        if (part < content.length) cursors.set(m.topic, { seq: m.seq - 1, part });
        continue;
      }
      if (out.threadGone) {
        // Someone deleted the topic's forum post: the next attempt starts a new one.
        threads.delete(m.topic);
        deps.log(`discord-mirror: the forum post for #${m.topic} is gone; starting a new one`);
        continue;
      }
      if (out.skip) {
        deps.log(`discord-mirror: skipped #${m.topic} seq ${m.seq}: ${out.reason}`);
        skipped++;
        break;
      }
      stop = out.reason;
      deps.log(`discord-mirror: stopped at #${m.topic} seq ${m.seq}: ${out.reason}`);
      break outer;
    }
    cursors.set(m.topic, { seq: m.seq, part: 0 });
  }

  const status = stop === undefined ? "done" : "stopped";
  deps.finish({
    cursors: [...cursors].map(([topic, c]) => ({ topic, seq: c.seq, part: c.part })),
    threads: [...newThreads].map(([topic, thread_id]) => ({ topic, thread_id })),
    generation: batch.generation,
    posted,
    skipped,
    status: stop === undefined ? `ok: ${posted} posted, ${skipped} skipped` : `stopped: ${stop}`,
  });
  return stop === undefined ? { status, posted, skipped } : { status, posted, skipped, reason: stop };
}

async function post(
  deps: DiscordMirrorDeps,
  webhook: string,
  mode: "forum" | "channel",
  m: PeerMessage,
  username: string,
  content: string,
  threads: Map<string, string>,
): Promise<PostOutcome> {
  const thread = mode === "forum" ? threads.get(m.topic) : undefined;
  const query = new URLSearchParams({ wait: "true" });
  if (thread) query.set("thread_id", thread);
  const opening = mode === "forum" && !thread;
  const payload: Record<string, unknown> = {
    content,
    username,
    // Never ping anyone: @everyone, roles or users written in a message stay text.
    allowed_mentions: { parse: [] },
    // SUPPRESS_EMBEDS: links stay links, without preview cards.
    flags: 4,
    ...(opening ? { thread_name: threadName(m.topic) } : {}),
  };
  let res: DiscordResponse;
  try {
    res = await deps.fetch(`${webhook}?${query}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    return { ok: false, skip: false, reason: "Discord unreachable" };
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status >= 200 && res.status < 300) {
    await pace(deps, res);
    if (!opening) return { ok: true };
    const id = body["channel_id"];
    return typeof id === "string" && THREAD_ID_RE.test(id) ? { ok: true, thread: id } : { ok: true };
  }
  if (thread && body["code"] === UNKNOWN_CHANNEL) return { ok: false, skip: false, reason: "forum post gone", threadGone: true };
  const code = String(body["code"] ?? "?");
  if (res.status === 429) return { ok: false, skip: false, reason: "rate limited by Discord" };
  // Only a refusal of the message's own content, into a target that exists, is the message's fault.
  if (res.status === 400 && body["code"] === INVALID_FORM_BODY && !opening) {
    return { ok: false, skip: true, reason: `Discord refused the message (code ${code})` };
  }
  if (res.status === 400) return { ok: false, skip: false, reason: `Discord refused the post (code ${code}); check the webhook's channel type and the forum's settings` };
  return { ok: false, skip: false, reason: `Discord answered ${res.status} (code ${code})` };
}

/** Wait out Discord's bucket when it says none are left (at most 5 s). */
async function pace(deps: DiscordMirrorDeps, res: DiscordResponse): Promise<void> {
  if (res.headers.get("x-ratelimit-remaining") !== "0") return;
  const after = Number(res.headers.get("x-ratelimit-reset-after") ?? "1");
  const ms = Math.min(5000, Math.max(0, Number.isFinite(after) ? after * 1000 : 1000));
  if (ms > 0) await deps.sleep(ms);
}
