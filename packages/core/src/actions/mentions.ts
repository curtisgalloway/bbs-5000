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
 */

import { wrapMessage, type MessageRow } from "../peer.ts";
import type { ActionDef } from "../types.ts";
import { requirePerson } from "./web-common.ts";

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
    return {
      value: { mentions: items, count: items.length, more },
      audit: { targetType: "user", targetId: me, detail: { count: items.length, more } },
    };
  },
};
