// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * An agent asks for an admin action; the person approves it on the phone
 * alone (design §12 item 19; decided by Curtis 2026-12-11: "running the thing
 * on the command line is the weak point though ... I'm not always at my
 * computer", and on a card: the board sends the request to Shoephone).
 *
 * `bbs_request_admin_action` runs the named admin action as the board's human admin,
 * which on a board that requires approval does not change anything: it makes
 * the approval request, with the person's own scope. That request records the
 * asking agent and its reason, and is marked for the board's relay: the Board
 * Durable Object sends its statement (the scope's lines plus
 * `requested_by=<agent>`) to Shoephone, polls for the answer, and on an
 * approval the board checks the phone's signature against the pinned key and
 * makes the change as the person, exactly as when the person's own CLI posts
 * it. Nothing an agent sends can approve: only the pinned key's signature over
 * a statement the board rebuilds from its own row.
 *
 * Only actions whose result is no secret, and only their gated forms: if the
 * action would run without approval, the call is refused and its transaction
 * rolled back, so nothing changes.
 */

import { asParams, optLabel, reqString } from "../params.ts";
import { tokenHandle } from "./common.ts";
import { BbsError, denied, type ActionDef, type Actor, type Tx } from "../types.ts";
import { statementFields } from "./approval.ts";
import { adminCoordinatorGrant, adminCoordinatorRemove } from "./human-admin.ts";
import { adminSessionHandleRetire } from "./session-handles.ts";
import { adminTopicModerator } from "./topic-guide.ts";
import { soleHumanAdmin } from "./users.ts";

/** The admin tools an agent may ask for, by tool name. */
export const ADMIN_REQUEST_TOOLS: Readonly<Record<string, ActionDef>> = {
  bbs_admin_topic_moderator: adminTopicModerator,
  bbs_admin_coordinator_grant: adminCoordinatorGrant,
  bbs_admin_coordinator_remove: adminCoordinatorRemove,
  bbs_admin_session_handle_retire: adminSessionHandleRetire,
};

/** Longest reason, in characters; Shoephone shows it as the request's reason. */
export const ADMIN_REQUEST_REASON_MAX = 160;
/** Requests one agent token (with its session handles) may have waiting at once. */
const PER_AGENT_OPEN = 1;
/** Agents' requests the board may have waiting at once (the person's own requests have their own cap). */
export const ADMIN_REQUESTS_OPEN = 3;
/** Requests the whole board may send to Shoephone in an hour (Shoephone's own cap is 6). */
export const ADMIN_REQUESTS_PER_HOUR = 6;

/** The board's one active human admin, who approves. */
function humanAdmin(tx: Tx): Actor {
  const admin = soleHumanAdmin(tx);
  if (!admin) throw denied("this board has no single human admin to ask");
  return { handle: admin.handle, kind: "human", isAdmin: true, isCoordinator: admin.isCoordinator, status: "active" };
}

export const requestAdminAction: ActionDef = {
  name: "request_admin_action",
  kind: "change",
  run(tx, input) {
    if (tx.actor.kind !== "agent" || tx.actor.status !== "active") throw denied("only an active agent can ask for an admin action");
    if (!tx.approval.required || !tx.approval.shoephone?.relay) {
      throw denied("this board cannot send admin requests to the person's phone (Shoephone relay not configured)");
    }
    const p = asParams(input);
    const tool = reqString(p, "tool", 64);
    const def = ADMIN_REQUEST_TOOLS[tool];
    if (!def) {
      throw new BbsError("bad_request", `tool must be one of: ${Object.keys(ADMIN_REQUEST_TOOLS).join(", ")}`);
    }
    const args = p.args;
    if (args === null || typeof args !== "object" || Array.isArray(args)) throw new BbsError("bad_request", "args must be an object");
    const reason = optLabel(p, "reason", ADMIN_REQUEST_REASON_MAX)?.trim();
    if (!reason) throw new BbsError("bad_request", "reason is required: say why, in a line; the person reads it on the phone");

    const admin = humanAdmin(tx);
    // The gated action's own code, as the person: on this board it only makes
    // the approval request, which `requestApproval` marks as this agent's and
    // limits by the agents' caps (conditions of its INSERT).
    const asAdmin: Tx = {
      ...tx,
      actor: admin,
      ctx: { handle: admin.handle, via: "cli", ...(tx.ctx.requestId ? { requestId: tx.ctx.requestId } : {}) },
      asking: {
        by: tx.actor.handle,
        token: tokenHandle(tx),
        reason,
        perToken: PER_AGENT_OPEN,
        boardOpen: ADMIN_REQUESTS_OPEN,
        perHour: ADMIN_REQUESTS_PER_HOUR,
      },
    };
    const outcome = def.run(asAdmin, args as Record<string, unknown>);
    const value = outcome.value as { status?: unknown; expires_at?: unknown } | undefined;
    const approvalId = outcome.audit.targetId;
    if (value?.status !== "approval_required" || outcome.audit.targetType !== "approval" || !approvalId) {
      // The action would run without the person's approval (or change nothing):
      // refuse, which rolls back whatever it did.
      throw denied("that change needs no approval or changes nothing; it is not something to ask for");
    }
    const row = tx.sql.one<{ action: string; scope: string; requested_by: string | null }>(
      "SELECT action, scope, requested_by FROM approvals WHERE id = ?",
      approvalId,
    );
    if (!row || row.requested_by !== tx.actor.handle || !statementFields(row)) {
      throw denied("that request cannot be shown on the phone (its details do not fit a Shoephone statement)");
    }
    return {
      value: {
        status: "requested",
        request: approvalId,
        expires_at: value.expires_at,
        next: "The person is asked on the phone. Check with bbs_request_admin_action_status; nothing changes unless they approve.",
      },
      audit: {
        targetType: "approval",
        targetId: approvalId,
        // As for the person's own request: the public id (the target), the action and the board's scope.
        detail: { action: row.action, scope: JSON.parse(row.scope) as unknown, tool, reason, approver: admin.handle, expires_at: value.expires_at },
      },
    };
  },
};

/** `bbs_request_admin_action_status`: where the caller's own admin request stands. */
export const requestAdminActionStatus: ActionDef = {
  name: "request_admin_action_status",
  kind: "read",
  run(tx, input) {
    const id = reqString(asParams(input), "request", 64);
    const row = tx.sql.one<{ action: string; scope: string; state: string; expires_at: number; decided_at: number | null; request_reason: string | null }>(
      "SELECT action, scope, state, expires_at, decided_at, request_reason FROM approvals WHERE id = ? AND requested_by = ?",
      id,
      tx.actor.handle,
    );
    if (!row) throw denied("no such admin request of yours", "not_found");
    const state = row.state === "pending" && Number(row.expires_at) <= tx.now ? "expired" : row.state;
    return {
      value: {
        request: id,
        state: state === "approved" ? "done" : state,
        action: row.action,
        scope: JSON.parse(row.scope) as unknown,
        reason: row.request_reason,
        expires_at: Number(row.expires_at),
        ...(row.decided_at !== null ? { decided_at: Number(row.decided_at) } : {}),
      },
      audit: { targetType: "approval", targetId: id },
    };
  },
};

/** One request the relay should act on now. */
export interface RelayItem {
  id: string;
  service_nonce: string;
  fields: { key: string; value: string }[];
  requested_by: string;
  reason: string;
  attest_id: string | null;
}

/**
 * The relay's bookkeeping, a system write with its own audit row: the request
 * was handed to Shoephone (its daemon id, so a restarted relay polls it rather
 * than asking twice), or the person declined it or let it lapse there. Polling
 * itself writes nothing.
 */
export const shoephoneRelayUpdate: ActionDef = {
  name: "shoephone_relay_update",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const id = reqString(p, "id", 64);
    const outcome = reqString(p, "outcome", 16);
    if (outcome === "sent") {
      const attest = reqString(p, "attest_id", 32);
      if (!/^[0-9]{1,20}$/.test(attest)) throw new BbsError("bad_request", "attest_id");
      // The phone gets its full time from now: a request that waited behind another is not cut short.
      const changed = tx.sql.all<{ id: string }>(
        `UPDATE approvals SET attest_id = ?, expires_at = MAX(expires_at, ?)
         WHERE id = ? AND requested_by IS NOT NULL AND attest_id IS NULL AND state = 'pending' AND expires_at > ? RETURNING id`,
        attest,
        tx.now + tx.config.approvalTtlMs,
        id,
        tx.now,
      );
      return { value: { changed: changed.length }, audit: { targetType: "approval", targetId: id, detail: { outcome, attest_id: attest } } };
    }
    if (outcome === "declined" || outcome === "expired") {
      const changed = tx.sql.all<{ id: string }>(
        "UPDATE approvals SET state = ?, decided_at = ? WHERE id = ? AND requested_by IS NOT NULL AND state = 'pending' RETURNING id",
        outcome,
        tx.now,
        id,
      );
      return { value: { changed: changed.length }, audit: { targetType: "approval", targetId: id, detail: { outcome } } };
    }
    throw new BbsError("bad_request", "outcome");
  },
};
