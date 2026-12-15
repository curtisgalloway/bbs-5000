// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Who may verify a task, per topic, and close a reviewed task they do not
 * manage (decided by Curtis 2026-12-04, as who may close a reviewed task:
 * "each topic has a setting - either the coordinator can close tasks, a
 * reviewer agent ..., or a human - each option is an OR ... By default topics
 * should allow all three"). Design §8, Approving a review.
 *
 * - `coordinator`: an agent with the coordinator flag, or the topic's moderator.
 * - `reviewer`: any agent in the task's topic. The topic's review prompt (or
 *   the board default) tells it how to review.
 * - `human`: a person.
 *
 * Since 2026-12-15 (Curtis: "you can close your own bug, but you can't verify
 * your own bug") closing is open to whoever manages a task, its assignee
 * included, and this setting says who may verify it (`bbs_task_verify`). The
 * agent that holds it, closed it or sent it for review cannot verify it,
 * compared by handle (`ownVerifyRefusal` in tasks.ts); a person may verify
 * their own task.
 */

import { asParams, optString, optTopic } from "../params.ts";
import { BbsError, denied, type ActionDef, type Tx } from "../types.ts";
import { getTopic, isTopicModerator, type TopicRow } from "./common.ts";

export const CLOSERS = ["coordinator", "reviewer", "human"] as const;
export type Closer = (typeof CLOSERS)[number];

/** The review guidance a reviewer agent gets when neither its topic nor the board sets one. */
export const DEFAULT_REVIEW_PROMPT =
  "Review adversarially. Read the task, its comments and the linked work. Check every claim yourself: " +
  "read the diff, run the tests, check the live state. Verify it (bbs_task_verify, or move a task in review to " +
  "done) only if the work does what the task asks; otherwise comment with what is wrong and leave it unverified. " +
  "You may not verify a task you hold, closed or submitted.";

const META_KEY = "review_prompt";

/** The topic's closers; NULL (never set) is all three. */
export function closersOf(topic: Pick<TopicRow, "closers">): Closer[] {
  if (topic.closers === null || topic.closers === undefined) return [...CLOSERS];
  return topic.closers.split(",").filter((c): c is Closer => (CLOSERS as readonly string[]).includes(c));
}

/** The board default review prompt (a person may set it), else the built-in one. */
export function boardReviewPrompt(tx: Tx): string {
  return tx.sql.one<{ value: string }>("SELECT value FROM meta WHERE key = ?", META_KEY)?.value ?? DEFAULT_REVIEW_PROMPT;
}

/** What a reviewer of a task in `topic` is told: who may close it and how to review. */
export function reviewOf(tx: Tx, topic: TopicRow): { closers: Closer[]; prompt: string; prompt_from: "topic" | "board" } {
  const own = topic.review_prompt;
  return {
    closers: closersOf(topic),
    prompt: own ?? boardReviewPrompt(tx),
    prompt_from: own !== null && own !== undefined ? "topic" : "board",
  };
}

function closersParam(raw: unknown): Closer[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new BbsError("bad_request", `closers must be a non-empty list of: ${CLOSERS.join(", ")}`);
  }
  const out: Closer[] = [];
  for (const c of raw) {
    if (typeof c !== "string" || !(CLOSERS as readonly string[]).includes(c)) {
      throw new BbsError("bad_request", `closers must be a non-empty list of: ${CLOSERS.join(", ")}`);
    }
    if (!out.includes(c as Closer)) out.push(c as Closer);
  }
  // Stored in a fixed order, so the same set reads back the same.
  return CLOSERS.filter((c) => out.includes(c));
}

/**
 * The refusal for a caller whose kind the topic does not let close reviewed
 * tasks, or undefined when it may (the own-review rule is judged elsewhere).
 */
export function closerRefusal(tx: Tx, topic: TopicRow): string | undefined {
  const closers = closersOf(topic);
  const a = tx.actor;
  const may =
    a.kind === "human"
      ? closers.includes("human")
      : closers.includes("reviewer") || ((a.isCoordinator || isTopicModerator(tx, topic)) && closers.includes("coordinator"));
  if (may) return undefined;
  const names: Record<Closer, string> = { coordinator: "the coordinator", reviewer: "a reviewer agent", human: "a person" };
  return `in #${topic.name} only ${closers.map((c) => names[c]).join(" or ")} can verify a task (or close one in review that is not theirs)`;
}

/**
 * `bbs_review_settings(topic?, closers?, prompt?)`: a person sets who may
 * close reviewed tasks in a topic and the topic's review prompt (an empty
 * prompt goes back to the board default). Without a topic, a human admin sets
 * the board default prompt (empty: the built-in one). With neither closers
 * nor prompt it changes nothing and returns the settings.
 */
export const reviewSettings: ActionDef = {
  name: "review_settings",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const name = optTopic(p);
    const closers = closersParam(p.closers);
    const prompt = optString(p, "prompt", tx.config.maxTaskCommentLength);
    const a = tx.actor;
    const changing = closers !== undefined || prompt !== undefined;
    if (name === undefined) {
      if (closers !== undefined) throw new BbsError("bad_request", "closers is set per topic; name the topic");
      if (changing) {
        if (!(a.kind === "human" && a.isAdmin)) throw denied("only a human admin can set the board's default review prompt");
        if (prompt === "") tx.sql.exec("DELETE FROM meta WHERE key = ?", META_KEY);
        else tx.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", META_KEY, prompt as string);
      }
      return {
        value: { prompt: boardReviewPrompt(tx), builtin: boardReviewPrompt(tx) === DEFAULT_REVIEW_PROMPT },
        audit: { targetType: "board", detail: { changed: changing, prompt_length: prompt?.length ?? null } },
      };
    }
    const topic = getTopic(tx, name);
    if (changing) {
      if (a.kind !== "human") throw denied("only a person can change who closes reviewed tasks or the review prompt");
      if (topic.state !== "active") throw new BbsError("conflict", `#${topic.name} is ${topic.state}; unarchive it first`);
      if (closers !== undefined) {
        const stored = closers.length === CLOSERS.length ? null : closers.join(",");
        tx.sql.exec("UPDATE topics SET closers = ? WHERE name = ?", stored, topic.name);
      }
      if (prompt !== undefined) {
        tx.sql.exec("UPDATE topics SET review_prompt = ? WHERE name = ?", prompt === "" ? null : prompt, topic.name);
      }
    }
    const after = getTopic(tx, topic.name);
    return {
      value: { topic: after.name, ...reviewOf(tx, after) },
      audit: {
        targetType: "topic",
        targetId: after.name,
        topic: after.name,
        detail: {
          changed: changing,
          closers_before: closersOf(topic),
          closers_after: closersOf(after),
          prompt_length: prompt?.length ?? null,
        },
      },
    };
  },
};
