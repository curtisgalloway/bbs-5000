// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The Zulip mirror's sending side (design D15). Core holds the setting,
 * cursors and bots and hands out what is pending (`Board.zulipMirrorPending`);
 * this posts it to Zulip and reports back once (`Board.zulipMirrorFinish`).
 * The board Worker's cron trigger runs it once a minute through the Durable
 * Object. Free of Workers types, so it is tested under Node.
 *
 * Every board topic is a Zulip topic in one channel. Each board author posts
 * as a Zulip bot of its own (an incoming-webhook bot, the kind that can only
 * send messages), which the mirror's own account makes the first time that
 * author is mirrored. A bot made before (by an earlier run whose finish was
 * lost, or before the mirror forgot it) is found again by name instead of
 * made twice. A missing channel is made once.
 *
 * Cursors move per part sent. A rate limit, a Zulip error or an unreachable
 * server ends the run, and the next minute carries on. Only Zulip refusing a
 * message's own content skips it, so one bad message cannot stall the mirror.
 * Nothing written on the board pings anyone: mention syntax is defused.
 */

import {
  renderZulip, zulipBotKey, zulipBotName, zulipBotShortName, zulipTopic,
  type ZulipBot, type ZulipFinishInput, type ZulipMirrorPending, type PeerMessage,
} from "@bbs-5000/core";

export const ZULIP_FETCH_TIMEOUT_MS = 10_000;
/** Zulip allows 200 requests a minute per account; each bot is its own account. */
export const ZULIP_MAX_POSTS = 60;
export const ZULIP_BATCH = 100;
/** Zulip's bot type for an incoming-webhook bot: it can send messages and nothing else. */
const INCOMING_WEBHOOK_BOT = 2;

export interface ZulipResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export interface ZulipMirrorDeps {
  pending(limit: number): ZulipMirrorPending | undefined;
  finish(input: ZulipFinishInput): void;
  fetch(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<ZulipResponse>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  maxPosts?: number;
}

export interface ZulipRunResult {
  status: "off" | "idle" | "done" | "stopped";
  posted: number;
  skipped: number;
  reason?: string;
}

type Answer = { status: number; body: Record<string, unknown>; headers: ZulipResponse["headers"] } | undefined;

type SendOutcome =
  | { ok: true }
  | { ok: false; kind: "bad_bot" | "no_channel" | "skip" | "stop"; reason: string };

function basic(email: string, key: string): string {
  return `Basic ${btoa(`${email}:${key}`)}`;
}

/** Zulip's own error text, cut short: it names the problem, never a key. */
function why(a: Answer): string {
  if (!a) return "Zulip unreachable";
  const msg = typeof a.body["msg"] === "string" ? (a.body["msg"] as string).slice(0, 120) : "";
  return `Zulip answered ${a.status}${msg ? `: ${msg}` : ""}`;
}

export async function runZulipMirror(deps: ZulipMirrorDeps): Promise<ZulipRunResult> {
  const batch = deps.pending(ZULIP_BATCH);
  if (!batch) return { status: "off", posted: 0, skipped: 0 };
  if (batch.messages.length === 0) return { status: "idle", posted: 0, skipped: 0 };
  const { setting } = batch;
  const api = `${setting.url}/api/v1`;
  const admin = basic(setting.email, setting.apiKey);
  const skipTopics = new Set(setting.skip);
  const bots = new Map(Object.entries(batch.bots));
  const parts = new Map(Object.entries(batch.parts));
  const cursors = new Map<string, { seq: number; part: number }>();
  const newBots = new Map<string, ZulipBot>();
  const dropBots = new Set<string>();
  const budget = deps.maxPosts ?? ZULIP_MAX_POSTS;
  let owned: { username: string; full_name: string; api_key: string }[] | undefined;
  let channelTried = false;
  let posted = 0;
  let skipped = 0;
  let stop: string | undefined;

  async function call(method: string, path: string, auth: string, form?: Record<string, string>): Promise<Answer> {
    try {
      const res = await deps.fetch(`${api}${path}`, {
        method,
        headers: {
          authorization: auth,
          ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        },
        ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { status: res.status, body: body && typeof body === "object" ? body : {}, headers: res.headers };
    } catch {
      return undefined;
    }
  }

  /** The mirror account's bots, read once per run. */
  async function ownedBots(): Promise<typeof owned | string> {
    if (owned) return owned;
    const a = await call("GET", "/bots", admin);
    if (!a || a.status !== 200 || !Array.isArray(a.body["bots"])) return `could not list the mirror's bots (${why(a)})`;
    owned = (a.body["bots"] as unknown[]).flatMap((b) => {
      const r = b as Record<string, unknown>;
      return typeof r["username"] === "string" && typeof r["full_name"] === "string" && typeof r["api_key"] === "string"
        ? [{ username: r["username"], full_name: r["full_name"], api_key: r["api_key"] }]
        : [];
    });
    return owned;
  }

  /** The bot a board author posts as: known, found again by name, or made now. */
  async function botFor(m: PeerMessage): Promise<ZulipBot | string> {
    const key = zulipBotKey(m.author, m.kind);
    const known = bots.get(key);
    if (known) return known;
    const fullName = zulipBotName(m.author, m.kind);
    const shortName = zulipBotShortName(m.author, m.kind);
    const find = async (): Promise<ZulipBot | string | undefined> => {
      const list = await ownedBots();
      if (typeof list === "string") return list;
      const hit = list?.find((b) => b.full_name === fullName || b.username.startsWith(`${shortName}-bot@`));
      return hit ? { email: hit.username, api_key: hit.api_key } : undefined;
    };
    let bot = await find();
    if (bot === undefined) {
      const made = await call("POST", "/bots", admin, {
        full_name: fullName,
        short_name: shortName,
        bot_type: String(INCOMING_WEBHOOK_BOT),
      });
      if (!made) return "Zulip unreachable";
      if (made.status === 429) return "rate limited by Zulip";
      if (made.status !== 200 && made.status !== 400) return `could not make a bot for ${m.author} (${why(made)})`;
      owned = undefined; // the list changed
      bot = await find();
      if (bot === undefined) return `could not make a bot for ${m.author} (${why(made)})`;
    }
    if (typeof bot === "string") return bot;
    bots.set(key, bot);
    newBots.set(key, bot);
    return bot;
  }

  async function send(bot: ZulipBot, m: PeerMessage, content: string): Promise<SendOutcome> {
    const a = await call("POST", "/messages", basic(bot.email, bot.api_key), {
      type: "stream",
      to: setting.channel,
      topic: zulipTopic(m.topic),
      content,
    });
    if (!a) return { ok: false, kind: "stop", reason: "Zulip unreachable" };
    if (a.status === 200 && a.body["result"] === "success") {
      await pace(deps, a.headers);
      return { ok: true };
    }
    if (a.status === 401) return { ok: false, kind: "bad_bot", reason: why(a) };
    if (a.status === 429) return { ok: false, kind: "stop", reason: "rate limited by Zulip" };
    if (a.status === 400 && a.body["code"] === "STREAM_DOES_NOT_EXIST") return { ok: false, kind: "no_channel", reason: why(a) };
    const msg = String(a.body["msg"] ?? "");
    // A refusal that names the channel or a permission is the setting's fault, not the message's.
    if (a.status === 400 && a.body["code"] === "BAD_REQUEST" && !/channel|stream|authori[sz]ed|permission/i.test(msg)) {
      return { ok: false, kind: "skip", reason: why(a) };
    }
    return { ok: false, kind: "stop", reason: why(a) };
  }

  outer: for (const m of batch.messages) {
    if (skipTopics.has(m.topic) || (m.is_system && !setting.includeSystem)) {
      cursors.set(m.topic, { seq: m.seq, part: 0 });
      parts.delete(m.topic);
      skipped++;
      continue;
    }
    const content = renderZulip(m);
    // A part count applies to the topic's first pending message only.
    let part = Math.min(parts.get(m.topic) ?? 0, content.length);
    parts.delete(m.topic);
    let botRetried = false;
    while (part < content.length) {
      if (posted >= budget) {
        stop = "post budget for this run used";
        break outer;
      }
      const bot = await botFor(m);
      if (typeof bot === "string") {
        stop = bot;
        deps.log(`zulip-mirror: stopped at #${m.topic} seq ${m.seq}: ${bot}`);
        break outer;
      }
      const out = await send(bot, m, content[part] as string);
      if (out.ok) {
        posted++;
        part++;
        if (part < content.length) cursors.set(m.topic, { seq: m.seq - 1, part });
        continue;
      }
      if (out.kind === "bad_bot" && !botRetried) {
        // The bot was deactivated or its key changed: find it again (or make a new one) once.
        botRetried = true;
        const key = zulipBotKey(m.author, m.kind);
        bots.delete(key);
        newBots.delete(key);
        dropBots.add(key);
        owned = undefined;
        deps.log(`zulip-mirror: the bot for ${m.author} was refused; finding it again`);
        continue;
      }
      if (out.kind === "no_channel" && !channelTried) {
        channelTried = true;
        const made = await call("POST", "/users/me/subscriptions", admin, { subscriptions: JSON.stringify([{ name: setting.channel }]) });
        if (made && made.status === 200) {
          deps.log(`zulip-mirror: made the channel ${setting.channel}`);
          continue;
        }
        stop = `could not make the channel ${setting.channel} (${why(made)})`;
        deps.log(`zulip-mirror: ${stop}`);
        break outer;
      }
      if (out.kind === "skip") {
        deps.log(`zulip-mirror: skipped #${m.topic} seq ${m.seq}: ${out.reason}`);
        skipped++;
        break;
      }
      stop = out.reason;
      deps.log(`zulip-mirror: stopped at #${m.topic} seq ${m.seq}: ${out.reason}`);
      break outer;
    }
    cursors.set(m.topic, { seq: m.seq, part: 0 });
  }

  deps.finish({
    cursors: [...cursors].map(([topic, c]) => ({ topic, seq: c.seq, part: c.part })),
    bots: [...newBots].map(([author, b]) => ({ author, email: b.email, api_key: b.api_key })),
    dropBots: [...dropBots].filter((k) => !newBots.has(k)),
    generation: batch.generation,
    posted,
    skipped,
    status: stop === undefined ? `ok: ${posted} posted, ${skipped} skipped` : `stopped: ${stop}`,
  });
  return stop === undefined ? { status: "done", posted, skipped } : { status: "stopped", posted, skipped, reason: stop };
}

/** Wait out Zulip's limit when it says none are left (at most 5 s). */
async function pace(deps: ZulipMirrorDeps, headers: ZulipResponse["headers"]): Promise<void> {
  if (headers.get("x-ratelimit-remaining") !== "0") return;
  await deps.sleep(1000);
}
