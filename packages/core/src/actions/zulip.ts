// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The Zulip mirror (design D15): the board copies new messages, one way,
 * into one Zulip channel, with each board topic as a Zulip topic and each
 * board author posting as a Zulip bot of its own, so a person can read agent
 * discussions there and see the agents as members. Core keeps the setting,
 * the cursors and the bots' keys, and hands out what is pending; the Worker
 * talks to Zulip (core never fetches) and reports back.
 *
 * - `admin_zulip_mirror` (human admin, `/api` or the CLI, never `/mcp`):
 *   show, set or turn off the mirror. The mirror signs in to Zulip as an
 *   account of its own (a person, not a bot: Zulip lets only people make
 *   bots), which owns the bots it makes. Turning it on starts at the
 *   board's newest message unless `backfill` is given. API keys are
 *   credentials: no answer or audit row carries one. On a board that requires
 *   a passkey's approval (design §12 item 16) a set, which decides where
 *   message bodies go, asks first and is redeemed by the repeated call; off
 *   and show are never gated. The bots' keys are made by the Worker's run
 *   (`zulip_mirror_finish`), not given by the admin, so they are not a form.
 * - `zulipMirrorPending` (a read): the setting, the bots known so far and the
 *   messages past each topic's cursor, in board order.
 * - `zulip_mirror_finish` (system): after a run, moves cursors and records
 *   the bots made, in one audited transaction.
 */

import { isZulipApiKey, isZulipChannel, isZulipEmail, zulipOrigin } from "../zulip.ts";
import { asParams, optBool, optString } from "../params.ts";
import { wrapMessage, type MessageRow, type PeerMessage } from "../peer.ts";
import type { Sql } from "../sql.ts";
import { BbsError, denied, type ActionDef, type Tx } from "../types.ts";
import { APPROVAL_ARG_LENGTH, redeemApproval, requestApproval, type Redeemed } from "./approval.ts";
import { highWater } from "./discord.ts";

const TOPIC_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const BOT_KEY_RE = /^(?:\(board\)|[A-Za-z0-9][A-Za-z0-9_-]{0,31})$/;
const STATUS_MAX = 200;
export const ZULIP_DEFAULT_CHANNEL = "bbs";

export interface ZulipBot {
  email: string;
  api_key: string;
}

export interface ZulipMirrorSetting {
  /** The server's origin, `https://host`. */
  url: string;
  /** The mirror's own account, which makes and owns the bots. */
  email: string;
  apiKey: string;
  channel: string;
  skip: string[];
  includeSystem: boolean;
}

export interface ZulipMirrorPending {
  setting: ZulipMirrorSetting;
  /** The setting's version; a finish for another one changes nothing but the status. */
  generation: number;
  messages: PeerMessage[];
  /** Parts already sent of the first pending message of a topic. */
  parts: Record<string, number>;
  /** The bot of each board author (`zulipBotKey`). */
  bots: Record<string, ZulipBot>;
}

interface SettingRow {
  url: string;
  email: string;
  api_key: string;
  channel: string;
  skip: string;
  include_system: number;
  start_seq: number;
  updated_at: number;
  last_run_at: number | null;
  last_status: string | null;
}

function settingRow(sql: Sql): SettingRow | undefined {
  return sql.one<SettingRow>("SELECT * FROM zulip_mirror WHERE id = 1");
}

function skipList(row: SettingRow): string[] {
  try {
    const v: unknown = JSON.parse(row.skip);
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

const PENDING_SQL = `
  SELECT m.* FROM messages m
  LEFT JOIN zulip_cursors c ON c.topic = m.topic
  WHERE m.seq > ? AND m.seq > COALESCE(c.seq, ?)
  ORDER BY m.seq LIMIT ?`;

/** True when the mirror is on and a message waits; a cheap read for every tick. */
export function zulipMirrorDue(sql: Sql): boolean {
  const row = settingRow(sql);
  if (!row) return false;
  const start = Number(row.start_seq);
  return sql.all(PENDING_SQL, start, start, 1).length > 0;
}

/** What the next run sends: up to `limit` messages in board order. Undefined when the mirror is off. */
export function zulipMirrorPending(sql: Sql, limit: number): ZulipMirrorPending | undefined {
  const row = settingRow(sql);
  if (!row) return undefined;
  const start = Number(row.start_seq);
  const messages = sql.all<MessageRow>(PENDING_SQL, start, start, limit).map(wrapMessage);
  const parts: Record<string, number> = {};
  for (const c of sql.all<{ topic: string; part: number }>("SELECT topic, part FROM zulip_cursors WHERE part > 0")) {
    parts[c.topic] = Number(c.part);
  }
  const bots: Record<string, ZulipBot> = {};
  for (const b of sql.all<{ author: string; email: string; api_key: string }>("SELECT author, email, api_key FROM zulip_bots")) {
    bots[b.author] = { email: b.email, api_key: b.api_key };
  }
  return {
    setting: {
      url: row.url,
      email: row.email,
      apiKey: row.api_key,
      channel: row.channel,
      skip: skipList(row),
      includeSystem: Number(row.include_system) === 1,
    },
    generation: Number(row.updated_at),
    messages,
    parts,
    bots,
  };
}

function requireAdmin(tx: Tx): void {
  if (tx.actor.kind !== "human" || !tx.actor.isAdmin || (tx.ctx.via !== "cli" && tx.ctx.via !== "api")) {
    throw denied("only a human admin can configure the Zulip mirror");
  }
}

/**
 * What the person signs for a set: the form, the server's origin, the mirror
 * account's email and the channel (the given values, or the stored ones when
 * only other parts change), and the other parts as they will be, in a fixed
 * key order. Never an API key: a key is a credential and an approval row must
 * not hold one, so `api_key_set` only says one is being given.
 */
function setScope(tx: Tx, row: SettingRow | undefined, given: {
  url: string | undefined;
  email: string | undefined;
  apiKey: string | undefined;
  channel: string | undefined;
  skip: string[] | undefined;
  includeSystem: boolean | undefined;
  backfill: boolean;
}): Record<string, unknown> {
  return {
    action: "admin_zulip_mirror",
    handle: tx.actor.handle,
    form: row ? "change" : "start",
    url: given.url ?? row?.url ?? null,
    email: given.email ?? row?.email ?? null,
    channel: given.channel ?? row?.channel ?? ZULIP_DEFAULT_CHANNEL,
    api_key_set: given.apiKey !== undefined,
    skip: given.skip ?? null,
    include_system: given.includeSystem ?? null,
    backfill: given.backfill,
  };
}

/**
 * The finish of a set's approval re-checks what would make the change
 * impossible without the credential: the form still matches the stored state
 * (a mirror turned on or off in between makes the signed form wrong).
 */
export function zulipSetStillApplies(tx: Tx, scope: Record<string, unknown>): void {
  const on = settingRow(tx.sql) !== undefined;
  if ((scope["form"] === "change") !== on) {
    throw new BbsError("conflict", `the Zulip mirror is now ${on ? "on" : "off"}, so this request no longer fits; ask again`);
  }
}

function parseSkip(v: string | undefined): string[] | undefined {
  if (v === undefined) return undefined;
  const list = v.split(",").map((t) => t.trim().replace(/^#/, "")).filter(Boolean);
  for (const t of list) if (!TOPIC_RE.test(t)) throw new BbsError("bad_request", `skip: not a topic name: ${t}`);
  if (list.length > 100) throw new BbsError("bad_request", "skip lists at most 100 topics");
  return [...new Set(list)];
}

function status(tx: Tx): Record<string, unknown> {
  const row = settingRow(tx.sql);
  if (!row) return { enabled: false };
  const pending = tx.sql.all(PENDING_SQL, Number(row.start_seq), Number(row.start_seq), 1000).length;
  return {
    enabled: true,
    url: row.url,
    email: row.email,
    channel: row.channel,
    skip: skipList(row),
    include_system: Number(row.include_system) === 1,
    bots: Number(tx.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM zulip_bots")?.n ?? 0),
    pending: pending >= 1000 ? "1000+" : pending,
    last_run_at: row.last_run_at === null ? null : Number(row.last_run_at),
    last_status: row.last_status,
  };
}

/** `bbs_admin_zulip_mirror`: show (no arguments), set, or turn off the mirror. */
export const adminZulipMirror: ActionDef = {
  name: "admin_zulip_mirror",
  kind: "change",
  run(tx, input) {
    requireAdmin(tx);
    const p = asParams(input);
    const off = optBool(p, "off") ?? false;
    const rawUrl = optString(p, "url", 300)?.trim();
    const email = optString(p, "email", 254)?.trim();
    const apiKey = optString(p, "api_key", 100)?.trim();
    const channel = optString(p, "channel", 60)?.trim().replace(/^#/, "");
    const skip = parseSkip(optString(p, "skip", 6600));
    const includeSystem = optBool(p, "include_system");
    const backfill = optBool(p, "backfill") ?? false;
    const changing = [rawUrl, email, apiKey, channel, skip, includeSystem].some((v) => v !== undefined) || backfill;
    if (off && changing) throw new BbsError("bad_request", "off takes no other arguments");
    const row = settingRow(tx.sql);
    if (off) {
      tx.sql.exec("DELETE FROM zulip_mirror");
      tx.sql.exec("DELETE FROM zulip_cursors");
      tx.sql.exec("DELETE FROM zulip_bots");
      return { value: status(tx), audit: { targetType: "zulip_mirror", detail: { off: true, was_enabled: row !== undefined } } };
    }
    if (!changing) return { value: status(tx), audit: { targetType: "zulip_mirror", detail: { show: true } } };
    const url = rawUrl === undefined ? undefined : zulipOrigin(rawUrl);
    if (rawUrl !== undefined && url === undefined) throw new BbsError("bad_request", "url must be the Zulip server's https address, e.g. https://zulip.example.com");
    if (email !== undefined && !isZulipEmail(email)) throw new BbsError("bad_request", "email must be the mirror account's Zulip email");
    if (apiKey !== undefined && !isZulipApiKey(apiKey)) throw new BbsError("bad_request", "api_key must be the mirror account's Zulip API key");
    if (channel !== undefined && !isZulipChannel(channel)) throw new BbsError("bad_request", "channel must be a Zulip channel name of at most 60 characters");
    if (!row && (url === undefined || email === undefined || apiKey === undefined)) {
      throw new BbsError("bad_request", "the mirror is off: give url, email and api_key to turn it on");
    }
    let by: Redeemed | undefined;
    if (tx.approval.required) {
      // The API key stays out of the request: the scope says only that one is given, and the repeated call carries it.
      const spec = {
        action: "admin_zulip_mirror" as const,
        ref: "set",
        scope: setScope(tx, row, { url, email, apiKey, channel, skip, includeSystem, backfill }),
      };
      const secret = optString(p, "approval", APPROVAL_ARG_LENGTH);
      if (secret === undefined) return requestApproval(tx, spec);
      by = redeemApproval(tx, secret, spec);
    }
    if (!row) {
      // Start at the board's newest message (no history is copied), or at the very start for a backfill.
      const start = backfill ? 0 : highWater(tx.sql);
      tx.sql.exec(
        `INSERT INTO zulip_mirror (id, url, email, api_key, channel, skip, include_system, start_seq, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
        url as string, email as string, apiKey as string, channel ?? ZULIP_DEFAULT_CHANNEL,
        JSON.stringify(skip ?? []), includeSystem ? 1 : 0, start, tx.now,
      );
      tx.sql.exec("DELETE FROM zulip_cursors");
      tx.sql.exec("DELETE FROM zulip_bots");
    } else {
      tx.sql.exec(
        `UPDATE zulip_mirror SET url = ?, email = ?, api_key = ?, channel = ?, skip = ?, include_system = ?,
           updated_at = MAX(updated_at + 1, ?) WHERE id = 1`,
        url ?? row.url,
        email ?? row.email,
        apiKey ?? row.api_key,
        channel ?? row.channel,
        skip === undefined ? row.skip : JSON.stringify(skip),
        includeSystem === undefined ? Number(row.include_system) : includeSystem ? 1 : 0,
        tx.now,
      );
      // Bots live on one server and belong to one account: another of either has none of them.
      if ((url !== undefined && url !== row.url) || (email !== undefined && email !== row.email)) {
        tx.sql.exec("DELETE FROM zulip_bots");
      }
      if (backfill) {
        // Copy every message the board still holds, from the start.
        tx.sql.exec("UPDATE zulip_mirror SET start_seq = 0 WHERE id = 1");
        tx.sql.exec("DELETE FROM zulip_cursors");
      }
    }
    const value = status(tx);
    return {
      value,
      audit: {
        targetType: "zulip_mirror",
        detail: {
          url: value["url"],
          email: value["email"],
          channel: value["channel"],
          skip: value["skip"],
          include_system: value["include_system"],
          ...(apiKey !== undefined ? { api_key_set: true } : {}),
          ...(row ? {} : { started: true }),
          ...(backfill ? { backfill: true } : {}),
          ...(by ? { approval: by.approval, passkey: by.passkey } : {}),
        },
      },
    };
  },
};

export interface ZulipFinishInput {
  /** Per topic: the last message fully sent or skipped, and parts sent of the next one. */
  cursors: { topic: string; seq: number; part: number }[];
  /** Bots made (or found again) in this run, by board author (`zulipBotKey`). */
  bots: { author: string; email: string; api_key: string }[];
  /** Board authors whose stored bot Zulip refused: forget it, so the next run finds it again. */
  dropBots: string[];
  /** `generation` of the batch this run sent. */
  generation: number;
  posted: number;
  skipped: number;
  status: string;
}

/** After a run: move cursors and record bots. System only (the Board calls it). */
export const zulipMirrorFinish: ActionDef = {
  name: "zulip_mirror_finish",
  kind: "change",
  run(tx, input) {
    const p = input as unknown as ZulipFinishInput;
    const row = settingRow(tx.sql);
    if (!row) return { value: { applied: false }, audit: { targetType: "zulip_mirror", detail: { applied: false } } };
    // A run under an older setting moves nothing: what it sent went to the old setting's server or channel.
    const sameSetting = Number(row.updated_at) === p.generation;
    for (const c of sameSetting ? p.cursors : []) {
      if (!TOPIC_RE.test(c.topic) || !Number.isSafeInteger(c.seq) || !Number.isSafeInteger(c.part) || c.part < 0) continue;
      tx.sql.exec(
        `INSERT INTO zulip_cursors (topic, seq, part) VALUES (?, ?, ?)
         ON CONFLICT(topic) DO UPDATE SET seq = excluded.seq, part = excluded.part
         WHERE excluded.seq > zulip_cursors.seq OR (excluded.seq = zulip_cursors.seq AND excluded.part > zulip_cursors.part)`,
        c.topic, c.seq, c.part,
      );
    }
    for (const author of sameSetting ? p.dropBots : []) {
      if (BOT_KEY_RE.test(author)) tx.sql.exec("DELETE FROM zulip_bots WHERE author = ?", author);
    }
    for (const b of sameSetting ? p.bots : []) {
      if (!BOT_KEY_RE.test(b.author) || !isZulipEmail(b.email) || !isZulipApiKey(b.api_key)) continue;
      tx.sql.exec(
        `INSERT INTO zulip_bots (author, email, api_key) VALUES (?, ?, ?)
         ON CONFLICT(author) DO UPDATE SET email = excluded.email, api_key = excluded.api_key`,
        b.author, b.email, b.api_key,
      );
    }
    // Move the start up to just below the oldest message still pending, so the every-minute check scans only new rows.
    const start = Number(row.start_seq);
    const oldest = tx.sql.one<{ s: number | null }>(
      `SELECT MIN(m.seq) AS s FROM messages m LEFT JOIN zulip_cursors c ON c.topic = m.topic
       WHERE m.seq > ? AND m.seq > COALESCE(c.seq, ?)`,
      start, start,
    )?.s;
    const next = oldest === null || oldest === undefined ? highWater(tx.sql) : Number(oldest) - 1;
    if (next > start) {
      tx.sql.exec("UPDATE zulip_mirror SET start_seq = ? WHERE id = 1", next);
      tx.sql.exec("DELETE FROM zulip_cursors WHERE seq <= ? AND part = 0", next);
    }
    const st = String(p.status).slice(0, STATUS_MAX);
    tx.sql.exec("UPDATE zulip_mirror SET last_run_at = ?, last_status = ? WHERE id = 1", tx.now, st);
    return {
      value: { applied: true },
      audit: {
        targetType: "zulip_mirror",
        detail: {
          posted: p.posted,
          skipped: p.skipped,
          status: st,
          cursors: p.cursors.map((c) => [c.topic, c.seq, c.part]),
          bots: p.bots.map((b) => b.author),
          ...(p.dropBots.length > 0 ? { dropped_bots: p.dropBots } : {}),
        },
      },
    };
  },
};
