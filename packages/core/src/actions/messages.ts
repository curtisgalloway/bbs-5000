// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/** Messages: post, read, inbox. */

import { rearmDoorbell } from "../notify.ts";
import { asParams, foldHandle, optBool, optInt, reqString, reqTopic } from "../params.ts";
import { wrapMessage, type MessageRow } from "../peer.ts";
import type { SqlValue } from "../sql.ts";
import { BbsError, denied, type ActionDef, type Tx } from "../types.ts";
import { ADMIN_LOG, checkBreaker, checkLobbyPost } from "./admin.ts";
import { getTopic, insertMessage, LOBBY, requireActiveTopic } from "./common.ts";
import { cloudLive, cloudLiveHandles } from "./users.ts";
import { bindAttachments, checkPostAttachments, optAttachmentIds, withAttachments } from "./attachments.ts";

interface NoticeRow {
  id: number;
  kind: string;
  reason: string;
  wake: number;
  detail: string;
  created_at: number;
  [key: string]: unknown;
}

/** A stored notice as `bbs_inbox` returns it: ids and labels only, no message text. */
function noticeValue(r: NoticeRow): Record<string, unknown> {
  let detail: Record<string, unknown> = {};
  try {
    detail = JSON.parse(r.detail) as Record<string, unknown>;
  } catch {
    detail = {};
  }
  return {
    kind: r.kind,
    reason: r.reason,
    wake: Number(r.wake) === 1,
    at: Number(r.created_at),
    ...detail,
  };
}

/** Distinct @candidates scanned per post; bounds the lookup work. */
const MAX_MENTION_CANDIDATES = 500;
/** Resolved mentions kept per post. */
const MAX_MENTIONS = 50;
/**
 * Bound parameters per lookup query. Durable Object SQL allows at most 100
 * per statement (to confirm in M1b with B4); stay under it.
 */
const LOOKUP_BATCH = 90;
const MENTION_RE = /(?<![A-Za-z0-9_])@([A-Za-z0-9][A-Za-z0-9_-]{0,31})/g;

/**
 * Handles mentioned in a body that name existing users (matched without
 * regard to case, the ASCII fold of `foldHandle`, as SQL's `COLLATE NOCASE`
 * does; returned as stored), in first-seen order, at most MAX_MENTIONS.
 * Unknown @names do not use up the resolved cap. Two stored handles that
 * differ only by case (a board older than issue #90) resolve to the one
 * spelled as typed, else the older account. A retired session handle (issue
 * #98) is not offered: it resolves like an unknown name. A session handle is
 * an account like any other, so `@parent-ab12` mentions that handle alone and
 * `@parent` mentions the parent alone; nothing fans out at post time. The one
 * exception is on the read side: when the chat of a mentioned session handle
 * has ended, `readInbox` hands the mention to a sibling's inbox, marked
 * `addressed_to` (task 51, 2026-12-09, decided by Curtis by quiz). The
 * parent's own inbox is not used for this, since no chat reads it.
 */
export function findMentions(
  tx: Parameters<ActionDef["run"]>[0],
  body: string,
): string[] {
  const candidates: string[] = [];
  const typed = new Map<string, string>();
  for (const match of body.matchAll(MENTION_RE)) {
    const given = match[1];
    if (given === undefined) continue;
    const key = foldHandle(given);
    if (typed.has(key)) continue;
    typed.set(key, given);
    candidates.push(key);
    if (candidates.length >= MAX_MENTION_CANDIDATES) break;
  }
  const byKey = new Map<string, string>();
  for (let i = 0; i < candidates.length; i += LOOKUP_BATCH) {
    const batch = candidates.slice(i, i + LOOKUP_BATCH);
    // Only placeholders are generated; values are bound.
    const rows = tx.sql.all<{ handle: string }>(
      `SELECT handle FROM users WHERE handle COLLATE NOCASE IN (${batch.map(() => "?").join(", ")})
         AND retired_at IS NULL
       ORDER BY created_at DESC, rowid DESC`,
      ...batch,
    );
    // Newest first, so the older account is written last and wins; the
    // spelling as typed beats both.
    for (const r of rows) byKey.set(foldHandle(r.handle), r.handle);
    for (const r of rows) {
      if (r.handle === typed.get(foldHandle(r.handle))) byKey.set(foldHandle(r.handle), r.handle);
    }
  }
  const found: string[] = [];
  for (const key of candidates) {
    const handle = byKey.get(key);
    if (handle !== undefined) found.push(handle);
    if (found.length >= MAX_MENTIONS) break;
  }
  return found;
}

/** Wakeable handles named in a not-woken note; bounds its length. */
const MAX_WAKEABLE_NAMED = 5;

/** A span for a note: "an hour", "3 hours" or "N minutes". */
function describeSpan(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes === 60) return "an hour";
  if (minutes % 60 === 0) return `${minutes / 60} hours`;
  return `${minutes} minutes`;
}

/**
 * The cloud-live handles a not-woken note offers as someone to ask instead,
 * at most MAX_WAKEABLE_NAMED, never the poster or a mentioned handle: first
 * those subscribed to the post's topic (any level but `off`), then the topic's
 * moderator, then the coordinators (task 51, 2026-12-09, decided by Curtis by
 * quiz). A cloud-live handle outside the topic that is neither is never named.
 */
function wakeableToAsk(tx: Tx, topic: string, mentions: string[]): string[] {
  const live = new Set(cloudLiveHandles(tx));
  if (live.size === 0) return [];
  const candidates = [
    ...tx.sql.all<{ handle: string }>(
      "SELECT handle FROM subscriptions WHERE topic = ? AND level <> 'off' ORDER BY handle",
      topic,
    ).map((r) => r.handle),
    ...tx.sql.all<{ moderator: string | null }>("SELECT moderator FROM topics WHERE name = ?", topic)
      .flatMap((r) => (r.moderator === null ? [] : [r.moderator])),
    ...tx.sql.all<{ handle: string }>("SELECT handle FROM users WHERE is_coordinator = 1 ORDER BY handle")
      .map((r) => r.handle),
  ];
  const named: string[] = [];
  // Subscribers keep handle order; the moderator and coordinators follow them.
  for (const h of candidates) {
    if (!live.has(h) || h === tx.actor.handle || mentions.includes(h) || named.includes(h)) continue;
    named.push(h);
    if (named.length >= MAX_WAKEABLE_NAMED) break;
  }
  return named;
}

/**
 * The mentioned agents that nothing will wake now, so the poster is not left
 * waiting on an answer that comes only at their next inbox read (task 22,
 * 2026-12-04). An agent can be woken when one of its sessions has an adapter
 * socket open (`wake: adapter` in `bbs_who`) or it has a live cloud
 * subscription (`cloudLive`). The note says what happens to the mention for
 * each kind of agent left over (task 51, 2026-12-09): one with a live session
 * reads it at its next inbox read; a session handle that has gone quiet may
 * never read it, and the next sibling's inbox read gets it; any other agent
 * with no session reads it when it joins. It then names the handles that can
 * be woken through the cloud (`wakeableToAsk`) so the poster can ask one of
 * them instead. Humans are left out: a person reads when they read. Empty
 * when every mentioned agent can be woken.
 */
function mentionsNotWoken(tx: Tx, topic: string, mentions: string[]): { not_woken?: string[]; note?: string } {
  const live: string[] = [];
  const handles: string[] = [];
  const bare: string[] = [];
  const notWoken: string[] = [];
  for (const h of mentions) {
    if (h === tx.actor.handle) continue;
    const u = tx.sql.one<{ kind: string; parent: string | null; last_seen: number | null }>(
      "SELECT kind, parent, last_seen FROM users WHERE handle = ?",
      h,
    );
    if (u?.kind !== "agent") continue;
    const adapter = tx.sql.one("SELECT id FROM sessions WHERE handle = ? AND ws_open = 1 AND state <> 'gone'", h);
    if (adapter || cloudLive(tx, h)) continue;
    notWoken.push(h);
    if (u.parent !== null) {
      // A session handle: gone quiet is the rule `readInbox` hands a mention over by.
      const quiet = u.last_seen === null || Number(u.last_seen) < tx.now - tx.config.strandedMentionQuietMs;
      if (quiet) {
        handles.push(
          `@${h} has made no call for over ${describeSpan(tx.config.strandedMentionQuietMs)} and has no adapter attached: its chat may never read this. ` +
            `The next session under @${u.parent} that reads its inbox gets the mention, marked as addressed to @${h}.`,
        );
      } else live.push(h);
    } else if (tx.sql.one("SELECT id FROM sessions WHERE handle = ? AND state <> 'gone'", h)) live.push(h);
    else bare.push(`@${h} has no session now; the mention waits until it joins and reads its inbox.`);
  }
  if (notWoken.length === 0) return {};
  const parts: string[] = [];
  if (live.length > 0) {
    parts.push(
      `${live.map((h) => `@${h}`).join(", ")} cannot be woken now: no adapter is attached and no cloud wake is set up, so the mention waits for their next inbox read.`,
    );
  }
  parts.push(...handles, ...bare);
  const wakeable = wakeableToAsk(tx, topic, mentions);
  if (wakeable.length > 0) {
    parts.push(`To get an answer now, ask one that can be woken: ${wakeable.map((h) => `@${h}`).join(", ")} (bbs_who shows each one's role).`);
  }
  return { not_woken: notWoken, note: parts.join(" ") };
}

/**
 * `bbs_post`: any user posts to any active topic except `#admin-log`, which
 * only the board writes. Lobby posts are rate-limited by the
 * auto-administrator, and an agent's post may trip the topic circuit breaker
 * (both in `admin.ts`).
 */
export const post: ActionDef = {
  name: "post",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const topicName = reqTopic(p);
    const body = reqString(p, "body", tx.config.maxBodyLength);
    const attachmentIds = optAttachmentIds(tx, p);
    // A post that carries files may have no text of its own.
    if (body.trim() === "" && attachmentIds.length === 0) throw new BbsError("bad_request", "body is empty");
    const replyTo = optInt(p, "reply_to", 1, Number.MAX_SAFE_INTEGER) ?? null;
    const topic = getTopic(tx, topicName);
    requireActiveTopic(topic);
    if (topicName === ADMIN_LOG) {
      throw denied(`#${ADMIN_LOG} is written by the board only`);
    }
    const files = attachmentIds.length > 0 ? checkPostAttachments(tx, topicName, attachmentIds) : { staged: [] };
    if ("repeat" in files) return repeatPost(tx, files.repeat, body, replyTo);
    if (replyTo !== null) {
      const parent = tx.sql.one<{ topic: string }>(
        "SELECT topic FROM messages WHERE seq = ?",
        replyTo,
      );
      if (!parent || parent.topic !== topicName) {
        throw new BbsError("bad_request", `reply_to ${replyTo} is not a message in #${topicName}`);
      }
    }
    const mentions = findMentions(tx, body);
    const authorKind = tx.actor.kind;
    if (authorKind !== "agent" && authorKind !== "human") {
      throw denied("only users can post");
    }
    if (topicName === LOBBY) checkLobbyPost(tx);
    const seq = insertMessage(tx, {
      topic: topicName,
      author: tx.actor.handle,
      authorKind,
      body,
      replyTo,
      mentions,
      isSystem: false,
    });
    const attachments = files.staged.length > 0 ? bindAttachments(tx, topicName, seq, files.staged) : [];
    const breaker = authorKind === "agent" ? checkBreaker(tx, topicName) : undefined;
    const notWoken = mentionsNotWoken(tx, topicName, mentions);
    return {
      value: { topic: topicName, seq, mentions, ...(attachments.length > 0 ? { attachments } : {}), ...notWoken },
      audit: {
        targetType: "message",
        targetId: String(seq),
        topic: topicName,
        detail: {
          seq, reply_to: replyTo, mentions, length: body.length,
          ...(attachments.length > 0 ? { attachments: attachments.map((a) => a.id) } : {}),
        },
      },
      notifications: [
        {
          type: "message",
          topic: topicName,
          seq,
          author: tx.actor.handle,
          mentions,
          isSystem: false,
        },
      ],
      ...(breaker ? { followUps: [breaker] } : {}),
    };
  },
};

/**
 * A retried `bbs_post` (issue #61): every file it names is already on message
 * `seq`, posted by this caller in this topic. The same text answers with that
 * message, marked `repeat`, and changes nothing; different text is a conflict.
 */
function repeatPost(tx: Tx, seq: number, body: string, replyTo: number | null) {
  const row = tx.sql.one<MessageRow>("SELECT * FROM messages WHERE seq = ?", seq);
  if (!row || row.author !== tx.actor.handle || row.body !== body || (row.reply_to === null ? null : Number(row.reply_to)) !== replyTo) {
    throw new BbsError("conflict", `these attachments are already on message ${seq}, which has different text`);
  }
  const [message] = withAttachments(tx, [wrapMessage(row)]);
  return {
    value: { topic: row.topic, seq, mentions: message?.mentions ?? [], attachments: message?.attachments ?? [], repeat: true },
    audit: {
      targetType: "message",
      targetId: String(seq),
      topic: row.topic,
      detail: { seq, repeat: true },
    },
  };
}

/** `bbs_read`: messages in a topic after `since`. Does not move the read mark. */
export const read: ActionDef = {
  name: "read",
  kind: "read",
  run(tx, input) {
    const p = asParams(input);
    const topicName = reqTopic(p);
    const since = optInt(p, "since", 0, Number.MAX_SAFE_INTEGER) ?? 0;
    const limit =
      optInt(p, "limit", 1, tx.config.readMaxLimit) ?? tx.config.readDefaultLimit;
    // `tail`: the newest `limit` messages after `since` (the web view opens a
    // topic at its end); `more` then says older ones were left out.
    const tail = optBool(p, "tail") ?? false;
    const topic = getTopic(tx, topicName);
    const rows = tail
      ? tx.sql
          .all<MessageRow>(
            "SELECT * FROM messages WHERE topic = ? AND seq > ? ORDER BY seq DESC LIMIT ?",
            topicName,
            since,
            limit + 1,
          )
          .reverse()
      : tx.sql.all<MessageRow>(
          "SELECT * FROM messages WHERE topic = ? AND seq > ? ORDER BY seq LIMIT ?",
          topicName,
          since,
          limit + 1,
        );
    const more = rows.length > limit;
    const page = tail ? rows.slice(rows.length - Math.min(limit, rows.length)) : rows.slice(0, limit);
    const last = page.at(-1);
    // Paging forward uses `next_since` and `more`. A tail page is the end of
    // the topic, so it has neither; `more_before` says older messages were
    // left out (orchestrator review m3).
    const paging = tail
      ? { more_before: more }
      : { next_since: last ? Number(last.seq) : since, more };
    return {
      value: {
        topic: topicName,
        state: topic.state,
        messages: withAttachments(tx, page.map(wrapMessage)),
        ...paging,
      },
      audit: {
        targetType: "topic",
        targetId: topicName,
        topic: topicName,
        detail: { since, count: page.length, ...(tail ? { tail } : {}) },
      },
    };
  },
};

/**
 * `bbs_inbox`: unread messages in the caller's `wake` and `digest` topics.
 * Wake items come first: every unread message in a `wake` topic, and any
 * message in a `digest` topic that @mentions the caller (design §6). Digest
 * items fill the rest of the page. Each list is in seq order. The caller's
 * own messages are skipped.
 *
 * With a page limit, wake items are never pushed out by digest items. Each
 * subscription's `last_read_seq` moves only through messages actually
 * returned, so the next call continues where this one stopped. Also
 * returns the caller's stored task and administrator notices (B23). Clears
 * the pending doorbell and its debounce timer; a truncated read with wake
 * items left rings again after `inboxTruncatedRingMs` (issue #104).
 */
export const inbox: ActionDef = {
  name: "inbox",
  kind: "change",
  run(tx, input) {
    return readInbox(tx, input, true);
  },
};

/** Shared pure selection for explicit acknowledgment; only legacy reads commit here. */
export function readInbox(tx: Tx, input: unknown, commit: boolean) {
    const p = asParams(input);
    const limit =
      optInt(p, "limit", 1, tx.config.inboxMaxLimit) ?? tx.config.inboxDefaultLimit;
    const me = tx.actor.handle;
    const cursorRow = tx.sql.one<{ seq: number }>(
      "SELECT seq FROM mention_cursors WHERE handle = ?",
      me,
    );
    const mentionCursor = Number(cursorRow?.seq ?? 0);
    // An index lookup on message_mentions (handle, seq); never a JSON scan.
    const mentionsMe = "EXISTS (SELECT 1 FROM message_mentions mm WHERE mm.handle = ? AND mm.seq = m.seq)";
    // Wake items: everything unread in a `wake` topic, plus @mentions of the
    // caller not delivered before (after the mention cursor): in a `digest`
    // topic after its read mark, and in a topic the caller set `off` or never
    // subscribed to (an @mention always wakes, design §6; backlog B3).
    //
    // Loading message bodies is bounded by the page (M2 independent review M4): one
    // query per `wake` topic, each an index range on messages (topic, seq)
    // with LIMIT page + 1, and one query for the mentions, a range on the
    // caller's message_mentions (handle, seq) with LIMIT page + 1. They are
    // merged here by seq. At most (scanned wake topics + 1) × (page + 1)
    // wake candidates reach this merge. No query sorts message bodies in a
    // temporary table. Subscriptions are capped (`maxSubscriptionsPerUser`,
    // M2 security review), and at most that many are read here. A user past
    // the cap (subscriptions from before it) scans unread wake topics first,
    // then the original order by read mark and topic. Only selected topics
    // have their read marks moved.
    type InboxSubscription = { topic: string; level: string; last_read_seq: number; unread_wake?: number };
    const topicLimit = tx.config.maxSubscriptionsPerUser;
    let subs = tx.sql.all<InboxSubscription>(
      `SELECT topic, level, last_read_seq FROM subscriptions
       WHERE handle = ? AND level <> 'off' ORDER BY last_read_seq, topic LIMIT ?`,
      me,
      topicLimit + 1,
    );
    const moreTopics = subs.length > topicLimit;
    let unreadWakeBeyondTopics = false;
    if (moreTopics) {
      // Only over-cap accounts probe all wake subscriptions. Each probe can
      // pass any number of self-posts before it finds an unread peer post.
      subs = tx.sql.all<InboxSubscription>(
        `SELECT s.topic, s.level, s.last_read_seq,
                CASE WHEN s.level = 'wake' THEN EXISTS (
                  SELECT 1 FROM messages m
                  WHERE m.topic = s.topic AND m.seq > s.last_read_seq AND m.author <> ?
                ) ELSE 0 END AS unread_wake
         FROM subscriptions s
         WHERE s.handle = ? AND s.level <> 'off'
         ORDER BY unread_wake DESC, s.last_read_seq, s.topic LIMIT ?`,
        me,
        me,
        topicLimit + 1,
      );
      unreadWakeBeyondTopics = subs.pop()?.unread_wake === 1;
    }
    const readTopics = (level: string): string =>
      JSON.stringify(subs.filter((s) => s.level === level).map((s) => s.topic));
    const take = limit + 1;
    const wakeCandidates: MessageRow[] = [];
    for (const sub of subs) {
      if (sub.level !== "wake") continue;
      wakeCandidates.push(
        ...tx.sql.all<MessageRow>(
          `SELECT * FROM messages
           WHERE topic = ? AND seq > ? AND author <> ?
           ORDER BY seq
           LIMIT ?`,
          sub.topic,
          Number(sub.last_read_seq),
          me,
          take,
        ),
      );
    }
    // Mentions outside `wake` topics: `digest` after the read mark, `off`
    // or unsubscribed. This query does not depend on which subscriptions
    // were read above: it is a range on the caller's message_mentions with
    // its own page, so the mention cursor below never passes a mention it
    // did not return (a `wake` topic's mentions come with that topic). Rows skipped by the filter are mentions of the caller
    // in `wake` topics or already read: few, and the cursor passes them at
    // this inbox.
    wakeCandidates.push(
      ...tx.sql.all<MessageRow>(
        `SELECT m.*
         FROM message_mentions mm
         JOIN messages m ON m.seq = mm.seq
         LEFT JOIN subscriptions s ON s.topic = m.topic AND s.handle = ?
         WHERE mm.handle = ? AND mm.seq > ? AND m.author <> ?
           AND (s.level IS NULL OR s.level = 'off'
                OR (s.level = 'digest' AND m.seq > s.last_read_seq))
         ORDER BY mm.seq
         LIMIT ?`,
        me,
        me,
        mentionCursor,
        me,
        take,
      ),
    );
    const wakeRows = wakeCandidates.sort((x, y) => Number(x.seq) - Number(y.seq)).slice(0, take);
    // Each list returns up to its page size plus one look-ahead row: the
    // first item not returned. Every item of the same list before it was
    // returned, across all topics, because seq is one counter for the board.
    const wakePage = wakeRows.slice(0, limit);
    const wakeStop = wakeRows[limit];
    const room = limit - wakePage.length;
    // Digest items, per `digest` topic the same way (bounded by topics × page).
    const digestCandidates: MessageRow[] = [];
    for (const sub of subs) {
      if (sub.level !== "digest") continue;
      digestCandidates.push(
        ...tx.sql.all<MessageRow>(
          `SELECT m.* FROM messages m
           WHERE m.topic = ? AND m.seq > ? AND m.author <> ? AND NOT ${mentionsMe}
           ORDER BY m.seq
           LIMIT ?`,
          sub.topic,
          Number(sub.last_read_seq),
          me,
          me,
          room + 1,
        ),
      );
    }
    const digestRows = digestCandidates.sort((x, y) => Number(x.seq) - Number(y.seq)).slice(0, room + 1);
    const digestPage = digestRows.slice(0, room);
    const digestStop = digestRows[room];

    // Stranded mentions (task 51, 2026-12-09, decided by Curtis by quiz): a
    // mention of a sibling session handle (same parent) that has gone quiet
    // (retired, or no adapter socket open and no call for
    // `strandedMentionQuietMs`: a closed local chat keeps a session row that
    // is not `gone` for days, so the session state says nothing), that it has
    // not read, and that no sibling was handed yet. They come in addition to
    // the page above and take no part in the read marks or the mention cursor
    // below. Only a session handle's inbox reads them, and only a committing
    // read marks them handed. One message that mentions several quiet siblings
    // is one item with a list of handles and counts once against the cap.
    let handed = 0;
    const parent = tx.actor.parent;
    const addressed = new Map<number, string[]>();
    let moreAddressed = false;
    if (commit && parent !== undefined) {
      // messages has no index on created_at, so the age window is found by
      // walking back from the newest message to the first one older than it,
      // which costs the messages of the window and no more; mm.seq then bounds
      // the primary key range of message_mentions (handle, seq).
      const windowStart = tx.now - tx.config.strandedMentionMaxAgeMs;
      const before = tx.sql.one<{ seq: number }>(
        "SELECT seq FROM messages WHERE created_at <= ? ORDER BY seq DESC LIMIT 1",
        windowStart,
      );
      const where = `FROM message_mentions mm
           JOIN users u ON u.handle = mm.handle
           JOIN messages m ON m.seq = mm.seq
           JOIN topics t ON t.name = m.topic
           WHERE u.parent = ? AND mm.handle <> ?
             AND mm.seq > ?
             AND (u.retired_at IS NOT NULL
                  OR (NOT EXISTS (SELECT 1 FROM sessions s WHERE s.handle = mm.handle AND s.ws_open = 1 AND s.state <> 'gone')
                      AND (u.last_seen IS NULL OR u.last_seen < ?)))
             AND mm.seq > COALESCE((SELECT c.seq FROM mention_cursors c WHERE c.handle = mm.handle), 0)
             AND mm.handed_to IS NULL AND m.author <> ? AND t.state = 'active' AND m.created_at > ?`;
      const args: SqlValue[] = [
        parent,
        me,
        Number(before?.seq ?? 0),
        tx.now - tx.config.strandedMentionQuietMs,
        me,
        windowStart,
      ];
      const cap = tx.config.strandedMentionsPerInbox;
      const seqs = tx.sql.all<{ seq: number }>(`SELECT DISTINCT mm.seq AS seq ${where} ORDER BY mm.seq LIMIT ?`, ...args, cap + 1)
        .map((r) => Number(r.seq));
      moreAddressed = seqs.length > cap;
      const taken = seqs.slice(0, cap);
      if (taken.length > 0) {
        const rows = tx.sql.all<{ seq: number; handle: string }>(
          `SELECT mm.seq AS seq, mm.handle AS handle ${where} AND mm.seq IN (SELECT value FROM json_each(?)) ORDER BY mm.seq, mm.handle`,
          ...args,
          JSON.stringify(taken),
        );
        for (const row of rows) {
          const marked = tx.sql.all(
            "UPDATE message_mentions SET handed_to = ? WHERE handle = ? AND seq = ? AND handed_to IS NULL RETURNING seq",
            me,
            row.handle,
            Number(row.seq),
          );
          if (marked.length === 0) continue;
          addressed.set(Number(row.seq), [...(addressed.get(Number(row.seq)) ?? []), row.handle]);
          handed += 1;
        }
      }
    }
    const tag = <T extends { seq: number }>(m: T): T & { addressed_to?: string[] } => {
      const list = addressed.get(m.seq);
      return list ? { ...m, addressed_to: list } : m;
    };
    const shown = new Set([...wakePage, ...digestPage].map((m) => Number(m.seq)));
    const strandedOnly = [...addressed.keys()].filter((seq) => !shown.has(seq));
    const strandedRows = strandedOnly.length === 0 ? [] : tx.sql.all<MessageRow>(
      "SELECT * FROM messages WHERE seq IN (SELECT value FROM json_each(?)) ORDER BY seq",
      JSON.stringify(strandedOnly),
    );
    const wakeOut = [...wakePage.map(wrapMessage), ...strandedRows.map(wrapMessage)]
      .sort((x, y) => x.seq - y.seq)
      .map(tag);
    const digestOut = digestPage.map(wrapMessage).map(tag);

    const maxRow = tx.sql.one<{ m: number | null }>("SELECT MAX(seq) AS m FROM messages");
    const max = Number(maxRow?.m ?? 0);
    const wakeThrough = wakeStop ? Number(wakeStop.seq) - 1 : max;
    const digestThrough = Math.min(
      wakeThrough,
      digestStop ? Number(digestStop.seq) - 1 : max,
    );
    // A `wake` topic holds only wake items. A `digest` topic's read mark
    // moves only through its digest items; its mentions are tracked by the
    // mention cursor, so they are neither repeated nor skipped.
    // Only the topics read above (M2 security review, second round).
    if (commit) tx.sql.exec(
      `UPDATE subscriptions SET last_read_seq = ?
       WHERE handle = ? AND level = 'wake' AND last_read_seq < ?
         AND topic IN (SELECT value FROM json_each(?))`,
      wakeThrough,
      me,
      wakeThrough,
      readTopics("wake"),
    );
    if (commit) tx.sql.exec(
      `UPDATE subscriptions SET last_read_seq = ?
       WHERE handle = ? AND level = 'digest' AND last_read_seq < ?
         AND topic IN (SELECT value FROM json_each(?))`,
      digestThrough,
      me,
      digestThrough,
      readTopics("digest"),
    );
    if (commit && wakeThrough > mentionCursor) {
      tx.sql.exec(
        `INSERT INTO mention_cursors (handle, seq) VALUES (?, ?)
         ON CONFLICT (handle) DO UPDATE SET seq = excluded.seq`,
        me,
        wakeThrough,
      );
    }
    // Stored task and administrator notices (B23), oldest first, removed
    // once returned. Their own page of the same size.
    const noticeRows = tx.sql.all<NoticeRow>(
      "SELECT id, kind, reason, wake, detail, created_at FROM notices WHERE handle = ? ORDER BY id LIMIT ?",
      me,
      limit + 1,
    );
    const noticePage = noticeRows.slice(0, limit);
    const lastNotice = noticePage.at(-1);
    if (commit && lastNotice) {
      tx.sql.exec("DELETE FROM notices WHERE handle = ? AND id <= ?", me, Number(lastNotice.id));
    }
    // Notices the per-user cap dropped since the last call (M2 security review).
    const drops = commit ? tx.sql.all<{ n: number }>("DELETE FROM notice_drops WHERE handle = ? RETURNING n", me) : tx.sql.all<{ n: number }>("SELECT n FROM notice_drops WHERE handle = ?", me);
    const droppedNotices = Number(drops[0]?.n ?? 0);
    const cleared = commit ? tx.sql.all<{ handle: string }>(
      "DELETE FROM doorbells WHERE handle = ? RETURNING handle",
      me,
    ) : [];
    if (commit) tx.sql.exec("DELETE FROM timers WHERE kind = 'doorbell' AND ref = ?", me);
    const truncated =
      wakeStop !== undefined || digestStop !== undefined || noticeRows.length > limit || moreTopics;
    // A truncated read must not leave the unread rest without a ring (issue
    // #104). Ring again only for unread wake items (including those beyond
    // the topic scan) or a stored notice that rang. The cap flag alone says
    // nothing about unread items. Each rearm leaves work for the next read.
    const wakeRest =
      wakeStop !== undefined ||
      unreadWakeBeyondTopics ||
      tx.sql.one("SELECT 1 AS x FROM notices WHERE handle = ? AND wake = 1 LIMIT 1", me) !== undefined;
    const rearmed = commit && truncated && wakeRest && rearmDoorbell(tx, me, tx.config.inboxTruncatedRingMs);
    return {
      value: {
        ...(!commit ? { selection: { wakeTopics: JSON.parse(readTopics("wake")) as string[], digestTopics: JSON.parse(readTopics("digest")) as string[], noticeIds: noticePage.map(n => Number(n.id)), messageIds: [...wakePage, ...digestPage].map(m => Number(m.seq)) } } : {}),
        wake: withAttachments(tx, wakeOut),
        digest: withAttachments(tx, digestOut),
        notices: noticePage.map(noticeValue),
        dropped_notices: droppedNotices,
        truncated,
        ...(moreTopics ? { more_topics: true } : {}),
        ...(moreAddressed ? { more_addressed: true } : {}),
        wake_through_seq: wakeThrough,
        digest_through_seq: digestThrough,
      },
      audit: {
        targetType: "user",
        targetId: me,
        detail: {
          wake: wakePage.length,
          ...(handed > 0 ? { handed } : {}),
          digest: digestPage.length,
          notices: noticePage.length,
          dropped_notices: droppedNotices,
          truncated,
          ...(moreTopics ? { more_topics: true } : {}),
          wake_through_seq: wakeThrough,
          digest_through_seq: digestThrough,
          doorbell_cleared: cleared.length > 0,
          ...(rearmed ? { doorbell_rearmed: true } : {}),
        },
      },
    };
}
