// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The write half of an approval's finish (issue #54, design §12): what runs,
 * synchronously and in one transaction, once `checkApproval` accepted the
 * passkey's signature. Called by `Board.approvalFinish` under the gated
 * action's own name, as the approving person, `via = web`.
 *
 * Each step is judged by the rows it changes, and any refusal rolls the whole
 * transaction back, so nothing is spent unless the gated change runs:
 *
 * 1. the request is spent (`UPDATE ... WHERE state = 'pending' AND expires_at > now`),
 *    so two finishes of one request make exactly one success;
 * 2. the passkey's sign count moves by sign-in's rule, and the passkey must
 *    still exist and still be allowed to approve;
 * 3. the gated action's change runs, re-checking its own conditions (the
 *    pairing still pending, the request still undecided, the passkey still
 *    present).
 */

import { asParams, reqString } from "../params.ts";
import { BbsError, denied, type ActionDef, type ActionOutcome, type Tx, type Via } from "../types.ts";
import { approvePurge } from "./archive.ts";
import { canonicalHandle } from "./common.ts";
import { discordSetStillApplies } from "./discord.ts";
import { githubSetupChecks } from "./github.ts";
import { changeCoordinator, reinstateChecks, requireHumanAdmin } from "./human-admin.ts";
import { oauthApprove } from "./oauth.ts";
import { recordTaskApproval } from "./task-approval.ts";
import { changeModerator } from "./topic-guide.ts";
import { moveSignCount, removePasskey } from "./passkey.ts";
import { retireSessionHandle } from "./session-handles.ts";
import { approvePairing } from "./web-session.ts";
import { zulipSetStillApplies } from "./zulip.ts";

interface SpentRow {
  id: string;
  requested_by: string | null;
  action: string;
  ref: string;
  scope: string;
  requested_via: string;
}

/**
 * What an approval of a redeemed action stands for: nothing yet. The approval
 * only authorizes the change; the admin's own CLI (or the web page) repeats
 * the call with the secret approval id, and that call makes the change and
 * answers its token or setup link (`redeemApproval`), so nothing secret is
 * stored here. Before authorizing, the refusals that would make the change
 * impossible are run again (the credential is not needed for them), so a
 * change that can no longer run spends nothing, here as in the other shapes.
 */
function authorizeOnly(tx: Tx, row: SpentRow, scope: Record<string, unknown>): ActionOutcome {
  const detail = { phase: "authorized" };
  switch (row.action) {
    case "admin_user_add": {
      // The audit row names the handle as the scope spelled it, like the creation row.
      const user = String(scope.user);
      const clash = canonicalHandle(tx.sql, user);
      if (clash !== undefined) throw new BbsError("exists", `a user named ${clash} already exists`);
      return { value: { authorized: true, redeem: true }, audit: { targetType: "user", targetId: user, detail } };
    }
    case "admin_reinstate":
      reinstateChecks(tx, row.ref);
      return { value: { authorized: true, redeem: true }, audit: { targetType: "user", targetId: String(scope.user), detail } };
    case "admin_github_relay":
      githubSetupChecks(tx, row.ref);
      return { value: { authorized: true, redeem: true }, audit: { targetType: "github_relay", detail } };
    case "admin_discord_mirror":
      discordSetStillApplies(tx, scope);
      return { value: { authorized: true, redeem: true }, audit: { targetType: "discord_mirror", detail } };
    case "admin_zulip_mirror":
      zulipSetStillApplies(tx, scope);
      return { value: { authorized: true, redeem: true }, audit: { targetType: "zulip_mirror", detail } };
    default:
      throw new BbsError("internal", `unknown redeemed action ${row.action}`);
  }
}

/** The gated change an approval of `row` stands for. */
function applyGated(tx: Tx, row: SpentRow): ActionOutcome {
  const scope = JSON.parse(row.scope) as Record<string, unknown>;
  // An admin action still needs a human admin when the passkey signs, not only when it was asked for.
  if (row.action.startsWith("admin_") || row.action === "task_approval") requireHumanAdmin(tx, "approve this");
  switch (row.action) {
    case "web_pairing_approve":
      return approvePairing(tx, Number(row.ref));
    case "oauth_decide":
      return oauthApprove(tx, row.ref, String(scope.agent), String(scope.client_name));
    case "passkey_remove":
      return removePasskey(tx, row.ref, row.requested_via as Via);
    case "admin_user_add":
    case "admin_reinstate":
    case "admin_github_relay":
    case "admin_discord_mirror":
    case "admin_zulip_mirror":
      return authorizeOnly(tx, row, scope);
    case "admin_coordinator_grant":
      return changeCoordinator(tx, row.ref, true);
    case "admin_coordinator_remove":
      return changeCoordinator(tx, row.ref, false);
    case "admin_topic_moderator":
      return changeModerator(tx, row.ref, String(scope.user));
    case "admin_session_handle_retire":
      return retireSessionHandle(tx, row.ref);
    case "admin_topic_purge":
      return approvePurge(tx, row.ref);
    case "task_approval":
      return recordTaskApproval(tx, row);
    default:
      throw new BbsError("internal", `unknown gated action ${row.action}`);
  }
}

/**
 * Internal: finish the approval `checkApproval` accepted. Refusals carry their
 * reason as the message (`approval_not_pending`, ...) or, for the gated change
 * itself, the change's own message; the board counts them through the failed
 * sign-in guards instead of writing a row each.
 */
export const approvalFinish: ActionDef = {
  name: "approval_finish",
  kind: "change",
  // Approving is not the person's activity (no last_seen, no lease renewal).
  passive: true,
  run(tx, input) {
    const p = asParams(input);
    if (tx.actor.kind !== "human" || tx.actor.status !== "active") throw denied("approval_account_not_active");
    const id = reqString(p, "approval", 64);
    const passkey = reqString(p, "passkey", 64);
    const spent = tx.sql.all<SpentRow>(
      `UPDATE approvals SET state = 'approved', decided_at = ?, passkey = ?
       WHERE id = ? AND handle = ? AND state = 'pending' AND expires_at > ?
       RETURNING id, requested_by, action, ref, scope, requested_via`,
      tx.now,
      passkey,
      id,
      tx.actor.handle,
      tx.now,
    )[0];
    if (!spent) throw denied("approval_not_pending", "not_found");
    const count = Number(p.sign_count ?? 0);
    // A Shoephone approval (item 18) is signed by a pinned device key, not a stored passkey: no sign count to move.
    if (p.shoephone !== true && !moveSignCount(tx, passkey, count, p.backup_state === true, tx.approval)) {
      const there = tx.sql.one("SELECT 1 AS x FROM passkeys WHERE id = ? AND handle = ?", passkey, tx.actor.handle);
      throw denied(there ? "approval_sign_count_not_increasing" : "approval_unknown_credential");
    }
    let outcome: ActionOutcome;
    try {
      outcome = applyGated(tx, spent);
    } catch (err) {
      // Any refusal of the change is counted by the sign-in guards, not given a row of its own.
      if (err instanceof BbsError && err.code !== "internal") throw denied(err.message, err.code);
      throw err;
    }
    return {
      value: { action: spent.action, result: outcome.value },
      audit: {
        ...outcome.audit,
        detail: { ...outcome.audit.detail, approval: id, passkey },
      },
      ...(outcome.notifications ? { notifications: outcome.notifications } : {}),
    };
  },
};
