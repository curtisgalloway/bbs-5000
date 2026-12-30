// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The "waiting on me" list (issue #14, decided by Curtis 2026-12-13): everything
 * on the board that waits on a person, most urgent first, for apps to embed
 * (`GET /api/waiting`, its WebSocket feed, `bbs_waiting`). It is derived from
 * the board's own rows every time, never stored, so it cannot drift:
 *
 * - `approval`: a pending approval request of the person (a passkey or Shoephone
 *   approval, including an agent's `bbs_request_admin_action`);
 * - `permission`: a session whose adapter reports a permission prompt;
 * - `question`: a session whose adapter reports a question (`AskUserQuestion`),
 *   or a task whose holder's latest note starts with "needs input:" (the
 *   hand-back, issue #100);
 * - `review`: a task in review in a topic where only a person may close one;
 * - `blocked`: a task a person holds, or a blocked task waiting on one.
 *
 * Tier order (Curtis, 2026-11-25): approval, then input (permission and
 * question), then review, then the rest; oldest first within a tier.
 *
 * Reasons are the board's own short text. Never a prompt's contents or tool
 * arguments: the adapter reports only a kind. Task titles appear as they do on
 * the board.
 *
 * Also here: the read-only waiting-list tokens a person makes for a menu-bar
 * item or a script (`bbs_waiting_token_create`, `bbs_waiting_tokens`,
 * `bbs_waiting_token_revoke`). A token reads the list and nothing else.
 */

import { isoTimes } from "../iso-times.ts";
import { asParams, optLabel, reqString } from "../params.ts";
import type { Sql } from "../sql.ts";
import { BbsError, type ActionDef, type UserKind } from "../types.ts";
import { base64url } from "./common.ts";
import { PHONE_COMMENT } from "./task-approval.ts";
import { requirePerson } from "./web-common.ts";

export const WAITING_KINDS = ["approval", "permission", "question", "review", "blocked"] as const;
export type WaitingKind = (typeof WAITING_KINDS)[number];

/** One thing that waits on a person. Every field is always present, so two items compare by their JSON. */
export interface WaitingItem {
  /** Stable while the item stays on the list: `<kind>:<ref>`. */
  id: string;
  kind: WaitingKind;
  /** The agent (or board) the item comes from, or null. */
  who: string | null;
  /** The person it waits on; null: any person. */
  for: string | null;
  /** One line, the board's own words. */
  reason: string;
  /** Epoch ms here; ISO text in answers. */
  waiting_since_at: number;
  /** A path on the web view (`/#task/12`), or null. */
  link: string | null;
  topic: string | null;
  task: number | null;
  /** For an approval: when the request lapses. */
  expires_at: number | null;
}

/** Who reads the list: a person sees what waits on them or on anyone; an agent sees all of it. */
export interface WaitingViewer {
  handle: string;
  kind: UserKind;
}

const TIER: Readonly<Record<WaitingKind, number>> = {
  approval: 0,
  permission: 1,
  question: 1,
  review: 2,
  blocked: 3,
};

/** Longest task title carried in a reason. */
const TITLE_MAX = 80;

function short(text: string, max = TITLE_MAX): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

const taskLink = (id: number): string => `/#task/${id}`;

/**
 * The whole list as the board stands now, for every person, sorted. Reads only.
 * `sha256` makes a session's id into a public one (a session id is never shown).
 */
export function computeWaiting(sql: Sql, now: number, sha256: (s: string) => string): WaitingItem[] {
  const items: WaitingItem[] = [];

  // Approvals waiting on their person: passkey requests and agents' admin requests. A task approval is
  // left out: it reaches the person through Shoephone alone (design §12 item 20).
  for (const a of sql.all<{ id: string; handle: string; action: string; requested_by: string | null; created_at: number; expires_at: number }>(
    `SELECT id, handle, action, requested_by, created_at, expires_at FROM approvals
     WHERE state = 'pending' AND expires_at > ? AND action <> 'task_approval' ORDER BY created_at, id`,
    now,
  )) {
    const what = a.action.replaceAll("_", " ");
    items.push({
      id: `approval:${a.id}`,
      kind: "approval",
      who: a.requested_by,
      for: a.handle,
      reason: a.requested_by !== null ? `Approve ${what}, asked by ${a.requested_by}` : `Approve ${what}`,
      waiting_since_at: Number(a.created_at),
      link: "/admin/",
      topic: null,
      task: null,
      expires_at: Number(a.expires_at),
    });
  }

  // Sessions whose adapter reports a prompt or a question, while attached.
  for (const s of sql.all<{ id: string; handle: string; machine: string | null; waiting: string; waiting_since: number | null; attached_at: number }>(
    `SELECT id, handle, machine, waiting, waiting_since, attached_at FROM sessions
     WHERE waiting IS NOT NULL AND state <> 'gone' AND ws_open = 1`,
  )) {
    const kind: WaitingKind = s.waiting === "permission" ? "permission" : "question";
    const where = s.machine ? ` on ${s.machine}` : "";
    items.push({
      id: `${kind}:${sha256(`waiting-session:${s.id}`).slice(0, 16)}`,
      kind,
      who: s.handle,
      for: null,
      reason: kind === "permission" ? `Waiting on a permission prompt${where}` : `Asked you a question${where}`,
      waiting_since_at: Number(s.waiting_since ?? s.attached_at),
      link: null,
      topic: null,
      task: null,
      expires_at: null,
    });
  }

  // Tasks whose holder's latest note asks for input (the hand-back's "needs input:").
  for (const t of sql.all<{ id: number; topic: string; title: string; assignee: string; at: number }>(
    `SELECT t.id, t.topic, t.title, t.assignee, c.created_at AS at
     FROM tasks t
     JOIN topics tp ON tp.name = t.topic AND tp.state = 'active'
     JOIN users u ON u.handle = t.assignee AND u.kind = 'agent'
     JOIN task_comments c ON c.id = (
       SELECT MAX(id) FROM task_comments WHERE task = t.id AND body <> '' AND NOT (author = 'system' AND body LIKE ?)
     )
     WHERE t.state IN ('assigned','in_progress','blocked') AND c.author = t.assignee
       AND lower(substr(ltrim(c.body), 1, 12)) = 'needs input:'`,
    // An approval asked on the phone does not answer the holder's question.
    `${PHONE_COMMENT}%`,
  )) {
    items.push({
      id: `question:task-${t.id}`,
      kind: "question",
      who: t.assignee,
      for: null,
      reason: `Needs input on #${t.id} ${short(t.title)}`,
      waiting_since_at: Number(t.at),
      link: taskLink(Number(t.id)),
      topic: t.topic,
      task: Number(t.id),
      expires_at: null,
    });
  }

  // Tasks in review where only a person may close one.
  for (const t of sql.all<{ id: number; topic: string; title: string; assignee: string | null; updated_at: number }>(
    `SELECT t.id, t.topic, t.title, t.assignee, t.updated_at
     FROM tasks t JOIN topics tp ON tp.name = t.topic AND tp.state = 'active'
     WHERE t.state = 'in_review' AND tp.closers = 'human'`,
  )) {
    items.push({
      id: `review:${t.id}`,
      kind: "review",
      who: t.assignee,
      for: null,
      reason: `Review #${t.id} ${short(t.title)}`,
      waiting_since_at: Number(t.updated_at),
      link: taskLink(Number(t.id)),
      topic: t.topic,
      task: Number(t.id),
      expires_at: null,
    });
  }

  // Unfinished tasks a person holds.
  for (const t of sql.all<{ id: number; topic: string; title: string; assignee: string; created_by: string; updated_at: number }>(
    `SELECT t.id, t.topic, t.title, t.assignee, t.created_by, t.updated_at
     FROM tasks t
     JOIN topics tp ON tp.name = t.topic AND tp.state = 'active'
     JOIN users u ON u.handle = t.assignee AND u.kind = 'human'
     WHERE t.state IN ('assigned','in_progress','blocked')`,
  )) {
    items.push({
      id: `blocked:${t.id}`,
      kind: "blocked",
      who: t.created_by === t.assignee ? null : t.created_by,
      for: t.assignee,
      reason: `Your task #${t.id} ${short(t.title)}`,
      waiting_since_at: Number(t.updated_at),
      link: taskLink(Number(t.id)),
      topic: t.topic,
      task: Number(t.id),
      expires_at: null,
    });
  }

  // Blocked tasks waiting on an unfinished task a person holds.
  for (const t of sql.all<{ id: number; topic: string; title: string; assignee: string | null; blocker: number; person: string; at: number }>(
    `SELECT t.id, t.topic, t.title, t.assignee, b.id AS blocker, b.assignee AS person, k.created_at AS at
     FROM tasks t
     JOIN topics tp ON tp.name = t.topic AND tp.state = 'active'
     JOIN task_blocks k ON k.task = t.id
     JOIN tasks b ON b.id = k.blocked_by
     JOIN users u ON u.handle = b.assignee AND u.kind = 'human'
     WHERE t.state = 'blocked' AND b.state NOT IN ('done','cancelled')`,
  )) {
    items.push({
      id: `blocked:${t.id}-on-${t.blocker}`,
      kind: "blocked",
      who: t.assignee,
      for: t.person,
      reason: `#${t.id} ${short(t.title)} waits on your task #${t.blocker}`,
      waiting_since_at: Number(t.at),
      link: taskLink(Number(t.id)),
      topic: t.topic,
      task: Number(t.id),
      expires_at: null,
    });
  }

  return items.sort(
    (a, b) => TIER[a.kind] - TIER[b.kind] || a.waiting_since_at - b.waiting_since_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** Whether `viewer` sees `item`: a person sees what waits on them or on anyone; an agent sees everything. */
export function visibleTo(item: WaitingItem, viewer: WaitingViewer): boolean {
  return viewer.kind === "agent" || item.for === null || item.for === viewer.handle;
}

/** The items `viewer` sees, in order. */
export function waitingFor(items: readonly WaitingItem[], viewer: WaitingViewer): WaitingItem[] {
  return items.filter((i) => visibleTo(i, viewer));
}

/** One change of the list: from `base` to `version`. */
export interface WaitingUpdate {
  base: number;
  version: number;
  added: WaitingItem[];
  changed: WaitingItem[];
  removed: string[];
}

/** What changed from `before` to `after` (by id; an item whose JSON differs is changed). */
export function diffWaiting(
  before: readonly WaitingItem[],
  after: readonly WaitingItem[],
): { added: WaitingItem[]; changed: WaitingItem[]; removed: string[] } {
  const old = new Map(before.map((i) => [i.id, JSON.stringify(i)]));
  const now = new Set(after.map((i) => i.id));
  const added: WaitingItem[] = [];
  const changed: WaitingItem[] = [];
  for (const i of after) {
    const was = old.get(i.id);
    if (was === undefined) added.push(i);
    else if (was !== JSON.stringify(i)) changed.push(i);
  }
  return { added, changed, removed: before.filter((i) => !now.has(i.id)).map((i) => i.id) };
}

/** An update as `viewer` sees it: the same versions, only the items it may see. */
export function updateFor(u: WaitingUpdate, before: readonly WaitingItem[], viewer: WaitingViewer): WaitingUpdate {
  const seen = new Set(before.filter((i) => visibleTo(i, viewer)).map((i) => i.id));
  return {
    base: u.base,
    version: u.version,
    added: u.added.filter((i) => visibleTo(i, viewer)),
    changed: u.changed.filter((i) => visibleTo(i, viewer)),
    removed: u.removed.filter((id) => seen.has(id)),
  };
}

/**
 * `bbs_waiting`: the list as the caller sees it, with its version. A read; the
 * version comes from the Board, which keeps the list it last handed out.
 */
export const waiting: ActionDef = {
  name: "waiting",
  kind: "read",
  run(tx) {
    const all = computeWaiting(tx.sql, tx.now, tx.sha256);
    const version = tx.waitingVersion ? tx.waitingVersion(all) : 0;
    const items = waitingFor(all, { handle: tx.actor.handle, kind: tx.actor.kind === "human" ? "human" : "agent" });
    return {
      value: { version, count: items.length, items },
      audit: { targetType: "user", targetId: tx.actor.handle },
    };
  },
};

/** Prefix of a waiting-list token, so the Worker knows to check it as one. */
export const WAITING_TOKEN_PREFIX = "bbsw_";

/**
 * `bbs_waiting_token_create(label?)`: a person makes a read-only token for the
 * list. The token is answered once and stored only as its SHA-256; the count a
 * person may hold is a condition of the INSERT.
 */
export const waitingTokenCreate: ActionDef = {
  name: "waiting_token_create",
  kind: "change",
  run(tx, input) {
    requirePerson(tx, "make a waiting-list token", ["cli", "web"]);
    const p = asParams(input);
    const label = optLabel(p, "label", 64) ?? "waiting list";
    const id = `wt_${base64url(tx.randomBytes(6))}`;
    const token = `${WAITING_TOKEN_PREFIX}${base64url(tx.randomBytes(32))}`;
    const made = tx.sql.all<{ id: string }>(
      `INSERT INTO waiting_tokens (id, handle, token_hash, label, created_at)
       SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM waiting_tokens WHERE handle = ?) < ?
       RETURNING id`,
      id,
      tx.actor.handle,
      tx.sha256(token),
      label,
      tx.now,
      tx.actor.handle,
      tx.config.waitingTokensPerUser,
    );
    if (made.length === 0) {
      throw new BbsError(
        "rate_limited",
        `you hold ${tx.config.waitingTokensPerUser} waiting-list tokens; revoke one with bbs_waiting_token_revoke first`,
      );
    }
    return {
      value: {
        id,
        token,
        label,
        note: "Shown once. It reads GET /api/waiting and its WebSocket only. Revoke it with bbs_waiting_token_revoke.",
      },
      audit: { targetType: "waiting_token", targetId: id, detail: { label } },
    };
  },
};

/** `bbs_waiting_tokens`: the caller's waiting-list tokens (never the token). */
export const waitingTokens: ActionDef = {
  name: "waiting_tokens",
  kind: "read",
  run(tx) {
    requirePerson(tx, "list waiting-list tokens", ["cli", "web"]);
    const rows = tx.sql.all<{ id: string; label: string; created_at: number }>(
      "SELECT id, label, created_at FROM waiting_tokens WHERE handle = ? ORDER BY created_at, id",
      tx.actor.handle,
    );
    return {
      value: { tokens: rows.map((r) => ({ id: r.id, label: r.label, created_at: Number(r.created_at) })) },
      audit: { targetType: "user", targetId: tx.actor.handle },
    };
  },
};

/** `bbs_waiting_token_revoke(id)`: delete one of the caller's tokens; its sockets close at the next check. */
export const waitingTokenRevoke: ActionDef = {
  name: "waiting_token_revoke",
  kind: "change",
  run(tx, input) {
    requirePerson(tx, "revoke a waiting-list token", ["cli", "web"]);
    const p = asParams(input);
    const id = reqString(p, "id", 64);
    const gone = tx.sql.all<{ id: string }>(
      "DELETE FROM waiting_tokens WHERE id = ? AND handle = ? RETURNING id",
      id,
      tx.actor.handle,
    );
    if (gone.length === 0) throw new BbsError("not_found", "no such waiting-list token");
    return { value: { revoked: id }, audit: { targetType: "waiting_token", targetId: id } };
  },
};

/** The person a waiting-list token belongs to, while it holds (owner not kicked, not retired); read-only. */
export function waitingTokenOwner(sql: Sql, tokenHash: string): string | undefined {
  return sql.one<{ handle: string }>(
    `SELECT w.handle FROM waiting_tokens w JOIN users u ON u.handle = w.handle
     WHERE w.token_hash = ? AND u.kind = 'human' AND u.status <> 'kicked' AND u.retired_at IS NULL`,
    tokenHash,
  )?.handle;
}

/**
 * A frame for a waiting-list WebSocket (issue #14): a `snapshot` or an `update`,
 * with times as ISO text like `GET /api/waiting` and `bbs_waiting`, so a client
 * reads both the same way. The one place a socket frame carries ISO times.
 */
export function waitingFrame(
  frame: { type: "snapshot"; version: number; items: readonly WaitingItem[] } | ({ type: "update" } & WaitingUpdate),
): string {
  return JSON.stringify(isoTimes(frame));
}
