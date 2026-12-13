// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The alert intake (design D16): monitoring webhooks (Cloudflare Notifications,
 * Grafana alerting) become board tasks, so an agent working the topic fixes the
 * problem and no person is paged. The Worker authenticates a delivery and
 * normalizes its payload into alert records (`alert-intake.ts` there); this
 * action files them, as the agent handle `alerts`, in one audited transaction
 * per delivery.
 *
 * - One task per problem: `alert_tasks` maps an alert key to its task. A
 *   repeat of a firing alert is a comment on the open task, at most one an
 *   hour; a firing alert whose task was finished files a new task that names
 *   the old one; a resolved alert comments "check before closing" and never
 *   changes the task's state.
 * - The topic is the caller's pin, else the first active topic that matches
 *   the alert's subject (its name, or its `Repos:` list), else the default
 *   topic, which the board creates when it does not exist.
 * - Limits are conditions of their statements: 20 alerts a delivery, and 50
 *   new tasks an hour board-wide, beyond which one "Alert flood" task an hour
 *   in the default topic counts what was held back.
 * - The payload's text is data for the agents that work the task, never an
 *   instruction (design D16); it is stripped of control characters here.
 */

import { UNSAFE_LABEL_RE } from "../params.ts";
import type { Sql } from "../sql.ts";
import { BbsError, type ActionDef, type MessageNotification, type TaskNotification, type Tx } from "../types.ts";
import { activeModeratorOf, insertUserOnce, LOBBY, tokenHandle } from "./common.ts";
import { announceNewTopic } from "./topic-announce.ts";
import { getTask, Notices } from "./tasks.ts";

export const ALERTS_HANDLE = "alerts";
export const ALERTS_DEFAULT_TOPIC = "alerts";
export const ALERTS_MAX_PER_DELIVERY = 20;
export const ALERTS_MAX_NEW_TASKS_PER_HOUR = 50;
export const ALERTS_COMMENT_INTERVAL_MS = 3600 * 1000;
export const ALERTS_PRUNE_MS = 90 * 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
const KEY_MAX = 300;
const TOPIC_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ADMIN_LOG = "#admin-log";
const SUFFIXES = ["-dev", "-staging", "-prod", "-receiver", "-worker"] as const;
const FINISHED = ["done", "cancelled"];
const DEFAULT_TOPIC_DESCRIPTION =
  "Monitoring alerts filed by the board's alert intake; one task per problem. Repos: none.";

/** One alert, as the Worker normalized it. */
export interface AlertRecord {
  source: "cloudflare" | "grafana";
  key: string;
  subject: string | null;
  title: string;
  firing: boolean;
  summary: string;
  details: string;
}

export interface AlertIntakeInput {
  alerts: AlertRecord[];
  /** The `?topic=` of the destination's URL, when it pins one. */
  topic?: string | undefined;
  /** `BBS_ALERTS_DEFAULT_TOPIC`; the default topic's name when unset or not a topic name. */
  defaultTopic?: string | undefined;
}

export type AlertOutcome = "created" | "repeat" | "resolved" | "reopened" | "suppressed";

export interface AlertFiled {
  task: number | null;
  topic: string;
  outcome: AlertOutcome;
}

interface AlertRow {
  key: string;
  task_id: number | null;
  topic: string;
  first_at: number;
  last_at: number;
  count: number;
  resolved_at: number | null;
  commented_at: number;
}

/**
 * Why the intake cannot post as `alerts`, or undefined. As the GitHub relay's
 * handle: free (in any letter case) or already the intake's own, an agent with
 * no token, no parent and no connector grant, so nothing can sign in as it.
 */
function alertsHandleProblem(sql: Sql, now: number): string | undefined {
  const row = sql.one<{ handle: string; kind: string; token_hash: string | null; parent: string | null }>(
    "SELECT handle, kind, token_hash, parent FROM users WHERE handle COLLATE NOCASE = ? LIMIT 1",
    ALERTS_HANDLE,
  );
  if (!row) return undefined;
  const grants = Number(sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM oauth_grants WHERE handle = ? AND expires_at > ?", row.handle, now)?.n ?? 0);
  if (row.handle === ALERTS_HANDLE && row.kind === "agent" && row.token_hash === null && row.parent === null && grants === 0) return undefined;
  return `the alert intake posts as ${ALERTS_HANDLE}, and an account ${row.handle} already exists that can sign in or is not an agent`;
}

/** Text for a task: control characters (except newline and tab) become spaces. */
function cleanText(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f]/g, " ").replace(/\r\n?/g, "\n");
}

const UNSAFE_GLOBAL = new RegExp(UNSAFE_LABEL_RE.source, "g");

/** A label: one line, no unsafe characters, cut to `max`. */
function cleanLabel(s: string, max: number): string {
  const one = s.replace(UNSAFE_GLOBAL, " ").replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, Math.max(0, max - 1))}…`;
}

function firstLine(s: string, max = 200): string {
  const line = cleanText(s).split("\n").find((l) => l.trim() !== "") ?? "";
  return cleanLabel(line, max);
}

function validate(p: AlertIntakeInput): { alerts: AlertRecord[]; dropped: number; pinned: string | undefined; defaultTopic: string } {
  if (!p || !Array.isArray(p.alerts)) throw new BbsError("bad_request", "alerts must be a list");
  const alerts: AlertRecord[] = [];
  for (const a of p.alerts) {
    if (
      !a || (a.source !== "cloudflare" && a.source !== "grafana") ||
      typeof a.key !== "string" || a.key === "" || a.key.length > KEY_MAX ||
      typeof a.title !== "string" || typeof a.summary !== "string" || typeof a.details !== "string" ||
      typeof a.firing !== "boolean" || (a.subject !== null && typeof a.subject !== "string")
    ) {
      throw new BbsError("bad_request", "an alert record is malformed");
    }
    alerts.push(a);
  }
  const pinned = typeof p.topic === "string" && TOPIC_RE.test(p.topic) ? p.topic : undefined;
  const defaultTopic = typeof p.defaultTopic === "string" && TOPIC_RE.test(p.defaultTopic) ? p.defaultTopic : ALERTS_DEFAULT_TOPIC;
  return { alerts: alerts.slice(0, ALERTS_MAX_PER_DELIVERY), dropped: Math.max(0, alerts.length - ALERTS_MAX_PER_DELIVERY), pinned, defaultTopic };
}

/** The subject and the subject with one trailing environment or role suffix removed. */
function subjectForms(subject: string): string[] {
  const s = subject.trim().toLowerCase();
  if (s === "") return [];
  const forms = [s];
  for (const suffix of SUFFIXES) {
    if (s.endsWith(suffix) && s.length > suffix.length) {
      forms.push(s.slice(0, s.length - suffix.length));
      break;
    }
  }
  return forms;
}

/** The names in a description's `Repos:` list (commas or white space), lower case, with and without an owner. */
function reposOf(description: string): Set<string> {
  const out = new Set<string>();
  const m = /\brepos:\s*([\s\S]*)$/i.exec(description);
  if (!m) return out;
  for (const raw of (m[1] ?? "").split(/[\s,]+/)) {
    const item = raw.replace(/[.;]+$/, "").toLowerCase();
    if (item === "" || item === "none") continue;
    out.add(item);
    const last = item.split("/").pop();
    if (last) out.add(last);
  }
  return out;
}

class Intake {
  readonly #tx: Tx;
  readonly #defaultTopic: string;
  readonly #pinned: string | undefined;
  readonly #topics: { name: string; description: string }[];
  readonly #notices: Notices;
  readonly #subscribed = new Set<string>();
  readonly notifications: (TaskNotification | MessageNotification)[] = [];
  floodTouched = new Set<number>();
  made: string[] = [];

  constructor(tx: Tx, defaultTopic: string, pinned: string | undefined) {
    this.#tx = tx;
    this.#defaultTopic = defaultTopic;
    this.#pinned = pinned;
    this.#notices = new Notices(tx);
    this.#topics = tx.sql.all<{ name: string; description: string }>(
      "SELECT name, description FROM topics WHERE state = 'active' AND name <> ? AND name <> ? ORDER BY name",
      LOBBY,
      ADMIN_LOG,
    );
  }

  get notices(): TaskNotification[] {
    return this.#notices.list;
  }

  #isActive(name: string): string | undefined {
    const lower = name.toLowerCase();
    return this.#topics.find((t) => t.name.toLowerCase() === lower)?.name;
  }

  /** The topic an alert goes to; the default topic is made when it does not exist. */
  chooseTopic(subject: string | null): string {
    if (this.#pinned !== undefined) {
      const pinned = this.#isActive(this.#pinned);
      if (pinned !== undefined) return pinned;
    } else if (subject !== null) {
      const forms = subjectForms(subject);
      for (const t of this.#topics) {
        if (forms.includes(t.name.toLowerCase())) return t.name;
      }
      for (const t of this.#topics) {
        const repos = reposOf(t.description);
        if (forms.some((f) => repos.has(f))) return t.name;
      }
    }
    return this.defaultTopic();
  }

  /** The default topic, active; made by the board when it does not exist. */
  defaultTopic(): string {
    const tx = this.#tx;
    const active = this.#isActive(this.#defaultTopic);
    if (active !== undefined) return active;
    const clash = tx.sql.one<{ name: string; state: string }>(
      "SELECT name, state FROM topics WHERE lower(name) = lower(?)",
      this.#defaultTopic,
    );
    if (clash) {
      throw new BbsError("conflict", `the alert intake's default topic #${clash.name} is ${clash.state}; restore it or name another in BBS_ALERTS_DEFAULT_TOPIC`);
    }
    tx.sql.exec(
      "INSERT INTO topics (name, description, created_by, last_activity_at) VALUES (?, ?, 'system', ?)",
      this.#defaultTopic,
      DEFAULT_TOPIC_DESCRIPTION,
      tx.now,
    );
    const announced = announceNewTopic(tx, { name: this.#defaultTopic, description: DEFAULT_TOPIC_DESCRIPTION });
    this.notifications.push(...announced.notifications);
    this.#topics.push({ name: this.#defaultTopic, description: DEFAULT_TOPIC_DESCRIPTION });
    this.made.push(this.#defaultTopic);
    return this.#defaultTopic;
  }

  /** `alerts` joins the topic (digest, so it never wakes), within the usual subscription cap. */
  subscribe(topic: string): void {
    if (this.#subscribed.has(topic)) return;
    this.#subscribed.add(topic);
    const tx = this.#tx;
    tx.sql.exec(
      `INSERT INTO subscriptions (handle, topic, level, last_read_seq)
       SELECT ?, ?, 'digest', 0
       WHERE (SELECT COUNT(*) FROM subscriptions WHERE handle = ? AND level <> 'off') < ?
       ON CONFLICT (handle, topic) DO NOTHING`,
      ALERTS_HANDLE,
      topic,
      ALERTS_HANDLE,
      tx.config.maxSubscriptionsPerUser,
    );
  }

  /**
   * File a task unless the hourly cap is reached; the cap is a condition of the
   * INSERT, judged by the row it returns. Returns undefined when held back.
   */
  fileTask(topic: string, title: string, description: string): number | undefined {
    const tx = this.#tx;
    const row = tx.sql.one<{ id: number }>(
      `INSERT INTO tasks (topic, title, description, state, created_by, created_at, updated_at)
       SELECT ?, ?, ?, 'open', ?, ?, ?
       WHERE (SELECT COUNT(*) FROM tasks
              WHERE created_by = ? AND created_at > ? AND id NOT IN (SELECT task_id FROM alert_floods)) < ?
       RETURNING id`,
      topic, title, description, ALERTS_HANDLE, tx.now, tx.now,
      ALERTS_HANDLE, tx.now - HOUR_MS, ALERTS_MAX_NEW_TASKS_PER_HOUR,
    );
    if (!row) return undefined;
    this.subscribe(topic);
    // The topic's moderator is told of a new task, as `task_create` does.
    const task = getTask(tx, Number(row.id));
    const moderator = activeModeratorOf(tx, topic);
    if (moderator !== null && moderator !== tokenHandle(tx)) {
      this.#notices.add(moderator, "moderator", "task_created", task, false);
    }
    return Number(row.id);
  }

  /** Count an alert held back by the cap in this hour's flood task, making the task on the hour's first. */
  suppress(): void {
    const tx = this.#tx;
    const hour = tx.now - (tx.now % HOUR_MS);
    const bumped = tx.sql.one<{ task_id: number }>(
      "UPDATE alert_floods SET suppressed = suppressed + 1 WHERE hour_start = ? RETURNING task_id",
      hour,
    );
    if (bumped) {
      this.floodTouched.add(Number(bumped.task_id));
      return;
    }
    const topic = this.defaultTopic();
    const id = Number(
      tx.sql.one<{ id: number }>(
        `INSERT INTO tasks (topic, title, description, state, created_by, created_at, updated_at)
         VALUES (?, 'Alert flood: 1 alerts suppressed', ?, 'open', ?, ?, ?) RETURNING id`,
        topic,
        "The board's alert intake files at most 50 new tasks an hour. Alerts beyond that are recorded and counted here instead of filed; " +
          "check the monitoring source for the full list.",
        ALERTS_HANDLE,
        tx.now,
        tx.now,
      )?.id,
    );
    tx.sql.exec("INSERT INTO alert_floods (hour_start, task_id, suppressed) VALUES (?, ?, 1)", hour, id);
    this.subscribe(topic);
    const moderator = activeModeratorOf(tx, topic);
    if (moderator !== null && moderator !== tokenHandle(tx)) {
      this.#notices.add(moderator, "moderator", "task_created", getTask(tx, id), false);
    }
    this.floodTouched.add(id);
  }

  /** Bring each touched flood task's title up to its count. */
  finishFloods(): void {
    const tx = this.#tx;
    for (const id of this.floodTouched) {
      const n = Number(tx.sql.one<{ suppressed: number }>("SELECT suppressed FROM alert_floods WHERE task_id = ?", id)?.suppressed ?? 0);
      tx.sql.exec("UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?", `Alert flood: ${n} alerts suppressed`, tx.now, id);
    }
  }
}

function comment(tx: Tx, task: number, body: string): void {
  tx.sql.exec(
    "INSERT INTO task_comments (task, author, body, state_change, created_at) VALUES (?, ?, ?, NULL, ?)",
    task,
    ALERTS_HANDLE,
    body.slice(0, tx.config.maxTaskCommentLength),
    tx.now,
  );
  tx.sql.exec("UPDATE tasks SET updated_at = ? WHERE id = ?", tx.now, task);
}

/** The task's description: an optional lead line, the details, and the trailer, within the comment limit. */
function describeTask(tx: Tx, a: AlertRecord, lead: string): string {
  const trailer = `\n\nFiled by the board's alert intake from ${a.source}; repeats of the same alert are added as comments here.`;
  const head = lead === "" ? "" : `${lead}\n\n`;
  const room = Math.max(0, tx.config.maxTaskCommentLength - trailer.length - head.length);
  let details = cleanText(a.details);
  if (details.length > room) details = `${details.slice(0, Math.max(0, room - 1))}…`;
  return `${head}${details}${trailer}`;
}

function taskState(tx: Tx, id: number | null): string | undefined {
  if (id === null) return undefined;
  return tx.sql.one<{ state: string }>("SELECT state FROM tasks WHERE id = ?", id)?.state;
}

/** `alert_intake_deliver` (system): file a delivery's alerts. One audited transaction. */
export const alertIntakeDeliver: ActionDef = {
  name: "alert_intake_deliver",
  kind: "change",
  run(tx, input) {
    const p = validate(input as unknown as AlertIntakeInput);
    const problem = alertsHandleProblem(tx.sql, tx.now);
    if (problem) throw new BbsError("conflict", problem);
    if (!tx.sql.one("SELECT 1 AS x FROM users WHERE handle = ?", ALERTS_HANDLE)) {
      insertUserOnce(tx, ["handle", "kind", "role", "role_set_by", "created_at"], [ALERTS_HANDLE, "agent", "Monitoring alert intake", "system", tx.now]);
    }
    tx.sql.exec("DELETE FROM alert_tasks WHERE last_at < ?", tx.now - ALERTS_PRUNE_MS);
    tx.sql.exec("DELETE FROM alert_floods WHERE hour_start < ?", tx.now - ALERTS_PRUNE_MS);
    const intake = new Intake(tx, p.defaultTopic, p.pinned);
    const filed: AlertFiled[] = [];
    const counts: Record<AlertOutcome, number> = { created: 0, repeat: 0, resolved: 0, reopened: 0, suppressed: 0 };
    const note = (task: number | null, topic: string, outcome: AlertOutcome): void => {
      filed.push({ task, topic, outcome });
      counts[outcome] += 1;
    };
    for (const a of p.alerts) {
      const row = tx.sql.one<AlertRow>("SELECT * FROM alert_tasks WHERE key = ?", a.key);
      const state = row ? taskState(tx, row.task_id === null ? null : Number(row.task_id)) : undefined;
      const open = row !== undefined && row.task_id !== null && state !== undefined && !FINISHED.includes(state);
      if (!a.firing) {
        // Resolved at the source: say so once per firing, and leave the state to whoever works the task.
        if (open && row && (row.resolved_at === null || Number(row.resolved_at) < Number(row.last_at))) {
          const taskId = Number(row.task_id);
          comment(tx, taskId, `Resolved at the source at ${new Date(tx.now).toISOString()}; check before closing.`);
          tx.sql.exec("UPDATE alert_tasks SET resolved_at = ? WHERE key = ?", tx.now, a.key);
          note(taskId, row.topic, "resolved");
        }
        continue;
      }
      if (open && row) {
        const taskId = Number(row.task_id);
        const count = Number(row.count) + 1;
        const speak = row.resolved_at !== null || tx.now - Number(row.commented_at) >= ALERTS_COMMENT_INTERVAL_MS;
        if (speak) {
          comment(tx, taskId, `Seen again (${count} times): ${firstLine(a.summary)}`);
        }
        tx.sql.exec(
          "UPDATE alert_tasks SET count = ?, last_at = ?, resolved_at = NULL, commented_at = ? WHERE key = ?",
          count,
          tx.now,
          speak ? tx.now : Number(row.commented_at),
          a.key,
        );
        note(taskId, row.topic, "repeat");
        continue;
      }
      // A new alert, one whose task was finished, or one the hourly cap held back before.
      const reopened = row !== undefined && row.task_id !== null;
      const topic = intake.chooseTopic(a.subject);
      const title = cleanLabel(a.title, tx.config.maxTaskTitleLength) || "Alert";
      const lead = reopened ? `Came back after task ${row.task_id} was closed.` : "";
      const task = intake.fileTask(topic, title, describeTask(tx, a, lead));
      if (task === undefined) {
        intake.suppress();
        tx.sql.exec(
          `INSERT INTO alert_tasks (key, source, task_id, topic, first_at, last_at, count, resolved_at, commented_at)
           VALUES (?, ?, NULL, ?, ?, ?, 1, NULL, ?)
           ON CONFLICT (key) DO UPDATE SET count = count + 1, last_at = excluded.last_at, topic = excluded.topic`,
          a.key, a.source, topic, tx.now, tx.now, tx.now,
        );
        note(null, topic, "suppressed");
        continue;
      }
      tx.sql.exec(
        `INSERT INTO alert_tasks (key, source, task_id, topic, first_at, last_at, count, resolved_at, commented_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?)
         ON CONFLICT (key) DO UPDATE SET task_id = excluded.task_id, topic = excluded.topic, last_at = excluded.last_at,
           count = count + 1, resolved_at = NULL, commented_at = excluded.commented_at`,
        a.key, a.source, task, topic, tx.now, tx.now, tx.now,
      );
      note(task, topic, reopened ? "reopened" : "created");
    }
    intake.finishFloods();
    return {
      value: { filed, ...(p.dropped > 0 ? { dropped: p.dropped } : {}) },
      audit: {
        targetType: "alert_intake",
        detail: {
          alerts: p.alerts.length,
          ...(p.dropped > 0 ? { dropped: p.dropped } : {}),
          ...counts,
          ...(intake.made.length ? { topic_made: intake.made } : {}),
        },
      },
      notifications: [...intake.notifications, ...intake.notices],
    };
  },
};
