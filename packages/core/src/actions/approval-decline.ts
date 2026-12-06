// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Declining an approval request (issue #18, design §12): the write half.
 * Called by `Board.approvalDecline` under its own audit name, as the request's
 * person, `via = web`. Whoever holds the secret approval id may decline: no
 * passkey signs it (owner decision, 2026-12-04), so the id is the whole proof.
 *
 * The request is spent by one conditional UPDATE judged by the rows it
 * changes, so a decline racing a finish yields exactly one winner, and a
 * decline of an unknown, expired, approved or already declined request changes
 * nothing. A decline does nothing else: no cooldown, and the gated change is
 * not run. The audit row says where the decline came from: the request
 * source (as the refused declines record it) and whether the request's own
 * link or the pairing browser's derived id opened it. A decline proves only
 * that someone holding the link declined, not that the person did.
 */

import { asParams, reqString } from "../params.ts";
import { denied, type ActionDef } from "../types.ts";

/**
 * Internal: spend the request `Board.approvalDecline` found. Its refusal
 * (`approval_not_pending`) is counted through the failed sign-in guards, not
 * given a row of its own. The audit row names the request's public id, the
 * gated action and the scope; never the secret id, the nonce or the challenge.
 */
export const approvalDecline: ActionDef = {
  name: "approval_decline",
  kind: "change",
  // Declining is not the person's activity (no last_seen, no lease renewal).
  passive: true,
  run(tx, input) {
    const p = asParams(input);
    if (tx.actor.kind !== "human" || tx.actor.status !== "active") throw denied("approval_account_not_active");
    const id = reqString(p, "approval", 64);
    const source = reqString(p, "source", 200);
    const openedBy = reqString(p, "opened_by", 20);
    if (openedBy !== "link" && openedBy !== "pairing_browser") throw denied("approval_not_pending", "not_found");
    const spent = tx.sql.all<{ action: string; scope: string }>(
      `UPDATE approvals SET state = 'declined', decided_at = ?
       WHERE id = ? AND handle = ? AND state = 'pending' AND expires_at > ?
       RETURNING action, scope`,
      tx.now,
      id,
      tx.actor.handle,
      tx.now,
    )[0];
    if (!spent) throw denied("approval_not_pending", "not_found");
    return {
      value: { action: spent.action },
      audit: {
        targetType: "approval",
        targetId: id,
        detail: { action: spent.action, scope: JSON.parse(spent.scope) as unknown, source, opened_by: openedBy },
      },
    };
  },
};
