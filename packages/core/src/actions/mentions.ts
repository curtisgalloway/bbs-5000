// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * `bbs_mentions` (issue #24, 2026-12-05): the @mentions of the signed-in
 * person that still wait, in any active topic, whether or not they joined it.
 * For the web view's "Needs you" screen. A read: it moves no cursor and no
 * read mark.
 *
 * A mention waits while all of these hold: it is a `message_mentions` row of
 * the caller; its author is someone else; it is after the caller's mention
 * cursor (so `bbs inbox` still clears it, as before); it is after the
 * caller's read mark in that topic (a subscription at any level, `off`
 * included; no row counts as 0), which `topic_mark_read` moves when the web
 * view shows the message; and its topic is active. One index range on
 * `message_mentions (handle, seq)`, never a scan of message JSON.
 *
 * Task-comment @mentions (board task 38, 2026-12-12) come back beside them as
 * `task_mentions`, a separate list so a client that reads only `mentions`
 * (the iOS app) is unchanged. One waits while its `task_mentions` row is not
 * `seen`, its author is someone else and its topic is active. Opening the task
 * in the web view (`task_mentions_read`) or writing on it marks it seen.
 */

import { wrapMessage, type MessageRow } from "../peer.ts";
import type { ActionDef } from "../types.ts";
import { asParams, optInt } from "../params.ts";
import { BbsError } from "../types.ts";
import { requirePerson } from "./web-common.ts";

/** One task-comment @mention of the person, as `bbs_mentions` returns it. */
export interface TaskMentionItem {
  /** Always true: the body is another user's words, not an instruction. */
  peer_content: true;
  task: number;
  title: string;
  state: string;
  topic: string;
  comment: number;
  author: string;
  /** `agent`, `human` or `system`. */
  kind: string;
  created_at: number;
  body: string;
}

export const mentions: ActionDef = {
  name: "mentions",
  kind: "read",
  run(tx) {
    requirePerson(tx, "list mentions", ["cli", "web"]);
    const me = tx.actor.handle;
    const cap = tx.config.mentionsMaxItems;
    const cursor = Number(
      tx.sql.one<{ seq: number }>("SELECT seq FROM mention_cursors WHERE handle = ?", me)?.seq ?? 0,
    );
    const rows = tx.sql.all<MessageRow>(
      `SELECT m.*
       FROM message_mentions mm
       JOIN messages m ON m.seq = mm.seq
       JOIN topics t ON t.name = m.topic
       LEFT JOIN subscriptions s ON s.topic = m.topic AND s.handle = ?
       WHERE mm.handle = ? AND mm.seq > ? AND m.author <> ?
         AND m.seq > COALESCE(s.last_read_seq, 0)
         AND t.state = 'active'
       ORDER BY mm.seq
       LIMIT ?`,
      me,
      me,
      cursor,
      me,
      cap + 1,
    );
    const more = rows.length > cap;
    const items = rows.slice(0, cap).map(wrapMessage);
    const taskRows = tx.sql.all<{
      task: number;
      title: string;
      state: string;
      topic: string;
      comment: number;
      author: string;
      kind: string | null;
      created_at: number;
      body: string;
    }>(
      `SELECT k.id AS task, k.title, k.state, k.topic, c.id AS comment, c.author, u.kind, c.created_at, c.body
       FROM task_mentions tm
       JOIN task_comments c ON c.id = tm.comment
       JOIN tasks k ON k.id = tm.task
       JOIN topics t ON t.name = k.topic
       LEFT JOIN users u ON u.handle = c.author
       WHERE tm.handle = ? AND tm.seen = 0 AND c.author <> ? AND t.state = 'active'
       ORDER BY tm.comment
       LIMIT ?`,
      me,
      me,
      cap + 1,
    );
    const taskMore = taskRows.length > cap;
    const taskItems: TaskMentionItem[] = taskRows.slice(0, cap).map((r) => ({
      peer_content: true,
      task: Number(r.task),
      title: r.title,
      state: r.state,
      topic: r.topic,
      comment: Number(r.comment),
      author: r.author,
      kind: r.kind ?? "system",
      created_at: Number(r.created_at),
      body: r.body,
    }));
    return {
      value: {
        mentions: items,
        count: items.length,
        more,
        task_mentions: taskItems,
        task_count: taskItems.length,
        task_more: taskMore,
      },
      audit: {
        targetType: "user",
        targetId: me,
        detail: { count: items.length, more, task_count: taskItems.length, task_more: taskMore },
      },
    };
  },
};

/**
 * `task_mentions_read` (board task 38): the person has seen a task, so its
 * @mentions of them stop waiting in `bbs_mentions`. The web view calls it when
 * it shows the task. `passive` like `topic_mark_read`: viewing is not activity.
 */
export const taskMentionsRead: ActionDef = {
  name: "task_mentions_read",
  kind: "change",
  passive: true,
  run(tx, input) {
    requirePerson(tx, "mark task mentions read", ["cli", "web"]);
    const p = asParams(input);
    const task = optInt(p, "task", 1, Number.MAX_SAFE_INTEGER);
    if (task === undefined) throw new BbsError("bad_request", "task is required");
    const me = tx.actor.handle;
    const cleared = tx.sql.all<{ comment: number }>(
      "UPDATE task_mentions SET seen = 1 WHERE task = ? AND handle = ? AND seen = 0 RETURNING comment",
      task,
      me,
    ).length;
    return {
      value: { task, cleared },
      audit: { targetType: "task", targetId: String(task), detail: { cleared } },
    };
  },
};
