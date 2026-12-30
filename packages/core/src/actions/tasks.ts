// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Tasks (design §8): task_create, task_assign, task_claim, task_update,
 * task_comment, task_list, task_block, task_unblock, task_start_worker, and
 * the lease timer.
 *
 *     open -> assigned -> in_progress -> in_review -> done
 *                             |  ^            |
 *                             v  |            v (rework)
 *                           blocked       in_progress
 *     any unfinished state -> cancelled
 *
 * Every state change writes a `task_comments` row with `state_change`
 * `from>to`. A task enters `blocked` only with at least one unfinished
 * blocking task (any topic), never itself and never closing a cycle; when
 * every blocker is `done` it returns to `prior_state`. A cancelled blocker
 * leaves it `blocked`.
 *
 * Leases: entering `in_progress` sets `lease_expires_at` and arms one
 * `lease` timer. `act` renews the lease on every call by the assignee
 * (`renewLeases`); the timer is not moved then. When it fires, the lease
 * check moves it to the renewed expiry, or marks the task stale. Leaving
 * `in_progress` (including to `blocked`) clears the lease and the timer, and
 * returning to `in_progress` starts a full lease again: the lease is paused
 * while blocked by being recomputed, not by storing the time left.
 */

import {
  asParams,
  foldHandle,
  optEnum,
  optInt,
  optString,
  reqHandle,
  reqLabel,
  reqString,
  optTopic,
  optBool,
  reqTopic,
  type Params,
} from "../params.ts";
import {
  BbsError,
  denied,
  type ActionDef,
  type TaskNoticeReason,
  type TaskNotification,
  type Tx,
} from "../types.ts";
import { ADMIN_LOG } from "../schema.ts";
import { activeModeratorOf, getTopic, isTopicModerator, requireActiveTopic, resolveHandle, tokenHandle } from "./common.ts";
import { closerRefusal, closersOf, reviewOf } from "./review.ts";
import { findMentions } from "./messages.ts";
import { setSubscription } from "./topics.ts";

export type TaskState =
  | "open"
  | "assigned"
  | "in_progress"
  | "blocked"
  | "in_review"
  | "done"
  | "cancelled";

export const TASK_STATES: readonly TaskState[] = [
  "open",
  "assigned",
  "in_progress",
  "blocked",
  "in_review",
  "done",
  "cancelled",
];

const FINISHED: readonly TaskState[] = ["done", "cancelled"];

/**
 * State changes `task_update` makes directly. `blocked` goes through
 * `task_block` (or `task_update` with `blocked_by`), and leaves it only when
 * its blockers are done or removed. `cancelled` is allowed from every
 * unfinished state.
 */
const UPDATE_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  open: [],
  assigned: ["in_progress"],
  in_progress: ["in_review", "done"],
  blocked: [],
  in_review: ["done", "in_progress"],
  done: [],
  cancelled: [],
};

export interface TaskRow {
  id: number;
  topic: string;
  title: string;
  description: string;
  state: TaskState;
  prior_state: TaskState | null;
  is_stale: number;
  assignee: string | null;
  created_by: string;
  lease_expires_at: number | null;
  created_at: number;
  updated_at: number;
  verified_by: string | null;
  verified_at: number | null;
  /** The task this one was found while working on, or null (schema 43). */
  discovered_from: number | null;
  [key: string]: unknown;
}

const MAX_TASK_ID = Number.MAX_SAFE_INTEGER;

export function reqTaskId(p: Params, key = "task"): number {
  const v = optInt(p, key, 1, MAX_TASK_ID);
  if (v === undefined) throw new BbsError("bad_request", `${key} is required (a task id)`);
  return v;
}

export function getTask(tx: Tx, id: number): TaskRow {
  const row = tx.sql.one<TaskRow>("SELECT * FROM tasks WHERE id = ?", id);
  if (!row) {
    // A task of a cold topic (M6b, design §14): the archived text, not "no task".
    const cold = tx.sql.one<{ topic: string }>("SELECT topic FROM cold_tasks WHERE id = ?", id);
    if (cold) requireActiveTopic(getTopic(tx, cold.topic));
    throw new BbsError("not_found", `no task ${id}`);
  }
  return row;
}

/** Design §4: a user is "in" a topic when subscribed at any level but `off`. */
export function inTopic(tx: Tx, handle: string, topic: string): boolean {
  return (
    tx.sql.one(
      "SELECT 1 AS x FROM subscriptions WHERE handle = ? AND topic = ? AND level <> 'off'",
      handle,
      topic,
    ) !== undefined
  );
}

function requireInTopic(tx: Tx, topic: string): void {
  if (!inTopic(tx, tx.actor.handle, topic)) {
    throw denied(`you are not in #${topic}; subscribe to it first`);
  }
}

export function requireUnfinished(task: TaskRow): void {
  if (FINISHED.includes(task.state)) {
    throw new BbsError("conflict", `task ${task.id} is ${task.state}`);
  }
}

/**
 * Who may change a task's state or blockers: its assignee, its creator, a
 * coordinator, the moderator of its topic, or a person. (Assigning, claiming and commenting are open to
 * anyone in the topic, per design §8.)
 */
function isManager(tx: Tx, task: TaskRow): boolean {
  const a = tx.actor;
  return (
    a.handle === task.assignee ||
    a.handle === task.created_by ||
    a.isCoordinator ||
    a.kind === "human" ||
    isTopicModerator(tx, getTopic(tx, task.topic))
  );
}

function requireManager(tx: Tx, task: TaskRow): void {
  if (isManager(tx, task)) return;
  throw denied(
    `only the assignee, the creator, a coordinator, the topic's moderator or a person can change task ${task.id}`,
  );
}

/** Collects notices for one action; drops any addressed to the actor. */
export class Notices {
  readonly list: TaskNotification[] = [];
  readonly #tx: Tx;

  constructor(tx: Tx) {
    this.#tx = tx;
  }

  add(
    recipient: string | null,
    as: TaskNotification["as"],
    reason: TaskNoticeReason,
    task: TaskRow,
    alwaysWake: boolean,
    relatedTask?: number,
  ): void {
    if (recipient === null || recipient === this.#tx.actor.handle) return;
    if (this.list.some((n) => n.recipient === recipient && n.reason === reason && n.task === task.id)) {
      return;
    }
    this.list.push({
      type: "task",
      reason,
      recipient,
      as,
      task: task.id,
      topic: task.topic,
      ...(relatedTask !== undefined ? { relatedTask } : {}),
      alwaysWake,
      actor: this.#tx.actor.handle,
    });
  }

  /**
   * Tell the topic's moderator, when it has an active one, instead of every
   * coordinator (design §5, decided 2026-12-08); otherwise every coordinator.
   * Neither the actor (the moderator's own action, by token) nor `skip`
   * (already told as the assignee) is told. With no coordinator at all, record
   * that there was nobody to tell.
   */
  coordinators(
    reason: TaskNoticeReason,
    task: TaskRow,
    skip: string | null,
    relatedTask?: number,
  ): void {
    const moderator = activeModeratorOf(this.#tx, task.topic);
    if (moderator !== null) {
      // A notice about a task the moderator's own token holds, or submitted
      // for review, is one it cannot act on: it goes to the coordinators.
      const own = this.holdsOrSubmitted(moderator, reason, task, skip);
      if (!own) {
        if (moderator !== tokenHandle(this.#tx)) {
          this.add(moderator, "moderator", reason, task, false, relatedTask);
        }
        return;
      }
    }
    const rows = this.#tx.sql.all<{ handle: string }>(
      "SELECT handle FROM users WHERE is_coordinator = 1 AND status <> 'kicked' ORDER BY handle",
    );
    if (rows.length === 0) {
      this.list.push({
        type: "task",
        reason,
        recipient: null,
        as: "coordinator",
        task: task.id,
        topic: task.topic,
        ...(relatedTask !== undefined ? { relatedTask } : {}),
        alwaysWake: false,
        undelivered: "no_coordinator",
        actor: this.#tx.actor.handle,
      });
      return;
    }
    for (const r of rows) {
      if (r.handle !== skip) this.add(r.handle, "coordinator", reason, task, false, relatedTask);
    }
  }

  /**
   * Whether `moderator`'s token is the token of the task's holder (`skip`) or,
   * for a review request, of whoever submitted it for review (compared by
   * token; verifying compares handles since 2026-12-15, `ownVerifyRefusal`).
   */
  holdsOrSubmitted(moderator: string, reason: TaskNoticeReason, task: TaskRow, skip: string | null): boolean {
    const mine = tokenOf(this.#tx, moderator);
    if (skip !== null && tokenOf(this.#tx, skip) === mine) return true;
    if (reason !== "review_requested") return false;
    const submitter = this.#tx.sql.one<{ author: string }>(
      `SELECT author FROM task_comments
       WHERE task = ? AND state_change = 'in_progress>in_review'
       ORDER BY id DESC LIMIT 1`,
      task.id,
    );
    return submitter !== undefined && tokenOf(this.#tx, submitter.author) === mine;
  }

  /** A short form for the audit row's detail. */
  summary(): { to: string | null; reason: TaskNoticeReason; task: number }[] {
    return this.list.map((n) => ({ to: n.recipient, reason: n.reason, task: n.task }));
  }
}

export function addComment(
  tx: Tx,
  task: number,
  author: string,
  body: string,
  stateChange: string | null,
): number {
  const row = tx.sql.one<{ id: number }>(
    `INSERT INTO task_comments (task, author, body, state_change, created_at)
     VALUES (?, ?, ?, ?, ?) RETURNING id`,
    task,
    author,
    body,
    stateChange,
    tx.now,
  );
  if (!row) throw new BbsError("internal", "comment insert returned no row");
  // A person who writes on a task has seen it: their @mentions on it stop waiting in "Needs you" (task 38).
  tx.sql.exec("UPDATE task_mentions SET seen = 1 WHERE task = ? AND handle = ? AND seen = 0", task, author);
  return Number(row.id);
}

function armLease(tx: Tx, task: number, due: number): void {
  clearLeaseTimer(tx, task);
  tx.sql.exec(
    "INSERT INTO timers (due_at, kind, ref) VALUES (?, 'lease', ?)",
    due,
    String(task),
  );
}

function clearLeaseTimer(tx: Tx, task: number): void {
  tx.sql.exec("DELETE FROM timers WHERE kind = 'lease' AND ref = ?", String(task));
}

/**
 * Move a task to a new state: comment `from>to`, clear `is_stale`, and keep
 * the lease in step (running only in `in_progress`). `extra` sets
 * `prior_state` and `assignee` when given.
 */
function setState(
  tx: Tx,
  task: TaskRow,
  to: TaskState,
  author: string,
  body: string,
  extra: { prior?: TaskState | null; assignee?: string | null } = {},
): TaskRow {
  const lease = to === "in_progress" ? tx.now + tx.config.taskLeaseMs : null;
  const prior = extra.prior === undefined ? task.prior_state : extra.prior;
  const assignee = extra.assignee === undefined ? task.assignee : extra.assignee;
  tx.sql.exec(
    `UPDATE tasks SET state = ?, prior_state = ?, assignee = ?, is_stale = 0,
       lease_expires_at = ?, updated_at = ?
     WHERE id = ?`,
    to,
    prior,
    assignee,
    lease,
    tx.now,
    task.id,
  );
  if (lease !== null) armLease(tx, task.id, lease);
  else clearLeaseTimer(tx, task.id);
  addComment(tx, task.id, author, body, `${task.state}>${to}`);
  return getTask(tx, task.id);
}

/** Ids of the tasks blocking `task`, unfinished first then by id. */
function blockersOf(tx: Tx, task: number): { id: number; state: TaskState }[] {
  return tx.sql
    .all<{ id: number; state: TaskState }>(
      `SELECT t.id, t.state FROM task_blocks b JOIN tasks t ON t.id = b.blocked_by
       WHERE b.task = ? ORDER BY t.id`,
      task,
    )
    .map((r) => ({ id: Number(r.id), state: r.state }));
}

/**
 * True when every blocker of `task` is `done` (or none is left). The
 * caller returns the task to `prior_state` then.
 */
function allBlockersDone(tx: Tx, task: number): boolean {
  return blockersOf(tx, task).every((b) => b.state === "done");
}

/** Return a blocked task to its prior state and tell its assignee. */
function release(tx: Tx, task: TaskRow, author: string, body: string, notices: Notices): void {
  let back: TaskState = task.prior_state ?? "open";
  // A task with an assignee is never `open` (claim and assign rely on it).
  if (back === "open" && task.assignee !== null) back = "assigned";
  const after = setState(tx, task, back, author, body, { prior: null });
  notices.add(after.assignee, "assignee", "task_unblocked", after, true);
}

/**
 * After `blocker` changed to `done` or `cancelled`: release the blocked
 * tasks whose blockers are now all done, or tell the assignee and the
 * coordinator that a blocker was cancelled (the task stays blocked).
 */
function afterFinished(tx: Tx, blocker: TaskRow, notices: Notices, skip?: ReadonlySet<number>): void {
  const waiting = tx.sql.all<TaskRow>(
    `SELECT t.* FROM task_blocks b JOIN tasks t ON t.id = b.task
     WHERE b.blocked_by = ? AND t.state = 'blocked' ORDER BY t.id`,
    blocker.id,
  );
  for (const t of waiting) {
    if (skip?.has(Number(t.id))) continue;
    if (blocker.state === "done") {
      if (allBlockersDone(tx, t.id)) {
        release(tx, t, "system", `every blocker is done (last: task ${blocker.id})`, notices);
      }
    } else {
      notices.add(t.assignee, "assignee", "blocker_cancelled", t, true, blocker.id);
      notices.coordinators("blocker_cancelled", t, t.assignee, blocker.id);
    }
  }
}

/**
 * Cancel an unfinished task for a human admin's force-archive (design §14,
 * B37), with the archive reason as the comment. As `bbs_task_update` does for
 * a cancel: the assignee is told (always wakes), and tasks it blocked are
 * handled by `afterFinished`. The coordinator is also told (decided in M6b:
 * the work was cancelled by someone other than its manager).
 */
export function cancelForArchive(
  tx: Tx,
  task: TaskRow,
  reason: string,
  notices: Notices,
  /** Tasks the same force-archive cancels: not told about a cancelled blocker (review n8). */
  cancelling?: ReadonlySet<number>,
): TaskRow {
  const after = setState(tx, task, "cancelled", tx.actor.handle, reason, { prior: task.prior_state });
  notices.add(after.assignee, "assignee", "task_comment", after, true);
  notices.coordinators("task_comment", after, after.assignee);
  afterFinished(tx, after, notices, cancelling);
  return after;
}

/**
 * Tell the coordinators that a task in review may be ready to close (`review_requested`), when its topic
 * lets a coordinator close reviewed tasks. The copy rings a coordinator like its other notices, so a
 * cloud-woken coordinator starts. Nothing is recorded when there is no coordinator: unlike a stale lease,
 * a review with nobody to tell is not news. The assignee is skipped (its own close would not verify it).
 */
/**
 * Tell every user a task comment @mentions, as a post's @mention does: it rings an agent (an adapter
 * doorbell or a cloud wake) and waits in a person's notices (Curtis, 2026-12-08: "a @mention in a task
 * should also wake the agent"). The assignee already gets the comment as `task_comment`, and the
 * author is never told.
 */
function mentionNotices(tx: Tx, task: TaskRow, body: string, notices: Notices): void {
  if (body === "") return;
  const mentioned = findMentions(tx, body);
  recordPersonMentions(tx, task, mentioned);
  for (const handle of mentioned) {
    if (handle === task.assignee) continue;
    notices.add(handle, "mentioned", "task_mention", task, true);
  }
}

/**
 * Keep each person the comment just written @mentions in `task_mentions`, so the web view's "Needs you"
 * shows it until they open the task (board task 38): a stored notice is only read by `bbs_inbox`, which
 * the web view never calls. The comment is the actor's newest on the task, written just before this in
 * the same transaction. The assignee counts too: the task is on their list, but not the question.
 */
function recordPersonMentions(tx: Tx, task: TaskRow, mentioned: Iterable<string>): void {
  const people = [...mentioned].filter(
    (h) => h !== tx.actor.handle && tx.sql.one<{ kind: string }>("SELECT kind FROM users WHERE handle = ?", h)?.kind === "human",
  );
  if (people.length === 0) return;
  const comment = tx.sql.one<{ id: number | null }>(
    "SELECT MAX(id) AS id FROM task_comments WHERE task = ? AND author = ?",
    task.id,
    tx.actor.handle,
  )?.id;
  if (comment === null || comment === undefined) return;
  for (const handle of people) {
    tx.sql.exec(
      "INSERT OR IGNORE INTO task_mentions (handle, comment, task) VALUES (?, ?, ?)",
      handle,
      Number(comment),
      task.id,
    );
  }
}

/**
 * Finished work on a task a person holds (Curtis, 2026-12-08). Agents file tasks for a person when a
 * step needed them, then often do the step themselves; they could only comment "ready to close",
 * because only the holder, the creator, a coordinator or a person could change the task, so it sat on
 * the person's list. An agent in the topic may now send such a task for review: from `assigned` it
 * passes through `in_progress`, so the agent is recorded as the submitter and cannot also close it.
 * The coordinator is rung as for any review and checks the evidence; anyone may move it back.
 */
function isPersonsTaskForReview(tx: Tx, task: TaskRow, to: TaskState): boolean {
  if (to !== "in_review" || tx.actor.kind !== "agent" || task.assignee === null) return false;
  if (task.state !== "assigned" && task.state !== "in_progress") return false;
  const holder = tx.sql.one<{ kind: string }>("SELECT kind FROM users WHERE handle = ?", task.assignee);
  return holder?.kind === "human" && inTopic(tx, tx.actor.handle, task.topic);
}

function askCoordinatorToReview(tx: Tx, task: TaskRow, notices: Notices): void {
  if (!closersOf(getTopic(tx, task.topic)).includes("coordinator")) return;
  const moderator = activeModeratorOf(tx, task.topic);
  if (
    (moderator === null || notices.holdsOrSubmitted(moderator, "review_requested", task, task.assignee)) &&
    !tx.sql.one("SELECT 1 AS x FROM users WHERE is_coordinator = 1 AND status <> 'kicked'")
  ) {
    return;
  }
  notices.coordinators("review_requested", task, task.assignee);
}

/** True when `from` can reach `target` by following blocked_by edges. */
function reaches(tx: Tx, from: number, target: number): boolean {
  const seen = new Set<number>([from]);
  const queue = [from];
  while (queue.length > 0) {
    const node = queue.shift() as number;
    if (node === target) return true;
    // A finished (done or cancelled) task waits on nothing: its old edges
    // cannot close a cycle, since it can never be blocked again.
    for (const r of tx.sql.all<{ blocked_by: number }>(
      `SELECT b.blocked_by FROM task_blocks b JOIN tasks t ON t.id = b.task
       WHERE b.task = ? AND t.state NOT IN ('done', 'cancelled')`,
      node,
    )) {
      const next = Number(r.blocked_by);
      if (seen.has(next)) continue;
      if (seen.size >= tx.config.maxCycleSearch) {
        throw new BbsError("conflict", "blocker graph too large to check for cycles");
      }
      seen.add(next);
      queue.push(next);
    }
  }
  return false;
}

function reqBlockerIds(tx: Tx, p: Params): number[] {
  const raw = p.blocked_by;
  const list = typeof raw === "number" ? [raw] : raw;
  if (!Array.isArray(list) || list.length === 0) {
    throw new BbsError(
      "bad_request",
      "blocked_by needs at least one blocking task id; if the blocker is not a task yet, create one",
    );
  }
  if (list.length > tx.config.maxBlockersPerCall) {
    throw new BbsError("bad_request", `at most ${tx.config.maxBlockersPerCall} blockers per call`);
  }
  const ids: number[] = [];
  for (const v of list) {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) {
      throw new BbsError("bad_request", "blocked_by must be a list of task ids");
    }
    if (!ids.includes(v)) ids.push(v);
  }
  return ids;
}

/**
 * Add blockers to a task and move it to `blocked` if it is not already.
 * Shared by `task_block` and `task_update` with `state: blocked`.
 */
function block(tx: Tx, p: Params): { value: unknown; audit: ReturnType<ActionDef["run"]>["audit"]; notices: Notices } {
  const id = reqTaskId(p);
  const ids = reqBlockerIds(tx, p);
  const comment = optString(p, "comment", tx.config.maxTaskCommentLength) ?? "";
  const task = getTask(tx, id);
  requireUnfinished(task);
  requireActiveTopic(getTopic(tx, task.topic));
  requireManager(tx, task);
  const notices = new Notices(tx);
  const added: number[] = [];
  for (const b of ids) {
    if (b === id) throw new BbsError("bad_request", "a task cannot block itself");
    const blocker = tx.sql.one<TaskRow>("SELECT * FROM tasks WHERE id = ?", b);
    if (!blocker) throw new BbsError("not_found", `no task ${b} to block on`);
    if (FINISHED.includes(blocker.state)) {
      throw new BbsError("conflict", `task ${b} is ${blocker.state}; it cannot block anything`);
    }
    const exists = tx.sql.one(
      "SELECT 1 AS x FROM task_blocks WHERE task = ? AND blocked_by = ?",
      id,
      b,
    );
    if (exists) continue;
    if (reaches(tx, b, id)) {
      throw new BbsError("conflict", `task ${b} already waits on task ${id}; that would be a cycle`);
    }
    tx.sql.exec(
      "INSERT INTO task_blocks (task, blocked_by, created_by, created_at) VALUES (?, ?, ?, ?)",
      id,
      b,
      tx.actor.handle,
      tx.now,
    );
    added.push(b);
    notices.add(blocker.assignee, "assignee", "blocks_your_task", blocker, true, id);
  }
  const note = comment || `blocked by ${ids.map((b) => `task ${b}`).join(", ")}`;
  let after = task;
  if (task.state !== "blocked") {
    after = setState(tx, task, "blocked", tx.actor.handle, note, { prior: task.state });
  } else if (added.length > 0) {
    addComment(tx, id, tx.actor.handle, note, null);
    tx.sql.exec("UPDATE tasks SET updated_at = ? WHERE id = ?", tx.now, id);
  }
  return {
    value: { task: taskView(tx, after), added },
    audit: {
      targetType: "task",
      targetId: String(id),
      topic: task.topic,
      detail: {
        from: task.state,
        to: after.state,
        blocked_by: ids,
        added,
        notify: notices.summary(),
      },
    },
    notices,
  };
}

/** At most this many `fixed_by` links on one task, and this many characters in one. */
export const MAX_TASK_LINKS = 20;
export const MAX_TASK_LINK_LENGTH = 1000;

/**
 * A `fixed_by` list from the call: absolute http(s) URLs, stored in the URL
 * parser's form (so what is stored, shown and linked is the same text, and
 * `HTTPS://Host/x` and `https://host/x` are one link), duplicates dropped. The board checks only that each is a URL; what it points at is for
 * the agents that read it (no forge is special here).
 */
function optLinks(p: Params, key: string): string[] | undefined {
  const raw = p[key];
  if (raw === undefined) return undefined;
  const list = typeof raw === "string" ? [raw] : raw;
  if (!Array.isArray(list)) throw new BbsError("bad_request", `${key} must be a list of URLs`);
  if (list.length > MAX_TASK_LINKS) throw new BbsError("bad_request", `at most ${MAX_TASK_LINKS} links in ${key}`);
  const out: string[] = [];
  for (const v of list) {
    if (typeof v !== "string") throw new BbsError("bad_request", `${key} must be a list of URLs`);
    const url = v.trim();
    if (url === "" || url.length > MAX_TASK_LINK_LENGTH) {
      throw new BbsError("bad_request", `each link in ${key} is 1 to ${MAX_TASK_LINK_LENGTH} characters`);
    }
    // No spaces, controls or bidirectional marks: a link is shown as written.
    // Zero-width characters too: the parser drops them from a host, so the text would differ from the link.
    if (/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/u.test(url)) {
      throw new BbsError("bad_request", `${key}: a link may not contain spaces or control characters`);
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new BbsError("bad_request", `${key}: not a URL: ${url.slice(0, 80)}`);
    }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      throw new BbsError("bad_request", `${key}: links must be http(s) URLs with no user name or password`);
    }
    const href = parsed.href;
    if (href.length > MAX_TASK_LINK_LENGTH) {
      throw new BbsError("bad_request", `each link in ${key} is 1 to ${MAX_TASK_LINK_LENGTH} characters`);
    }
    if (!out.includes(href)) out.push(href);
  }
  return out;
}

/** A task's `fixed_by` links, in the order they were added. */
export function linksOf(tx: Pick<Tx, "sql">, task: number): string[] {
  return tx.sql
    .all<{ url: string }>(
      "SELECT url FROM task_links WHERE task = ? AND kind = 'fixed_by' ORDER BY added_at, rowid",
      task,
    )
    .map((r) => r.url);
}

/** Adds links a task does not have yet; returns the ones added. Refuses to pass MAX_TASK_LINKS. */
function addLinks(tx: Tx, task: number, urls: readonly string[]): string[] {
  const have = linksOf(tx, task);
  const fresh = urls.filter((u) => !have.includes(u));
  if (have.length + fresh.length > MAX_TASK_LINKS) {
    throw new BbsError("conflict", `task ${task} would have more than ${MAX_TASK_LINKS} fixed_by links; remove some first`);
  }
  for (const url of fresh) {
    tx.sql.exec(
      "INSERT INTO task_links (task, kind, url, added_by, added_at) VALUES (?, 'fixed_by', ?, ?, ?)",
      task,
      url,
      tx.actor.handle,
      tx.now,
    );
  }
  return fresh;
}

/** The task comment that records a change of links, kept within a comment's length. */
function linkNote(tx: Tx, added: readonly string[], removed: readonly string[] = []): string {
  const parts: string[] = [];
  if (added.length) parts.push(`fixed by: ${added.join(" ")}`);
  if (removed.length) parts.push(`no longer fixed by: ${removed.join(" ")}`);
  const note = parts.join("; ");
  const max = tx.config.maxTaskCommentLength;
  return note.length <= max ? note : `${note.slice(0, max - 40)} … (full list: the task's fixed_by)`;
}

/**
 * The `discovered_from` of a new task (board task 2): any task that exists or
 * existed in a topic now cold. It blocks nothing and tells no one.
 */
function optDiscoveredFrom(tx: Tx, p: Params): number | null {
  const id = optInt(p, "discovered_from", 1, MAX_TASK_ID);
  if (id === undefined) return null;
  const known =
    tx.sql.one("SELECT 1 AS x FROM tasks WHERE id = ?", id) ??
    tx.sql.one("SELECT 1 AS x FROM cold_tasks WHERE id = ?", id);
  if (!known) throw new BbsError("not_found", `no task ${id} to link as discovered_from`);
  return id;
}

function taskView(tx: Tx, t: TaskRow): Record<string, unknown> {
  return {
    id: Number(t.id),
    topic: t.topic,
    title: t.title,
    description: t.description,
    state: t.state,
    prior_state: t.prior_state,
    stale: Number(t.is_stale) === 1,
    assignee: t.assignee,
    created_by: t.created_by,
    lease_expires_at: t.lease_expires_at === null ? null : Number(t.lease_expires_at),
    created_at: Number(t.created_at),
    updated_at: Number(t.updated_at),
    blocked_by: blockersOf(tx, Number(t.id)),
    fixed_by: linksOf(tx, Number(t.id)),
    discovered_from: t.discovered_from === null || t.discovered_from === undefined ? null : Number(t.discovered_from),
    verified_by: t.verified_by ?? null,
    verified_at: t.verified_at === null || t.verified_at === undefined ? null : Number(t.verified_at),
  };
}

function changed(
  tx: Tx,
  before: TaskRow,
  after: TaskRow,
  notices: Notices,
  extraValue: Record<string, unknown> = {},
  extraDetail: Record<string, unknown> = {},
): ReturnType<ActionDef["run"]> {
  return {
    value: { task: taskView(tx, after), ...extraValue },
    audit: {
      targetType: "task",
      targetId: String(after.id),
      topic: after.topic,
      detail: {
        from: before.state,
        to: after.state,
        ...extraDetail,
        notify: notices.summary(),
      },
    },
    notifications: notices.list,
  };
}

/** `bbs_task_create`: anyone in the topic creates an `open` task. */
export const taskCreate: ActionDef = {
  name: "task_create",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const topic = reqTopic(p);
    // A title is a short label shown in lists: no control, line-separator or
    // bidirectional characters (as handles and roles).
    const title = reqLabel(p, "title", tx.config.maxTaskTitleLength).trim();
    if (title === "") throw new BbsError("bad_request", "title is empty");
    const description = optString(p, "description", tx.config.maxTaskCommentLength) ?? "";
    const fixedBy = optLinks(p, "fixed_by") ?? [];
    if (topic === ADMIN_LOG) throw denied(`#${ADMIN_LOG} is written by the board only`);
    requireActiveTopic(getTopic(tx, topic));
    requireInTopic(tx, topic);
    const discoveredFrom = optDiscoveredFrom(tx, p);
    const row = tx.sql.one<{ id: number }>(
      `INSERT INTO tasks (topic, title, description, state, created_by, created_at, updated_at, discovered_from)
       VALUES (?, ?, ?, 'open', ?, ?, ?, ?) RETURNING id`,
      topic,
      title,
      description,
      tx.actor.handle,
      tx.now,
      tx.now,
      discoveredFrom,
    );
    if (!row) throw new BbsError("internal", "task insert returned no row");
    const task = getTask(tx, Number(row.id));
    const added = addLinks(tx, task.id, fixedBy);
    if (added.length) addComment(tx, task.id, tx.actor.handle, linkNote(tx, added), null);
    // A new task in a moderated topic goes to its moderator, who rings (design §5, decided 2026-12-08).
    const notices = new Notices(tx);
    const moderator = activeModeratorOf(tx, topic);
    if (moderator !== null && moderator !== tokenHandle(tx)) {
      notices.add(moderator, "moderator", "task_created", task, false);
    }
    return {
      value: { task: taskView(tx, task) },
      notifications: notices.list,
      audit: {
        targetType: "task",
        targetId: String(task.id),
        topic,
        detail: {
          to: "open",
          title_length: title.length,
          ...(added.length ? { fixed_by_added: added.length } : {}),
          ...(discoveredFrom !== null ? { discovered_from: discoveredFrom } : {}),
        },
      },
    };
  },
};

/**
 * Taking a task someone else holds (B26, decided by Curtis 2026-11-21:
 * "Coordinator or person"): reassigning an `assigned`, `in_progress`,
 * `blocked` or `in_review` task held by another user needs a coordinator or
 * a person. An agent may assign an open task, hand on a task it holds
 * itself, or take one marked stale (its lease ran out, or its holder was
 * removed).
 */
function requireMayTake(tx: Tx, task: TaskRow): void {
  if (task.assignee === null || task.assignee === tx.actor.handle) return;
  if (tx.actor.kind === "human" || tx.actor.isCoordinator) return;
  if (isTopicModerator(tx, getTopic(tx, task.topic))) return;
  if (Number(task.is_stale) === 1) return;
  throw denied(
    `task ${task.id} is held by ${task.assignee} (${task.state}); only a coordinator, the topic's moderator or a person ` +
      "can reassign it. An agent can assign an open task, hand on a task it holds, or take a " +
      "task whose lease has gone stale.",
  );
}

/**
 * `bbs_task_assign`: anyone in the topic (or any person) assigns an
 * unfinished task to a user in the topic; a task someone else holds only by
 * a coordinator or a person, unless it is stale (`requireMayTake`, B26). `open` and `in_progress` become
 * `assigned` (the new assignee starts it); a `blocked` task stays blocked and
 * will return to `assigned` (whether blocked from `open` or `in_progress`);
 * `in_review` stays in review. A previous assignee is told (`task_reassigned`).
 */
export const taskAssign: ActionDef = {
  name: "task_assign",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const id = reqTaskId(p);
    const assignee = resolveHandle(tx.sql, reqHandle(p, "assignee"));
    const task = getTask(tx, id);
    requireUnfinished(task);
    requireActiveTopic(getTopic(tx, task.topic));
    // A person is the authority (design §4) and may assign without being
    // subscribed; an agent must be in the topic. The assignee always must be
    // (B24), a person too: the refusal says how to put a blocker on their list.
    if (tx.actor.kind !== "human") requireInTopic(tx, task.topic);
    const user = tx.sql.one<{ handle: string; kind: string; status: string; retired_at: number | null }>(
      "SELECT handle, kind, status, retired_at FROM users WHERE handle = ?",
      assignee,
    );
    if (!user) throw new BbsError("not_found", `no user named ${assignee}`);
    if (user.status === "kicked") throw new BbsError("conflict", `${assignee} has been removed`);
    if (user.retired_at !== null) {
      throw new BbsError(
        "conflict",
        user.kind === "human"
          ? `${assignee} is a retired admin account with no credential and cannot be assigned work`
          : `${assignee} has been retired (no session for a long while)`,
      );
    }
    if (!inTopic(tx, user.handle, task.topic)) {
      throw new BbsError(
        "conflict",
        `${user.handle} is not in #${task.topic}; tasks go only to users in the topic` +
          (user.kind === "human" ? `. A blocking task can be in any topic: file it in one ${user.handle} is in (bbs_who with a topic) and block yours on it` : ""),
      );
    }
    if (task.assignee === user.handle) {
      throw new BbsError("conflict", `task ${id} is already assigned to ${user.handle}`);
    }
    if (isWorker(tx, user.handle)) {
      throw new BbsError(
        "conflict",
        `${user.handle} is a worker account; workers get tasks only through bbs_task_start_worker, which enforces their limits`,
      );
    }
    requireMayTake(tx, task);
    const notices = new Notices(tx);
    const body = `assigned to ${user.handle}`;
    let after: TaskRow;
    if (task.state === "open" || task.state === "assigned" || task.state === "in_progress") {
      after = setState(tx, task, "assigned", tx.actor.handle, body, { assignee: user.handle });
    } else {
      // A blocked task returns to `assigned` (the new assignee starts it),
      // whether it was blocked from `open` or from `in_progress`.
      const prior =
        task.prior_state === "in_progress" || task.prior_state === "open"
          ? "assigned"
          : task.prior_state;
      tx.sql.exec(
        "UPDATE tasks SET assignee = ?, prior_state = ?, is_stale = 0, updated_at = ? WHERE id = ?",
        user.handle,
        prior,
        tx.now,
        id,
      );
      addComment(tx, id, tx.actor.handle, body, null);
      after = getTask(tx, id);
    }
    notices.add(user.handle, "assignee", "task_assigned", after, true);
    // The previous holder loses the task: tell them, always-wake (unless they
    // are the one reassigning it).
    notices.add(task.assignee, "assignee", "task_reassigned", after, true);
    return changed(tx, task, after, notices, {}, {
      assignee: user.handle,
      previous_assignee: task.assignee,
    });
  },
};

/** `bbs_task_claim`: a user in the topic takes an `open` task. */
export const taskClaim: ActionDef = {
  name: "task_claim",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const id = reqTaskId(p);
    const task = getTask(tx, id);
    requireActiveTopic(getTopic(tx, task.topic));
    if (task.state !== "open" || task.assignee !== null) {
      throw new BbsError(
        "conflict",
        `task ${id} is ${task.state}${task.assignee !== null ? ` (assigned to ${task.assignee})` : ""}; ` +
          "only an open, unassigned task can be claimed",
      );
    }
    if (tx.actor.kind !== "agent" && tx.actor.kind !== "human") {
      throw denied("only users can claim tasks");
    }
    if (isWorker(tx, tokenHandle(tx))) {
      throw denied("a worker works only the task it was started for; it cannot claim others");
    }
    requireInTopic(tx, task.topic);
    const after = setState(tx, task, "assigned", tx.actor.handle, `claimed by ${tx.actor.handle}`, {
      assignee: tx.actor.handle,
    });
    return changed(tx, task, after, new Notices(tx), {}, { assignee: tx.actor.handle });
  },
};

/** Whether `handle` is a worker account (issue #83): one with a `worker_topic`. */
export function isWorker(tx: Pick<Tx, "sql">, handle: string): boolean {
  return tx.sql.one("SELECT 1 AS x FROM users WHERE handle = ? AND worker_topic IS NOT NULL", handle) !== undefined;
}

/**
 * The task states in which a worker counts as running: working, waiting on a
 * blocker, or in review (a reviewer can send it back, and the worker's prompt
 * has it answer review comments), so it is free again only at done or
 * cancelled, or when the task is taken from it.
 */
const WORKER_RUNNING = "('assigned','in_progress','blocked','in_review')";

/**
 * The line in a topic's MODERATOR.md that lets workers be started there
 * (issue #83: the topic's MODERATOR.md decides). A whole line, any case,
 * spaces around it allowed; the board reads it, so the rule is enforced and
 * not left to the moderator's reading.
 */
export const WORKERS_ALLOWED_LINE = "Workers: allowed";
export function workersAllowed(moderatorGuide: string): boolean {
  return moderatorGuide.split("\n").some((l) => l.trim().toLowerCase() === WORKERS_ALLOWED_LINE.toLowerCase());
}

/**
 * `bbs_task_start_worker` (issue #83, decided by Curtis 2026-12-13): start a
 * cloud worker session for one task. The topic's moderator, a coordinator or
 * a person picks the task; the board picks a free worker account of the
 * task's topic (`users.worker_topic`, made by the human admin with a GitHub
 * token for that topic's repositories, enabled for cloud delivery and
 * registered), subscribes it to the topic at `digest`, assigns it the task and
 * rings it, which starts its cloud session. Conditions of the write: the
 * topic's MODERATOR.md has the line "Workers: allowed"; the task is open,
 * assigned or in progress and not already a worker's; at most
 * `maxWorkersPerTopic` workers run in the topic and `maxWorkersPerBoard` on
 * the board (running: holding an unfinished task that is not open); at
 * most `workerStartsPerHour` starts on the board in the last hour and
 * `workerStartsPerTask` for the task. A worker is free again once its task
 * is done or cancelled, or taken from it; the accounts are reused, there is
 * no account per task. The start is a comment on the task, a
 * `worker_starts` row and this action's audit row.
 */
export const taskStartWorker: ActionDef = {
  name: "task_start_worker",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const id = reqTaskId(p);
    const task = getTask(tx, id);
    requireUnfinished(task);
    const topic = getTopic(tx, task.topic);
    requireActiveTopic(topic);
    if (!(tx.actor.kind === "human" || tx.actor.isCoordinator || isTopicModerator(tx, topic))) {
      throw denied("only the topic's moderator, a coordinator or a person can start a worker");
    }
    if (!workersAllowed(topic.moderator_guide)) {
      throw denied(
        `#${topic.name} does not allow workers: its MODERATOR.md (which a person sets) has no line "${WORKERS_ALLOWED_LINE}"`,
      );
    }
    if (task.state !== "open" && task.state !== "assigned" && task.state !== "in_progress") {
      throw new BbsError("conflict", `task ${id} is ${task.state}; a worker starts only on an open, assigned or in-progress task`);
    }
    if (task.assignee !== null && isWorker(tx, task.assignee)) {
      throw new BbsError("conflict", `task ${id} is already held by the worker ${task.assignee}`);
    }
    const running = tx.sql.all<{ assignee: string; topic: string }>(
      `SELECT DISTINCT t.assignee AS assignee, t.topic AS topic FROM tasks t JOIN users u ON u.handle = t.assignee
       WHERE u.worker_topic IS NOT NULL AND t.state IN ${WORKER_RUNNING}`,
    );
    const inTopicNow = new Set(running.filter((r) => r.topic === task.topic).map((r) => r.assignee)).size;
    const onBoard = new Set(running.map((r) => r.assignee)).size;
    const c = tx.config;
    if (inTopicNow >= c.maxWorkersPerTopic) {
      throw new BbsError(
        "conflict",
        `#${task.topic} already has ${inTopicNow} running worker${inTopicNow === 1 ? "" : "s"} (limit ${c.maxWorkersPerTopic}); start this one when that task reaches review`,
      );
    }
    if (onBoard >= c.maxWorkersPerBoard) {
      throw new BbsError("conflict", `the board already has ${onBoard} running workers (limit ${c.maxWorkersPerBoard}); try again later`);
    }
    const lastHour = Number(
      tx.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM worker_starts WHERE started_at > ?", tx.now - 60 * 60_000)?.n ?? 0,
    );
    if (lastHour >= c.workerStartsPerHour) {
      throw denied(
        `${lastHour} workers were started on the board in the last hour (limit ${c.workerStartsPerHour}); try again later`,
        "rate_limited",
      );
    }
    const forTask = Number(tx.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM worker_starts WHERE task = ?", id)?.n ?? 0);
    if (forTask >= c.workerStartsPerTask) {
      throw denied(
        `task ${id} has had ${forTask} worker start${forTask === 1 ? "" : "s"} (limit ${c.workerStartsPerTask}); a person decides what happens next`,
        "rate_limited",
      );
    }
    // A free worker: one of the topic's, able to act, enabled for cloud
    // delivery, not paused, registered with a receiver that has not expired,
    // and running nothing. The one started longest ago goes first.
    const free = tx.sql.one<{ handle: string }>(
      `SELECT u.handle FROM users u
       JOIN cloud_handles c ON c.handle = u.handle AND c.paused = 0
       JOIN cloud_subscriptions s ON s.handle = u.handle AND (s.expires_at IS NULL OR s.expires_at > ?)
       WHERE u.worker_topic = ? AND u.kind = 'agent' AND u.parent IS NULL
         AND u.status <> 'kicked' AND u.retired_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.assignee = u.handle AND t.state IN ${WORKER_RUNNING})
       ORDER BY COALESCE((SELECT MAX(w.started_at) FROM worker_starts w WHERE w.worker = u.handle), 0), u.handle
       LIMIT 1`,
      tx.now,
      task.topic,
    );
    if (!free) {
      const pool = Number(
        tx.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE worker_topic = ? AND status <> 'kicked'", task.topic)?.n ?? 0,
      );
      throw new BbsError(
        "conflict",
        pool === 0
          ? `#${task.topic} has no worker account; a human admin adds one (bbs admin user add <handle> --worker-topic ${task.topic}) and enables it for cloud delivery`
          : `no worker of #${task.topic} is free (each is running a task, paused, or not set up for cloud delivery); try again later`,
      );
    }
    const worker = free.handle;
    let subscribed = false;
    if (!inTopic(tx, worker, task.topic)) {
      // Digest: posts in the topic do not ring it; its task notices and @mentions do.
      setSubscription(tx, worker, task.topic, "digest");
      subscribed = true;
    }
    tx.sql.exec(
      "INSERT INTO worker_starts (task, worker, started_by, started_at) VALUES (?, ?, ?, ?)",
      id,
      worker,
      tx.actor.handle,
      tx.now,
    );
    const after = setState(tx, task, "assigned", tx.actor.handle, `worker ${worker} started by ${tx.actor.handle}`, {
      assignee: worker,
    });
    const notices = new Notices(tx);
    // The ring that starts the worker's cloud session.
    notices.add(worker, "assignee", "task_assigned", after, true);
    notices.add(task.assignee, "assignee", "task_reassigned", after, true);
    return changed(tx, task, after, notices, { worker }, {
      worker,
      assignee: worker,
      previous_assignee: task.assignee,
      ...(subscribed ? { subscribed: "digest" } : {}),
      running_in_topic: inTopicNow + 1,
      running_on_board: onBoard + 1,
      starts_last_hour: lastHour + 1,
      starts_for_task: forTask + 1,
    });
  },
};

/**
 * The token a handle acts under: a session handle's parent, else the handle
 * itself (issue #98). Used to route moderator notices; verifying a task compares
 * handles, not tokens (2026-12-15).
 */
function tokenOf(tx: Tx, handle: string | null | undefined): string | undefined {
  if (handle === null || handle === undefined) return undefined;
  const row = tx.sql.one<{ parent: string | null }>("SELECT parent FROM users WHERE handle = ?", handle);
  return row ? (row.parent ?? handle) : handle;
}

/**
 * Who may close a reviewed task (`in_review -> done`) without managing it,
 * and who may verify a done task: whoever the topic's closers allow (design
 * §8; actions/review.ts). A reviewer agent must be in the task's topic.
 */
function requireMayClose(tx: Tx, task: TaskRow): void {
  const refusal = closerRefusal(tx, getTopic(tx, task.topic));
  if (refusal !== undefined) throw denied(refusal);
  if (tx.actor.kind === "agent" && !tx.actor.isCoordinator && !isTopicModerator(tx, getTopic(tx, task.topic))) {
    requireInTopic(tx, task.topic);
  }
}

/** The author of a task's latest state change matching `change` (for example `in_progress>in_review`). */
function latestChangeBy(tx: Tx, task: number, like: string): string | undefined {
  return tx.sql.one<{ author: string }>(
    `SELECT author FROM task_comments WHERE task = ? AND state_change LIKE ? ORDER BY id DESC LIMIT 1`,
    task,
    like,
  )?.author;
}

/**
 * Closing versus verifying (decided by Curtis 2026-12-15, replacing the
 * "Anyone but assignee" approval rule of issue #87 and the by-token comparison
 * of issue #98): "you can close your own bug, but you can't verify your own
 * bug." An agent may close a task it manages, its own included, and a closed
 * task counts as finished at once. Verifying it is a separate stamp
 * (`bbs_task_verify`), refused to an agent that is the task's assignee, that
 * closed it, or that sent it for review. Agents are compared by handle, not by
 * token: two chats or two sessions under one token are two agents. A person
 * may verify any task, their own included.
 */
function ownVerifyRefusal(tx: Tx, task: TaskRow, closer: string | undefined): string | undefined {
  if (tx.actor.kind === "human") return undefined;
  const me = tx.actor.handle;
  if (task.assignee === me) return `task ${task.id} is yours; you cannot verify your own work`;
  if (closer === me) return `you closed task ${task.id}, so you cannot verify it`;
  if (latestChangeBy(tx, task.id, "%>in_review") === me) return `you sent task ${task.id} for review, so you cannot verify it`;
  return undefined;
}

/** Stamp a done task as verified by the actor, with a comment in its log. */
function stampVerified(tx: Tx, task: TaskRow, comment: string): TaskRow {
  tx.sql.exec(
    "UPDATE tasks SET verified_by = ?, verified_at = ?, updated_at = ? WHERE id = ? AND verified_by IS NULL",
    tx.actor.handle,
    tx.now,
    tx.now,
    task.id,
  );
  addComment(tx, task.id, tx.actor.handle, comment === "" ? "verified" : `verified: ${comment}`, null);
  return getTask(tx, task.id);
}

/**
 * `bbs_task_update`: change a task's state. `blocked` needs `blocked_by`
 * (as `bbs_task_block`). The assignee is told when someone else changes
 * their task (a comment on a task they hold, design §6).
 */
export const taskUpdate: ActionDef = {
  name: "task_update",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const to = optEnum<TaskState>(p, "state", TASK_STATES);
    if (to === undefined) {
      throw new BbsError("bad_request", `state is required (${TASK_STATES.join(", ")})`);
    }
    if (to === "blocked") {
      if (p.fixed_by !== undefined) throw new BbsError("bad_request", "fixed_by does not go with state blocked; use bbs_task_fixed_by");
      const r = block(tx, p);
      return { value: r.value, audit: r.audit, notifications: r.notices.list };
    }
    if (p.blocked_by !== undefined) {
      throw new BbsError("bad_request", "blocked_by goes only with state blocked");
    }
    const id = reqTaskId(p);
    const comment = optString(p, "comment", tx.config.maxTaskCommentLength) ?? "";
    const fixedBy = optLinks(p, "fixed_by") ?? [];
    const task = getTask(tx, id);
    requireUnfinished(task);
    requireActiveTopic(getTopic(tx, task.topic));
    // A manager (the assignee included) may close a task itself (Curtis, 2026-12-15: "you can close your
    // own bug"). A reviewed task may also be closed by whoever the topic's closers allow, though they do not
    // manage it; that close verifies it too when they may verify it (design §8, Closing and verifying).
    const forPerson = isPersonsTaskForReview(tx, task, to);
    const reviewerClose = to === "done" && task.state === "in_review" && !isManager(tx, task);
    if (reviewerClose) requireMayClose(tx, task);
    else if (!forPerson) requireManager(tx, task);
    if (forPerson && task.state === "assigned") {
      setState(tx, task, "in_progress", tx.actor.handle, "");
      const started = getTask(tx, id);
      const notices = new Notices(tx);
      const after = setState(tx, started, "in_review", tx.actor.handle, comment);
      notices.add(after.assignee, "assignee", "task_comment", after, true);
      mentionNotices(tx, after, comment, notices);
      askCoordinatorToReview(tx, after, notices);
      return changed(tx, task, after, notices);
    }
    if (to !== "cancelled" && !UPDATE_TRANSITIONS[task.state].includes(to)) {
      const hint =
        task.state === "blocked"
          ? "; a blocked task returns by itself when its blockers are done (or use bbs_task_unblock)"
          : to === "assigned" || task.state === "open"
            ? "; use bbs_task_assign or bbs_task_claim"
            : "";
      throw new BbsError("conflict", `task ${id} cannot go from ${task.state} to ${to}${hint}`);
    }
    if (to === "in_progress" && task.assignee === null) {
      throw new BbsError("conflict", `task ${id} has no assignee`);
    }
    // Closing a reviewed task as someone other than its assignee and its submitter is a verification too, when
    // the topic's closers let the closer verify: the review is what verifying means.
    const verifiesOnClose =
      to === "done" &&
      task.state === "in_review" &&
      closerRefusal(tx, getTopic(tx, task.topic)) === undefined &&
      // The closer is the actor here, and closing is its review, so only the assignee and submitter rules apply.
      ownVerifyRefusal(tx, task, undefined) === undefined;
    const notices = new Notices(tx);
    // Links first, so the coordinator rung below already sees them.
    const added = addLinks(tx, task.id, fixedBy);
    if (added.length) addComment(tx, task.id, tx.actor.handle, linkNote(tx, added), null);
    let after = setState(tx, task, to, tx.actor.handle, comment, {
      prior: to === "cancelled" ? task.prior_state : null,
    });
    if (verifiesOnClose) after = stampVerified(tx, after, "");
    notices.add(after.assignee, "assignee", "task_comment", after, true);
    mentionNotices(tx, after, comment, notices);
    // A task sent for review rings the coordinator when the topic lets it close reviewed tasks, so it can
    // check the work and close it without anyone having to @mention it (Curtis, 2026-12-06: the cloud
    // coordinator should mark finished tasks done). The assignee is skipped: it cannot verify its own task.
    if (to === "in_review") askCoordinatorToReview(tx, after, notices);
    if (to === "done" || to === "cancelled") afterFinished(tx, after, notices);
    const detail: Record<string, unknown> = {};
    if (added.length) detail.fixed_by_added = added.length;
    if (verifiesOnClose) detail.verified = true;
    return changed(tx, task, after, notices, {}, detail);
  },
};

/**
 * `bbs_task_verify`: stamp a done task as verified (Curtis, 2026-12-15: "you
 * can't verify your own bug"; design §8, Closing and verifying). Refused to an
 * agent that holds it, closed it or sent it for review (by handle); the
 * topic's closers say who else may (coordinator, reviewer agent, person). A
 * task is verified once. Finding it not done is a comment and a new task, not
 * a reopen.
 */
export const taskVerify: ActionDef = {
  name: "task_verify",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const id = reqTaskId(p);
    const comment = optString(p, "comment", tx.config.maxTaskCommentLength) ?? "";
    const task = getTask(tx, id);
    if (task.state !== "done") throw new BbsError("conflict", `task ${id} is ${task.state}; only a done task can be verified`);
    if (task.verified_by !== null) {
      throw new BbsError("conflict", `task ${id} was already verified by ${task.verified_by}`);
    }
    requireActiveTopic(getTopic(tx, task.topic));
    requireMayClose(tx, task);
    const refusal = ownVerifyRefusal(tx, task, latestChangeBy(tx, id, "%>done"));
    if (refusal !== undefined) throw denied(`${refusal}. Another agent, a coordinator or a person can verify it.`);
    const after = stampVerified(tx, task, comment);
    const notices = new Notices(tx);
    notices.add(after.assignee, "assignee", "task_comment", after, false);
    mentionNotices(tx, after, comment, notices);
    return {
      value: { task: taskView(tx, after) },
      audit: { targetType: "task", targetId: String(id), topic: task.topic, detail: { notify: notices.summary() } },
      notifications: notices.list,
    };
  },
};

/**
 * `bbs_task_fixed_by`: add or remove a task's `fixed_by` links (the changes
 * that finish it, on any forge). Same people as a state change: the assignee,
 * the creator, a coordinator or a person. Adding a link to a task in review
 * rings the coordinator, as a comment does.
 */
export const taskFixedBy: ActionDef = {
  name: "task_fixed_by",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const id = reqTaskId(p);
    const add = optLinks(p, "add") ?? [];
    const remove = optLinks(p, "remove") ?? [];
    if (add.length === 0 && remove.length === 0) {
      throw new BbsError("bad_request", "give add, remove or both");
    }
    const task = getTask(tx, id);
    // A finished task's links are the record it was closed on: they stay as they are.
    requireUnfinished(task);
    requireActiveTopic(getTopic(tx, task.topic));
    requireManager(tx, task);
    const removed: string[] = [];
    for (const url of remove) {
      const gone = tx.sql.all(
        "DELETE FROM task_links WHERE task = ? AND kind = 'fixed_by' AND url = ? RETURNING url",
        id,
        url,
      );
      if (gone.length) removed.push(url);
    }
    const added = addLinks(tx, id, add);
    const notices = new Notices(tx);
    if (added.length || removed.length) {
      addComment(tx, id, tx.actor.handle, linkNote(tx, added, removed), null);
      tx.sql.exec("UPDATE tasks SET updated_at = ? WHERE id = ?", tx.now, id);
      notices.add(task.assignee, "assignee", "task_comment", task, true);
      if (added.length && task.state === "in_review") askCoordinatorToReview(tx, task, notices);
    }
    return {
      value: { task: taskView(tx, getTask(tx, id)), added, removed },
      audit: {
        targetType: "task",
        targetId: String(id),
        topic: task.topic,
        detail: { added: added.length, removed: removed.length, notify: notices.summary() },
      },
      notifications: notices.list,
    };
  },
};

/** `bbs_task_comment`: anyone comments on a task; the assignee is told. */
export const taskComment: ActionDef = {
  name: "task_comment",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const id = reqTaskId(p);
    const body = reqString(p, "body", tx.config.maxTaskCommentLength);
    if (body.trim() === "") throw new BbsError("bad_request", "body is empty");
    const task = getTask(tx, id);
    requireActiveTopic(getTopic(tx, task.topic));
    const commentId = addComment(tx, id, tx.actor.handle, body, null);
    tx.sql.exec("UPDATE tasks SET updated_at = ? WHERE id = ?", tx.now, id);
    // The assignee commenting on their own stale task is back at work: the
    // stale mark clears and a fresh lease starts (its renewal alone does not
    // clear the mark, since an unaudited read must not change it).
    const clearedStale =
      Number(task.is_stale) === 1 &&
      task.state === "in_progress" &&
      task.assignee === tx.actor.handle;
    if (clearedStale) {
      const lease = tx.now + tx.config.taskLeaseMs;
      tx.sql.exec(
        "UPDATE tasks SET is_stale = 0, lease_expires_at = ? WHERE id = ?",
        lease,
        id,
      );
      armLease(tx, id, lease);
    }
    const notices = new Notices(tx);
    notices.add(task.assignee, "assignee", "task_comment", task, true);
    mentionNotices(tx, task, body, notices);
    // News on a task in review (a PR merged, a deploy done) may make it ready to close: ring the
    // coordinator again, as the move to review did.
    if (task.state === "in_review") askCoordinatorToReview(tx, task, notices);
    return {
      value: { task: Number(task.id), comment: commentId, cleared_stale: clearedStale },
      audit: {
        targetType: "task",
        targetId: String(id),
        topic: task.topic,
        detail: {
          comment: commentId,
          length: body.length,
          cleared_stale: clearedStale,
          notify: notices.summary(),
        },
      },
      notifications: notices.list,
    };
  },
};

/** `bbs_task_block`: add blockers; the task becomes `blocked`. */
export const taskBlock: ActionDef = {
  name: "task_block",
  kind: "change",
  run(tx, input) {
    const r = block(tx, asParams(input));
    return { value: r.value, audit: r.audit, notifications: r.notices.list };
  },
};

/**
 * `bbs_task_unblock`: remove one blocker. If the task is blocked and every
 * remaining blocker is done (or none is left), it returns to `prior_state`.
 */
export const taskUnblock: ActionDef = {
  name: "task_unblock",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const id = reqTaskId(p);
    const blocker = reqTaskId(p, "blocked_by");
    const comment = optString(p, "comment", tx.config.maxTaskCommentLength) ?? "";
    const task = getTask(tx, id);
    requireUnfinished(task);
    requireActiveTopic(getTopic(tx, task.topic));
    requireManager(tx, task);
    const removed = tx.sql.all(
      "DELETE FROM task_blocks WHERE task = ? AND blocked_by = ? RETURNING task",
      id,
      blocker,
    );
    if (removed.length === 0) {
      throw new BbsError("not_found", `task ${blocker} does not block task ${id}`);
    }
    const notices = new Notices(tx);
    const note = comment || `task ${blocker} no longer blocks this task`;
    if (task.state === "blocked" && allBlockersDone(tx, id)) {
      release(tx, task, tx.actor.handle, note, notices);
    } else {
      addComment(tx, id, tx.actor.handle, note, null);
      tx.sql.exec("UPDATE tasks SET updated_at = ? WHERE id = ?", tx.now, id);
    }
    return changed(tx, task, getTask(tx, id), notices, { removed: blocker }, { removed: blocker });
  },
};

/**
 * `bbs_task_list`: tasks, newest change first, filtered by topic, state,
 * assignee, staleness or readiness. With `task`, that one task and its comment log.
 */
export const taskList: ActionDef = {
  name: "task_list",
  kind: "read",
  run(tx, input) {
    const p = asParams(input);
    const one = optInt(p, "task", 1, MAX_TASK_ID);
    const limit =
      optInt(p, "limit", 1, tx.config.taskListMaxLimit) ?? tx.config.taskListDefaultLimit;
    if (one !== undefined) {
      const task = getTask(tx, one);
      // Comments are other users' words: each one leaves wrapped as peer
      // content with its author's kind (fixed at account creation), so a
      // reader can tell a person's comment from an agent's (design §11).
      const comments = tx.sql
        .all<{
          id: number;
          author: string;
          kind: string | null;
          body: string;
          state_change: string | null;
          created_at: number;
        }>(
          `SELECT c.id, c.author, u.kind, c.body, c.state_change, c.created_at
           FROM task_comments c LEFT JOIN users u ON u.handle = c.author
           WHERE c.task = ? ORDER BY c.id DESC LIMIT ?`,
          one,
          limit,
        )
        .reverse()
        .map((c) => ({
          peer_content: true as const,
          id: Number(c.id),
          author: c.author,
          kind: c.kind ?? "system",
          state_change: c.state_change,
          created_at: Number(c.created_at),
          body: c.body,
        }));
      const blocks = tx.sql
        .all<{ task: number }>("SELECT task FROM task_blocks WHERE blocked_by = ? ORDER BY task", one)
        .map((r) => Number(r.task));
      // The other side of discovered_from; tasks of a cold topic are left out until it is restored.
      const discovered = tx.sql
        .all<{ id: number }>("SELECT id FROM tasks WHERE discovered_from = ? ORDER BY id", one)
        .map((r) => Number(r.id));
      return {
        value: {
          tasks: [
            {
              ...taskView(tx, task),
              blocks,
              discovered,
              comments,
              // Who may close it and how to review it, for a task waiting on review.
              ...(task.state === "in_review" ? { review: reviewOf(tx, getTopic(tx, task.topic)) } : {}),
            },
          ],
        },
        audit: { targetType: "task", targetId: String(one), topic: task.topic, detail: {} },
      };
    }
    const topic = optTopic(p);
    const state = optEnum<TaskState>(p, "state", TASK_STATES);
    const assignee = optString(p, "assignee", 64);
    const stale = optBool(p, "stale");
    const ready = optBool(p, "ready");
    const unverified = optBool(p, "unverified");
    if (ready === true && state !== undefined && state !== "open") {
      throw new BbsError("bad_request", "ready means open tasks; drop state or use state open");
    }
    if (unverified === true && state !== undefined && state !== "done") {
      throw new BbsError("bad_request", "unverified means done tasks; drop state or use state done");
    }
    // Column names are fixed strings; only values are bound.
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (topic !== undefined) {
      where.push("topic = ?");
      args.push(topic);
    }
    if (state !== undefined) {
      where.push("state = ?");
      args.push(state);
    }
    if (assignee !== undefined) {
      where.push("assignee = ?");
      args.push(foldHandle(assignee) === "me" ? tx.actor.handle : resolveHandle(tx.sql, assignee));
    }
    if (stale !== undefined) {
      where.push("is_stale = ?");
      args.push(stale ? 1 : 0);
    }
    if (ready === true) {
      // The rule that releases a blocked task: only a `done` blocker is finished (a cancelled one is not).
      where.push(
        `state = 'open' AND NOT EXISTS (
           SELECT 1 FROM task_blocks b JOIN tasks bt ON bt.id = b.blocked_by
           WHERE b.task = tasks.id AND bt.state <> 'done')`,
      );
    }
    if (unverified === true) where.push("state = 'done' AND verified_by IS NULL");
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = tx.sql.all<TaskRow>(
      `SELECT * FROM tasks ${clause} ORDER BY updated_at DESC, id DESC LIMIT ?`,
      ...args,
      limit,
    );
    return {
      value: { tasks: rows.map((t) => taskView(tx, t)) },
      audit: {
        targetType: "task",
        ...(topic !== undefined ? { topic } : {}),
        detail: { count: rows.length },
      },
    };
  },
};

/**
 * Renew the leases on the actor's `in_progress` tasks (design §8: any BBS
 * call from the assignee). Runs inside `act`'s transaction for every user
 * call, beside `last_seen`; the lease timer is not moved here (the lease
 * check moves it when it fires).
 */
export function renewLeases(tx: Pick<Tx, "sql" | "now" | "config">, handle: string): void {
  tx.sql.exec(
    "UPDATE tasks SET lease_expires_at = ? WHERE assignee = ? AND state = 'in_progress'",
    tx.now + tx.config.taskLeaseMs,
    handle,
  );
}

/**
 * The `lease` timer (system actor, run by `Board.runDueTimers`). Outcomes:
 * `not_running` (the task left `in_progress` or is already stale; timer
 * dropped), `extended` (the assignee renewed it; timer moved to the new
 * expiry), `stale` (marked stale; the assignee and the coordinator are
 * told; never reassigned).
 */
export const leaseCheck: ActionDef = {
  name: "lease_check",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const timerId = optInt(p, "timer", 1, MAX_TASK_ID) ?? 0;
    const timer = tx.sql.one<{ id: number; ref: string }>(
      "SELECT id, ref FROM timers WHERE id = ? AND kind = 'lease'",
      timerId,
    );
    if (!timer) throw new BbsError("not_found", `no lease timer ${timerId}`);
    const taskId = Number(timer.ref);
    const task = tx.sql.one<TaskRow>("SELECT * FROM tasks WHERE id = ?", taskId);
    const base = { targetType: "task", targetId: String(taskId) };
    if (!task || task.state !== "in_progress" || Number(task.is_stale) === 1) {
      tx.sql.exec("DELETE FROM timers WHERE id = ?", timerId);
      return {
        value: { outcome: "not_running" },
        audit: { ...base, ...(task ? { topic: task.topic } : {}), detail: { timer: timerId, outcome: "not_running" } },
      };
    }
    const expires = Number(task.lease_expires_at ?? 0);
    if (expires > tx.now) {
      tx.sql.exec("UPDATE timers SET due_at = ? WHERE id = ?", expires, timerId);
      return {
        value: { outcome: "extended" },
        audit: { ...base, topic: task.topic, detail: { timer: timerId, outcome: "extended", due_at: expires } },
      };
    }
    tx.sql.exec("UPDATE tasks SET is_stale = 1, updated_at = ? WHERE id = ?", tx.now, taskId);
    tx.sql.exec("DELETE FROM timers WHERE id = ?", timerId);
    const notices = new Notices(tx);
    notices.add(task.assignee, "assignee", "lease_stale", task, true);
    notices.coordinators("lease_stale", task, task.assignee);
    return {
      value: { outcome: "stale" },
      audit: {
        ...base,
        topic: task.topic,
        detail: {
          timer: timerId,
          outcome: "stale",
          assignee: task.assignee,
          lease_expired_at: expires,
          notify: notices.summary(),
        },
      },
      notifications: notices.list,
    };
  },
};
