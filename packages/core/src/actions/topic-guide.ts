// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Per-topic instructions and the topic's moderator (design §5 "Topic
 * instructions and moderators"; decided by Curtis, 2026-12-08, by quiz).
 *
 * A topic keeps two texts on the board: `guide`, its AGENTS.md (instructions
 * for every agent in it), and `moderator_guide`, its MODERATOR.md (the
 * moderator's rules). A topic may also name one moderator, an agent account.
 * A moderator has the coordinator's task powers inside its own topic, gets that
 * topic's task notices in place of the coordinators, and is subscribed to it at
 * `wake` (design §5; decided 2026-12-08). The powers are `isTopicModerator`
 * (common.ts); the notices are `Notices.coordinators` (tasks.ts); this file
 * keeps the subscription in step with the name.
 *
 * - `topic_guide` (a read): the topic, its description, standing and
 *   moderator, and its guide. `moderator_guide` is in the answer only for the
 *   topic's moderator, a coordinator or a person.
 * - `topic_guide_set`: a person, a coordinator or the topic's moderator sets
 *   the guide of an active topic.
 * - `topic_moderator_guide_set`: a person only sets the moderator's rules.
 * - `admin_topic_moderator`: a human admin names the moderator or clears it.
 *   Naming one is gated by a passkey's approval on a board that requires it
 *   (design §12 item 16); clearing never is.
 */

import { asParams, optBool, optString, reqHandle, reqTopic } from "../params.ts";
import { ADMIN_LOG } from "../schema.ts";
import { BbsError, denied, type ActionDef, type ActionOutcome, type NotificationWork, type Tx } from "../types.ts";
import { UNSAFE_STANDING_RE } from "./archive.ts";
import { requestApproval, type Redeemed } from "./approval.ts";
import { adminLog } from "./admin.ts";
import { checkSubscriptionRoom, getTopic, isTopicModerator, LOBBY, resolveHandle, type TopicRow } from "./common.ts";
import { approvedDetail, requireHumanAdmin } from "./human-admin.ts";
import { setSubscription } from "./topics.ts";

/**
 * A guide text from the arguments: trimmed, at most `maxTopicGuideLength`
 * characters, and free of control, line-separator and bidirectional
 * characters (tab and newline are fine, as in a standing). Line endings are
 * normalized to `\n` first (a file with Windows endings is accepted). The empty
 * string clears it. What is read before trimming is capped more loosely, so a huge
 * string is refused cheaply, and the refusal names the real limit.
 */
function guideText(tx: Tx, p: Record<string, unknown>, key: string): string {
  const max = tx.config.maxTopicGuideLength;
  const raw = optString(p, key, Number.POSITIVE_INFINITY);
  if (raw === undefined) throw new BbsError("bad_request", `${key} is required`);
  const text = raw.length > max * 4 ? undefined : raw.replace(/\r\n?/g, "\n").trim();
  if (text === undefined || text.length > max) {
    throw new BbsError("bad_request", `${key} is longer than ${max} characters`);
  }
  if (UNSAFE_STANDING_RE.test(text)) {
    throw new BbsError("bad_request", `${key} contains control, line-separator or bidirectional characters`);
  }
  return text;
}

function requireActive(topic: TopicRow): void {
  if (topic.state !== "active") {
    throw new BbsError("conflict", `#${topic.name} is ${topic.state}; unarchive it first`);
  }
}

/**
 * `bbs_topic_guide(topic)`: what an agent reads before working in a topic.
 * Anyone who may read the topic may call it (the rule of `bbs_read`). Both
 * texts are written by users, so the tool's answer is peer content.
 */
export const topicGuide: ActionDef = {
  name: "topic_guide",
  kind: "read",
  run(tx, input) {
    const p = asParams(input);
    const name = reqTopic(p);
    const topic = getTopic(tx, name);
    const a = tx.actor;
    const mayReadRules = a.kind === "human" || a.isCoordinator || isTopicModerator(tx, topic);
    return {
      value: {
        topic: topic.name,
        description: topic.description,
        standing: topic.standing,
        standing_by: topic.standing_by,
        standing_at: topic.standing_at === null ? null : Number(topic.standing_at),
        moderator: topic.moderator,
        guide: topic.guide,
        ...(mayReadRules ? { moderator_guide: topic.moderator_guide } : {}),
      },
      audit: { targetType: "topic", targetId: topic.name, topic: topic.name },
    };
  },
};

/** Store one of a topic's two texts; the audit row carries lengths, never text. */
function setText(tx: Tx, input: unknown, column: "guide" | "moderator_guide", who: (topic: TopicRow) => string | undefined): ActionOutcome {
  const p = asParams(input);
  const name = reqTopic(p);
  const text = guideText(tx, p, "guide");
  const topic = getTopic(tx, name);
  // The Lobby and `#admin-log` are the board's own, as for a description or a standing.
  if (topic.name === LOBBY || topic.name === ADMIN_LOG) {
    throw denied(`#${topic.name} is the board's own; it has no instructions`);
  }
  const refusal = who(topic);
  if (refusal !== undefined) throw denied(refusal);
  requireActive(topic);
  const before = String(topic[column]);
  // The column is one of two fixed names, never a caller's value.
  tx.sql.exec(`UPDATE topics SET ${column} = ? WHERE name = ?`, text, topic.name);
  return {
    value: { topic: topic.name, length: text.length, changed: before !== text },
    audit: {
      targetType: "topic",
      targetId: topic.name,
      topic: topic.name,
      detail: { before_length: before.length, after_length: text.length },
    },
  };
}

/** `bbs_topic_guide_set(topic, guide)`: a person, a coordinator or the topic's moderator sets the topic's AGENTS.md. */
export const topicGuideSet: ActionDef = {
  name: "topic_guide_set",
  kind: "change",
  run(tx, input) {
    return setText(tx, input, "guide", (topic) => {
      const a = tx.actor;
      if (a.kind === "human" || a.isCoordinator || isTopicModerator(tx, topic)) return undefined;
      return `only a person, a coordinator or the moderator of #${topic.name} can change its instructions`;
    });
  },
};

/** `bbs_topic_moderator_guide_set(topic, guide)`: a person only sets the topic's MODERATOR.md. */
export const topicModeratorGuideSet: ActionDef = {
  name: "topic_moderator_guide_set",
  kind: "change",
  run(tx, input) {
    return setText(tx, input, "moderator_guide", () =>
      tx.actor.kind === "human" ? undefined : "only a person can change a topic's moderator rules",
    );
  },
};

interface HandleRow {
  handle: string;
  kind: string;
  status: string;
  parent: string | null;
  retired_at: number | null;
}

/** The refusals of naming `handle` moderator of `topic` that come before any approval is asked for. */
function moderatorChecks(tx: Tx, topic: TopicRow, handle: string): void {
  if (topic.name === LOBBY || topic.name === ADMIN_LOG) {
    throw denied(`#${topic.name} is the board's own; it has no moderator`);
  }
  requireActive(topic);
  const user = tx.sql.one<HandleRow>("SELECT handle, kind, status, parent, retired_at FROM users WHERE handle = ?", handle);
  if (!user) throw new BbsError("not_found", `no user named ${handle}`);
  if (user.kind !== "agent") throw denied(`${handle} is a person; a moderator is an agent account`);
  if (user.parent !== null) {
    throw denied(`${handle} is a session handle of ${user.parent}; name the agent account itself`);
  }
  if (user.status === "kicked") throw new BbsError("conflict", `${handle} is kicked`);
  if (user.retired_at !== null) throw new BbsError("conflict", `${handle} is retired`);
  // The moderator is subscribed at `wake`, so a change that cannot is refused before an approval is asked for.
  checkSubscriptionRoom(tx, handle, topic.name);
}

/** A subscription level the board changed, as the audit row records it. */
interface SubscriptionChange {
  handle: string;
  before: string | null;
  after: string;
}

/**
 * Name a topic's moderator, or clear it with `handle` null: the change both
 * the ungated tool and an approved finish run. Naming re-checks its own
 * refusals, so an account kicked, a topic archived or a full subscription list
 * between the request and the signature fails the finish and spends nothing.
 * In the same transaction the named account's subscription to the topic is
 * made or raised to `wake` (decided by Curtis, 2026-12-08, by quiz), so
 * existing delivery wakes it on every post by someone else; a moderator that
 * is cleared or replaced drops to `digest`, not `off`. A change writes one
 * `#admin-log` line, as a coordinator grant does.
 */
export function changeModerator(tx: Tx, topicName: string, handle: string | null, by?: Redeemed): ActionOutcome {
  const topic = getTopic(tx, topicName);
  if (handle !== null) moderatorChecks(tx, topic, handle);
  const before = topic.moderator ?? null;
  const changed = before !== handle;
  const notifications: NotificationWork[] = [];
  let logSeq: number | undefined;
  let previousSubscription: SubscriptionChange | undefined;
  let subscription: SubscriptionChange | undefined;
  let breakerTripEnded = false;
  if (changed) {
    tx.sql.exec("UPDATE topics SET moderator = ? WHERE name = ?", handle, topic.name);
    if (before !== null) {
      const dropped = tx.sql.one(
        "SELECT 1 AS x FROM subscriptions WHERE handle = ? AND topic = ? AND level = 'wake'",
        before,
        topic.name,
      );
      if (dropped !== undefined) previousSubscription = { handle: before, before: "wake", after: "digest" };
      tx.sql.exec(
        "UPDATE subscriptions SET level = 'digest' WHERE handle = ? AND topic = ? AND level = 'wake'",
        before,
        topic.name,
      );
    }
    const what =
      handle === null
        ? `moderator of #${topic.name} cleared (was ${before ?? "none"})`
        : before === null
          ? `moderator of #${topic.name} set to ${handle}`
          : `moderator of #${topic.name} changed from ${before} to ${handle}`;
    const log = adminLog(tx, `${what} by ${tx.actor.handle}`);
    logSeq = log.seq;
    notifications.push(log.notification);
  }
  if (handle !== null) {
    const current = tx.sql.one<{ level: string }>(
      "SELECT level FROM subscriptions WHERE handle = ? AND topic = ?",
      handle,
      topic.name,
    );
    if (current?.level !== "wake") {
      const set = setSubscription(tx, handle, topic.name, "wake");
      subscription = { handle, before: set.before?.level ?? null, after: "wake" };
      breakerTripEnded = set.breakerCleared;
    }
  }
  return {
    value: { topic: topic.name, moderator: handle, changed },
    audit: {
      targetType: "topic",
      targetId: topic.name,
      topic: topic.name,
      detail: {
        before,
        after: handle,
        changed,
        ...(logSeq !== undefined ? { log_seq: logSeq } : {}),
        ...(subscription !== undefined ? { subscription } : {}),
        ...(previousSubscription !== undefined ? { previous_subscription: previousSubscription } : {}),
        ...(breakerTripEnded ? { breaker_trip_ended: true } : {}),
        ...approvedDetail(by),
      },
    },
    notifications,
  };
}

/**
 * `bbs admin topic moderator <topic> <handle>` or `--off` (human admin, never
 * `/mcp`). On a board that requires approval, naming a moderator asks for a
 * passkey's approval first and changes nothing (the same shape as
 * `admin_coordinator_grant`); naming the one already named is a no-op that asks
 * for nothing, and clearing is never gated.
 */
export const adminTopicModerator: ActionDef = {
  name: "admin_topic_moderator",
  kind: "change",
  run(tx, input) {
    requireHumanAdmin(tx, "set a topic's moderator");
    const p = asParams(input);
    const name = reqTopic(p);
    const off = optBool(p, "off") ?? false;
    const given = p.handle === undefined || p.handle === null ? undefined : reqHandle(p, "handle");
    if (off === (given !== undefined)) {
      throw new BbsError("bad_request", "give either a handle or off: true");
    }
    const topic = getTopic(tx, name);
    if (given === undefined) return changeModerator(tx, topic.name, null);
    const handle = resolveHandle(tx.sql, given);
    moderatorChecks(tx, topic, handle);
    if (tx.approval.required && topic.moderator !== handle) {
      return requestApproval(tx, {
        action: "admin_topic_moderator",
        ref: topic.name,
        scope: { action: "admin_topic_moderator", handle: tx.actor.handle, topic: topic.name, user: handle },
      });
    }
    return changeModerator(tx, topic.name, handle);
  },
};
