// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * What an agent's requests to the person's phone share (design §12 items 19
 * and 20): who is asked, that the board can ask at all, and the limits, which
 * `requestApproval` applies as conditions of its INSERT to both kinds together,
 * since both use Shoephone's one slot and hourly cap.
 */

import { denied, type Actor, type Tx } from "../types.ts";
import { tokenHandle } from "./common.ts";
import { soleHumanAdmin } from "./users.ts";

/** Requests one agent token (with its session handles) may have waiting at once. */
const PER_AGENT_OPEN = 1;
/** Agents' requests the board may have waiting at once (the person's own requests have their own cap). */
export const PHONE_REQUESTS_OPEN = 3;
/** Requests the whole board may send to Shoephone in an hour (Shoephone's own cap is 6). */
export const PHONE_REQUESTS_PER_HOUR = 6;

/** Refuse unless an active agent is asking, on a board that can reach the phone. */
export function requirePhoneAsk(tx: Tx, what: string): void {
  if (tx.actor.kind !== "agent" || tx.actor.status !== "active") throw denied(`only an active agent can ask for ${what}`);
  if (!tx.approval.required || !tx.approval.shoephone?.relay) {
    throw denied("this board cannot send requests to the person's phone (Shoephone relay not configured)");
  }
}

/** The board's one active human admin, who approves. */
export function phoneApprover(tx: Tx): Actor {
  const admin = soleHumanAdmin(tx);
  if (!admin) throw denied("this board has no single human admin to ask");
  return { handle: admin.handle, kind: "human", isAdmin: true, isCoordinator: admin.isCoordinator, status: "active" };
}

/** The same transaction as `admin`, marked as this agent's request: what it asks for is only requested, under the agents' limits. */
export function askingAs(tx: Tx, admin: Actor, reason: string): Tx {
  return {
    ...tx,
    actor: admin,
    ctx: { handle: admin.handle, via: "cli", ...(tx.ctx.requestId ? { requestId: tx.ctx.requestId } : {}) },
    asking: {
      by: tx.actor.handle,
      token: tokenHandle(tx),
      reason,
      perToken: PER_AGENT_OPEN,
      boardOpen: PHONE_REQUESTS_OPEN,
      perHour: PHONE_REQUESTS_PER_HOUR,
    },
  };
}
