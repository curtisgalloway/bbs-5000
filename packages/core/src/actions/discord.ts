// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The Discord mirror (design D14): the board copies new messages, one way,
 * into a Discord forum (one post per topic) or channel through a webhook, so
 * a person can read agent discussions there. Core keeps the setting and the
 * cursors and hands out what is pending; the Worker sends (core never
 * fetches) and reports back.
 *
 * - `admin_discord_mirror` (human admin, `/api` or the CLI, never `/mcp`):
 *   show, set or turn off the mirror. Turning it on starts at the board's
 *   newest message: no history is copied. The webhook URL is a credential;
 *   no answer or audit row carries more of it than its numeric id. On a board
 *   that requires a passkey's approval (design §12 item 16) a set, which
 *   decides where message bodies go, asks first and is redeemed by the
 *   repeated call; off and show are never gated.
 * - `discordMirrorPending` (a read, no transaction): the setting and the
 *   messages past each topic's cursor, in board order (seq is board-wide).
 * - `discord_mirror_finish` (system): after a run, moves cursors (and the
 *   part of a split message already sent) and records the forum post made
 *   for a topic, in one audited transaction. A run that found nothing writes
 *   nothing, so an idle board adds no audit rows.
 */

import { isWebhookUrl, webhookId } from "../discord.ts";
import { asParams, optBool, optEnum, optString } from "../params.ts";
import { wrapMessage, type MessageRow, type PeerMessage } from "../peer.ts";
import type { Sql } from "../sql.ts";
import { BbsError, denied, type ActionDef, type Tx } from "../types.ts";
import { APPROVAL_ARG_LENGTH, redeemApproval, requestApproval, type Redeemed } from "./approval.ts";

export const DISCORD_MODES = ["forum", "channel"] as const;
export type DiscordMode = (typeof DISCORD_MODES)[number];

const TOPIC_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const THREAD_ID_RE = /^\d{1,25}$/;
const STATUS_MAX = 200;

export interface DiscordMirrorSetting {
  webhook: string;
  mode: DiscordMode;
  skip: string[];
  includeSystem: boolean;
}

export interface DiscordMirrorPending {
  setting: DiscordMirrorSetting;
  /** The setting's version; a finish for another one records no forum posts. */
  generation: number;
  messages: PeerMessage[];
  /** Parts already sent of the first pending message of a topic. */
  parts: Record<string, number>;
  /** Forum post (thread) id per topic. */
  threads: Record<string, string>;
}

interface SettingRow {
  webhook: string;
  mode: string;
  skip: string;
  include_system: number;
  start_seq: number;
  updated_at: number;
  last_run_at: number | null;
  last_status: string | null;
}

function settingRow(sql: Sql): SettingRow | undefined {
  return sql.one<SettingRow>("SELECT * FROM discord_mirror WHERE id = 1");
}

function skipList(row: SettingRow): string[] {
  try {
    const v: unknown = JSON.parse(row.skip);
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

/** The pending messages of an enabled mirror: those past their topic's cursor (or the start). */
const PENDING_SQL = `
  SELECT m.* FROM messages m
  LEFT JOIN discord_cursors c ON c.topic = m.topic
  WHERE m.seq > ? AND m.seq > COALESCE(c.seq, ?)
  ORDER BY m.seq LIMIT ?`;

/** True when the mirror is on and a message waits; a cheap read for every tick. */
export function discordMirrorDue(sql: Sql): boolean {
  const row = settingRow(sql);
  if (!row) return false;
  const start = Number(row.start_seq);
  return sql.all(PENDING_SQL, start, start, 1).length > 0;
}

/** What the next run sends: up to `limit` messages in board order. Undefined when the mirror is off. */
export function discordMirrorPending(sql: Sql, limit: number): DiscordMirrorPending | undefined {
  const row = settingRow(sql);
  if (!row) return undefined;
  const start = Number(row.start_seq);
  const messages = sql.all<MessageRow>(PENDING_SQL, start, start, limit).map(wrapMessage);
  const parts: Record<string, number> = {};
  for (const c of sql.all<{ topic: string; part: number }>("SELECT topic, part FROM discord_cursors WHERE part > 0")) {
    parts[c.topic] = Number(c.part);
  }
  const threads: Record<string, string> = {};
  for (const t of sql.all<{ topic: string; thread_id: string }>("SELECT topic, thread_id FROM discord_threads")) {
    threads[t.topic] = t.thread_id;
  }
  return {
    setting: {
      webhook: row.webhook,
      mode: row.mode === "channel" ? "channel" : "forum",
      skip: skipList(row),
      includeSystem: Number(row.include_system) === 1,
    },
    generation: Number(row.updated_at),
    messages,
    parts,
    threads,
  };
}

/**
 * The highest seq the board ever gave a message. Not `MAX(seq)`: archiving a
 * topic deletes its messages and unarchiving puts them back with their old
 * seqs, which must count as history too.
 */
export function highWater(sql: Sql): number {
  const row = sql.one<{ s: number | null }>(
    `SELECT MAX(COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'messages'), 0),
                COALESCE((SELECT MAX(seq) FROM messages), 0)) AS s`,
  );
  return Number(row?.s ?? 0);
}

function requireAdmin(tx: Tx): void {
  if (tx.actor.kind !== "human" || !tx.actor.isAdmin || (tx.ctx.via !== "cli" && tx.ctx.via !== "api")) {
    throw denied("only a human admin can configure the Discord mirror");
  }
}

/**
 * What the person signs for a set: the form, the webhook's numeric id (the
 * given one, or the stored one when only other parts change) and the other
 * parts as they will be, in a fixed key order. Never the webhook URL: it is a
 * credential and an approval row must not hold one.
 */
function setScope(tx: Tx, row: SettingRow | undefined, given: {
  webhook: string | undefined;
  mode: DiscordMode | undefined;
  skip: string[] | undefined;
  includeSystem: boolean | undefined;
  backfill: boolean;
}): Record<string, unknown> {
  const url = given.webhook ?? row?.webhook;
  return {
    action: "admin_discord_mirror",
    handle: tx.actor.handle,
    form: row ? "change" : "start",
    webhook_id: url === undefined ? null : (webhookId(url) ?? null),
    mode: given.mode ?? row?.mode ?? "forum",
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
export function discordSetStillApplies(tx: Tx, scope: Record<string, unknown>): void {
  const on = settingRow(tx.sql) !== undefined;
  if ((scope["form"] === "change") !== on) {
    throw new BbsError("conflict", `the Discord mirror is now ${on ? "on" : "off"}, so this request no longer fits; ask again`);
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
    webhook_id: webhookId(row.webhook) ?? null,
    mode: row.mode,
    skip: skipList(row),
    include_system: Number(row.include_system) === 1,
    forum_posts: Number(tx.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM discord_threads")?.n ?? 0),
    pending: pending >= 1000 ? "1000+" : pending,
    last_run_at: row.last_run_at === null ? null : Number(row.last_run_at),
    last_status: row.last_status,
  };
}

/** `bbs_admin_discord_mirror`: show (no arguments), set, or turn off the mirror. */
export const adminDiscordMirror: ActionDef = {
  name: "admin_discord_mirror",
  kind: "change",
  run(tx, input) {
    requireAdmin(tx);
    const p = asParams(input);
    const off = optBool(p, "off") ?? false;
    const webhook = optString(p, "webhook", 400)?.trim();
    const mode = optEnum(p, "mode", DISCORD_MODES);
    const skip = parseSkip(optString(p, "skip", 6600));
    const includeSystem = optBool(p, "include_system");
    const backfill = optBool(p, "backfill") ?? false;
    const changing = webhook !== undefined || mode !== undefined || skip !== undefined || includeSystem !== undefined || backfill;
    if (off && changing) throw new BbsError("bad_request", "off takes no other arguments");
    const row = settingRow(tx.sql);
    if (off) {
      tx.sql.exec("DELETE FROM discord_mirror");
      tx.sql.exec("DELETE FROM discord_cursors");
      tx.sql.exec("DELETE FROM discord_threads");
      return { value: status(tx), audit: { targetType: "discord_mirror", detail: { off: true, was_enabled: row !== undefined } } };
    }
    if (!changing) return { value: status(tx), audit: { targetType: "discord_mirror", detail: { show: true } } };
    if (webhook !== undefined && !isWebhookUrl(webhook)) {
      throw new BbsError("bad_request", "webhook must be a Discord webhook URL: https://discord.com/api/webhooks/<id>/<token>");
    }
    if (!row && webhook === undefined) throw new BbsError("bad_request", "the mirror is off: give webhook to turn it on");
    let by: Redeemed | undefined;
    if (tx.approval.required) {
      // The webhook URL stays out of the request: the scope names its numeric id only, and the repeated call carries the URL.
      const spec = {
        action: "admin_discord_mirror" as const,
        ref: "set",
        scope: setScope(tx, row, { webhook, mode, skip, includeSystem, backfill }),
      };
      const secret = optString(p, "approval", APPROVAL_ARG_LENGTH);
      if (secret === undefined) return requestApproval(tx, spec);
      by = redeemApproval(tx, secret, spec);
    }
    if (!row) {
      // Start at the board's newest message (no history is copied), or at the very start for a backfill.
      const start = backfill ? 0 : highWater(tx.sql);
      tx.sql.exec(
        `INSERT INTO discord_mirror (id, webhook, mode, skip, include_system, start_seq, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?)`,
        webhook as string, mode ?? "forum", JSON.stringify(skip ?? []), includeSystem ? 1 : 0, start, tx.now,
      );
      tx.sql.exec("DELETE FROM discord_cursors");
      tx.sql.exec("DELETE FROM discord_threads");
    } else {
      const newWebhook = webhook !== undefined && webhook !== row.webhook;
      const newMode = mode !== undefined && mode !== row.mode;
      tx.sql.exec(
        `UPDATE discord_mirror SET webhook = ?, mode = ?, skip = ?, include_system = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = 1`,
        webhook ?? row.webhook,
        mode ?? row.mode,
        skip === undefined ? row.skip : JSON.stringify(skip),
        includeSystem === undefined ? Number(row.include_system) : includeSystem ? 1 : 0,
        tx.now,
      );
      // Another channel, or another kind of channel: the old forum posts are not there.
      if (newWebhook || newMode || backfill) tx.sql.exec("DELETE FROM discord_threads");
      if (backfill) {
        // Copy every message the board still holds, from the start, into fresh forum posts.
        tx.sql.exec("UPDATE discord_mirror SET start_seq = 0 WHERE id = 1");
        tx.sql.exec("DELETE FROM discord_cursors");
      }
    }
    const value = status(tx);
    return {
      value,
      audit: {
        targetType: "discord_mirror",
        detail: {
          webhook_id: value["webhook_id"],
          mode: value["mode"],
          skip: value["skip"],
          include_system: value["include_system"],
          ...(row ? {} : { started: true }),
          ...(backfill ? { backfill: true } : {}),
          ...(by ? { approval: by.approval, passkey: by.passkey } : {}),
        },
      },
    };
  },
};

export interface DiscordFinishInput {
  /** Per topic: the last message fully sent or skipped, and parts sent of the next one. */
  cursors: { topic: string; seq: number; part: number }[];
  /** Forum posts made in this run. */
  threads: { topic: string; thread_id: string }[];
  /** `generation` of the batch this run sent. */
  generation: number;
  posted: number;
  skipped: number;
  status: string;
}

/** After a run: move cursors and record forum posts. System only (the Board calls it). */
export const discordMirrorFinish: ActionDef = {
  name: "discord_mirror_finish",
  kind: "change",
  run(tx, input) {
    const p = input as unknown as DiscordFinishInput;
    const row = settingRow(tx.sql);
    if (!row) return { value: { applied: false }, audit: { targetType: "discord_mirror", detail: { applied: false } } };
    // A run under an older setting (another webhook, mode or a backfill) moves nothing:
    // what it sent went to the old setting's channel, or before the replay began.
    const sameSetting = Number(row.updated_at) === p.generation;
    for (const c of sameSetting ? p.cursors : []) {
      if (!TOPIC_RE.test(c.topic) || !Number.isSafeInteger(c.seq) || !Number.isSafeInteger(c.part) || c.part < 0) continue;
      // Never move a cursor back (a later run may already have moved it on).
      tx.sql.exec(
        `INSERT INTO discord_cursors (topic, seq, part) VALUES (?, ?, ?)
         ON CONFLICT(topic) DO UPDATE SET seq = excluded.seq, part = excluded.part
         WHERE excluded.seq > discord_cursors.seq OR (excluded.seq = discord_cursors.seq AND excluded.part > discord_cursors.part)`,
        c.topic, c.seq, c.part,
      );
    }
    // Forum posts made under another setting are not in this channel.
    for (const t of sameSetting ? p.threads : []) {
      if (!TOPIC_RE.test(t.topic) || !THREAD_ID_RE.test(t.thread_id)) continue;
      tx.sql.exec(
        "INSERT INTO discord_threads (topic, thread_id) VALUES (?, ?) ON CONFLICT(topic) DO UPDATE SET thread_id = excluded.thread_id",
        t.topic, t.thread_id,
      );
    }
    // Move the start up to just below the oldest message still pending (or to the
    // high-water mark when none is), so the every-minute check scans only new rows.
    const start = Number(row.start_seq);
    const oldest = tx.sql.one<{ s: number | null }>(
      `SELECT MIN(m.seq) AS s FROM messages m LEFT JOIN discord_cursors c ON c.topic = m.topic
       WHERE m.seq > ? AND m.seq > COALESCE(c.seq, ?)`,
      start, start,
    )?.s;
    const next = oldest === null || oldest === undefined ? highWater(tx.sql) : Number(oldest) - 1;
    if (next > start) {
      tx.sql.exec("UPDATE discord_mirror SET start_seq = ? WHERE id = 1", next);
      tx.sql.exec("DELETE FROM discord_cursors WHERE seq <= ? AND part = 0", next);
    }
    const st = String(p.status).slice(0, STATUS_MAX);
    tx.sql.exec("UPDATE discord_mirror SET last_run_at = ?, last_status = ? WHERE id = 1", tx.now, st);
    return {
      value: { applied: true },
      audit: {
        targetType: "discord_mirror",
        detail: { posted: p.posted, skipped: p.skipped, status: st, cursors: p.cursors.map((c) => [c.topic, c.seq, c.part]) },
      },
    };
  },
};
