// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * A task's step that needs the person's yes, asked on their phone (design §12
 * item 20; board task 60, Curtis 2026-12-12: a moderator's approval items
 * should reach him as Shoephone taps, not as board notices).
 *
 * `bbs_task_request_approval` is for the topic's moderator or a coordinator. It
 * uses item 19's path whole: an `approvals` row of the human admin's, marked
 * with the asking agent, relayed to Shoephone, and approved only by the pinned
 * key's signature over the statement the board rebuilds from its own row. The
 * statement holds the step and the risk word for word.
 *
 * The answer changes nothing but the task's log: an approval is a comment by
 * the person that quotes what was signed; a decline, a lapse and a request that
 * never reached the phone are comments by `system`, which no user can write as.
 * Only a signature makes the first kind, so silence is never a yes. The task's
 * state is left alone: whoever holds it acts on the answer.
 *
 * No person is notified by the board (no notice, no mention, no waiting-list
 * item): Shoephone is the one channel. The asking agent and the task's agent
 * assignee get a task notice.
 */

import { asParams, optInt, reqLabel, type Params } from "../params.ts";
import { BbsError, denied, type ActionDef, type ActionOutcome, type NotificationWork, type Tx } from "../types.ts";
import { getTopic, isTopicModerator, requireActiveTopic } from "./common.ts";
import { requestApproval, statementFields } from "./approval.ts";
import { askingAs, phoneApprover, requirePhoneAsk } from "./phone-ask.ts";
import { addComment, getTask, Notices, reqTaskId, requireUnfinished, type TaskRow } from "./tasks.ts";

/** Longest `step` and `risk`, in characters (Shoephone's own limit is 512 bytes a line). */
export const TASK_APPROVAL_TEXT_MAX = 400;
/** The task's title is context on the phone; a longer one is cut. */
const TITLE_SHOWN_MAX = 100;
/** After a decline or silence, the same task may not ask the phone again for this long. */
export const TASK_APPROVAL_RETRY_MS = 4 * 60 * 60_000;
/** How long past its expiry a request is closed here, if the phone's own answer has not closed it. */
export const TASK_APPROVAL_LAPSE_GRACE_MS = 60_000;

const TIMER = "task_approval_lapse";
/** How the board's own comments open; the retry rule finds a refusal by them. */
const DECLINED = "Phone approval declined";
const UNANSWERED = "Phone approval unanswered";
const NOT_DELIVERED = "Phone approval not delivered";

interface Scope {
  task: number;
  step: string;
  risk: string;
}

/** An `approvals` row as this file needs it. */
export interface AskedRow {
  id: string;
  scope: string;
  requested_by: string | null;
}

function text(p: Params, key: string): string {
  const v = reqLabel(p, key, TASK_APPROVAL_TEXT_MAX).trim();
  if (v === "") throw new BbsError("bad_request", `${key} is empty`);
  return v;
}

function armLapse(tx: Tx, approval: string, task: number, due: number): void {
  clearLapse(tx, approval, task);
  tx.sql.exec("INSERT INTO timers (due_at, kind, ref) VALUES (?, ?, ?)", due, TIMER, `${approval}:${task}`);
}

function clearLapse(tx: Tx, approval: string, task: number): void {
  tx.sql.exec("DELETE FROM timers WHERE kind = ? AND ref = ?", TIMER, `${approval}:${task}`);
}

function comment(tx: Tx, task: number, author: string, body: string): number {
  const id = addComment(tx, task, author, body, null, { read: false });
  tx.sql.exec("UPDATE tasks SET updated_at = ? WHERE id = ?", tx.now, task);
  return id;
}

/** Tell the asking agent and the task's assignee, agents only. `ring` wakes them; otherwise it waits in their inbox. */
function tell(tx: Tx, task: TaskRow, requestedBy: string | null, ring: boolean): NotificationWork[] {
  const notices = new Notices(tx);
  for (const [handle, as] of [[task.assignee, "assignee"], [requestedBy, "mentioned"]] as const) {
    if (handle === null) continue;
    if (tx.sql.one<{ kind: string }>("SELECT kind FROM users WHERE handle = ?", handle)?.kind !== "agent") continue;
    notices.add(handle, as, "task_comment", task, ring);
  }
  return notices.list;
}

/** `bbs_task_request_approval(task, step, risk)`. */
export const taskRequestApproval: ActionDef = {
  name: "task_request_approval",
  kind: "change",
  run(tx, input) {
    requirePhoneAsk(tx, "the person's approval");
    const p = asParams(input);
    const id = reqTaskId(p);
    const step = text(p, "step");
    const risk = text(p, "risk");
    const task = getTask(tx, id);
    const topic = getTopic(tx, task.topic);
    requireActiveTopic(topic);
    if (!isTopicModerator(tx, topic) && !tx.actor.isCoordinator) {
      throw denied(`only the moderator of #${topic.name} or a coordinator can ask the person to approve a step of task ${id}`);
    }
    requireUnfinished(task);
    const refused = tx.sql.one(
      `SELECT 1 AS x FROM task_comments
       WHERE task = ? AND author = 'system' AND created_at > ? AND (body LIKE ? OR body LIKE ?)`,
      id,
      tx.now - TASK_APPROVAL_RETRY_MS,
      `${DECLINED}%`,
      `${UNANSWERED}%`,
    );
    if (refused) {
      throw denied(
        `the person declined or did not answer a request on task ${id} in the last ${TASK_APPROVAL_RETRY_MS / 3_600_000} hours; do not ask again yet`,
        "rate_limited",
      );
    }

    const admin = phoneApprover(tx);
    const title = [...task.title];
    const outcome = requestApproval(askingAs(tx, admin, `Task ${id} in #${topic.name}`), {
      action: "task_approval",
      ref: String(id),
      scope: {
        action: "task_approval",
        handle: admin.handle,
        topic: topic.name,
        task: id,
        title: title.length > TITLE_SHOWN_MAX ? `${title.slice(0, TITLE_SHOWN_MAX - 1).join("")}…` : task.title,
        step,
        risk,
      },
    });
    const approval = String(outcome.audit.targetId);
    const row = tx.sql.one<AskedRow & { expires_at: number }>(
      "SELECT id, scope, requested_by, expires_at FROM approvals WHERE id = ?",
      approval,
    );
    if (!row || !statementFields(row)) {
      throw new BbsError("bad_request", "that text does not fit on the phone: each of step and risk may be at most 512 bytes");
    }
    const expiresAt = Number(row.expires_at);
    armLapse(tx, approval, id, expiresAt + TASK_APPROVAL_LAPSE_GRACE_MS);
    const commentId = comment(
      tx,
      id,
      "system",
      `Phone approval asked (${approval}): ${tx.actor.handle} asked ${admin.handle} to approve this step on the phone. ` +
        `Step: ${JSON.stringify(step)} Risk: ${JSON.stringify(risk)} It is not approved unless ${admin.handle}'s approval is recorded below.`,
    );
    return {
      value: {
        status: "requested",
        request: approval,
        task: id,
        expires_at: expiresAt,
        next:
          "The person is asked on the phone. The answer is recorded on the task, and you get a task notice. " +
          "Do not take the step unless the task has their approval of it; no answer is not a yes.",
      },
      audit: {
        targetType: "task",
        targetId: String(id),
        topic: topic.name,
        detail: { approval, scope: JSON.parse(row.scope) as unknown, approver: admin.handle, comment: commentId, expires_at: expiresAt },
      },
    };
  },
};

/**
 * The person approved on the phone (`applyGated`, as the person, after the
 * signature held): their comment on the task, quoting the signed text from the
 * stored scope. It approves that step and nothing else.
 */
export function recordTaskApproval(tx: Tx, row: AskedRow): ActionOutcome {
  const scope = JSON.parse(row.scope) as Scope;
  const task = getTask(tx, scope.task);
  clearLapse(tx, row.id, task.id);
  const commentId = comment(
    tx,
    task.id,
    tx.actor.handle,
    `Approved on the phone (${row.id}), asked by ${row.requested_by}. ` +
      `Step: ${JSON.stringify(scope.step)} Risk shown: ${JSON.stringify(scope.risk)} This approves that step only.`,
  );
  const notifications = tell(tx, task, row.requested_by, true);
  return {
    value: { task: task.id, comment: commentId, approved: true },
    audit: { targetType: "task", targetId: String(task.id), topic: task.topic, detail: { comment: commentId } },
    notifications,
  };
}

/** The request ended without an approval: a comment by `system` on the task, if the task is still here. */
export function recordTaskNotApproved(
  tx: Tx,
  row: { id: string; task: number; requested_by: string | null },
  why: "declined" | "unanswered" | "not_delivered",
): NotificationWork[] {
  clearLapse(tx, row.id, row.task);
  const task = tx.sql.one<TaskRow>("SELECT * FROM tasks WHERE id = ?", row.task);
  if (!task) return [];
  const body = {
    declined: `${DECLINED} (${row.id}): the step was refused on the phone. Do not take it.`,
    unanswered: `${UNANSWERED} (${row.id}): no approval came back from the phone in time. This is not a yes: do not take the step.`,
    not_delivered: `${NOT_DELIVERED} (${row.id}): Shoephone did not confirm in time that it took the request, so the person has probably not seen it. The step is not approved.`,
  }[why];
  comment(tx, task.id, "system", body);
  // A decline is an answer and rings; silence only waits in the inbox, so it cannot start a loop of asking again.
  return tell(tx, task, row.requested_by, why === "declined");
}

/** The relay handed the request to the phone, which moved its expiry: the lapse moves with it. */
export function taskApprovalSent(tx: Tx, row: AskedRow, expiresAt: number): void {
  armLapse(tx, row.id, (JSON.parse(row.scope) as Scope).task, expiresAt + TASK_APPROVAL_LAPSE_GRACE_MS);
}

/** The task a `task_approval` request's scope names. */
export function taskOfScope(scope: string): number {
  return (JSON.parse(scope) as Scope).task;
}

/**
 * Timer `task_approval_lapse`: nothing closed the request in time (it never got
 * to the phone, or the daemon's answer never came), so the board does, and the
 * task says so. The row may already be gone (pruned, or its person's sign-ins
 * revoked); the timer still stands, so the task is told either way.
 */
export const taskApprovalLapse: ActionDef = {
  name: "task_approval_lapse",
  kind: "change",
  run(tx, input) {
    const timerId = optInt(asParams(input), "timer", 1, Number.MAX_SAFE_INTEGER) ?? 0;
    const timer = tx.sql.one<{ ref: string }>("SELECT ref FROM timers WHERE id = ? AND kind = ?", timerId, TIMER);
    if (!timer) throw new BbsError("not_found", `no task approval timer ${timerId}`);
    tx.sql.exec("DELETE FROM timers WHERE id = ?", timerId);
    const [id = "", taskText = ""] = timer.ref.split(":");
    const task = Number(taskText);
    const closed = tx.sql.all<{ requested_by: string | null; attest_id: string | null }>(
      `UPDATE approvals SET state = 'expired', decided_at = ?
       WHERE id = ? AND state = 'pending' RETURNING requested_by, attest_id`,
      tx.now,
      id,
    )[0];
    const why = closed && closed.attest_id === null ? "not_delivered" : "unanswered";
    const notifications = recordTaskNotApproved(tx, { id, task, requested_by: closed?.requested_by ?? null }, why);
    return {
      value: { outcome: why },
      audit: { targetType: "approval", targetId: id, detail: { timer: timerId, task, outcome: why } },
      notifications,
    };
  },
};
