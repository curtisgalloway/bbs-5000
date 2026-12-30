// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Passkeys as approvers (issue #54, design §12 "Approving with a passkey").
 *
 * An agent with a shell on the person's machine can use the saved human CLI
 * credential, and the board cannot tell it from the person. So, on a board
 * deployed with approval required, three human-only actions do not run until a
 * passkey signs their exact scope: approving a web pairing code, approving a
 * connector, and removing a passkey that can approve. The passkey lives on a
 * device the agent cannot operate.
 *
 * Flow. A gated action validates its inputs as it always did, then, instead of
 * changing anything, `requestApproval` stores an approval request and answers
 * `{ status: "approval_required", approval, match_code, expires_at }`. The
 * browser (`/approve#<approval>`, or the pairing page itself) asks for the
 * challenge (`approvalStartOptions`, a read), the person's authenticator signs
 * it, and the finish (`checkApproval`, the one `await`, reads only; then the
 * synchronous write in `approval-finish.ts`) spends the request and runs the
 * action's change in one transaction.
 *
 * What is signed. The scope is a small JSON object the board builds and stores,
 * never the client: `{ action, handle, ...target }`, in a fixed key order. The
 * WebAuthn challenge is SHA-256(scope || "\n" || nonce), recomputed from the
 * stored row, so nothing the client sends decides what was approved, and an
 * assertion made for one request cannot finish another. The nonce is stored in
 * clear: it is not a secret (the security is the signature), and the challenge
 * has to be issued again after a page reload.
 *
 * Who may approve: a passkey of the same active human with user verification
 * whose backup-eligible flag is 0 (device-bound), or any of the person's
 * passkeys when the deploy-time `allowSynced` stopgap is on. When approval is
 * required and the person has none, a gated action is refused; it never falls
 * back to running unapproved.
 */

import type { Sql } from "../sql.ts";
import { asParams, reqString } from "../params.ts";
import type { Sha256 } from "../audit.ts";
import {
  denied,
  type ActionDef,
  type ActionOutcome,
  type ApprovalSettings,
  type BoardConfig,
  type ShoephoneApprover,
  type ShoephoneSettings,
  type Tx,
} from "../types.ts";
import { base64url } from "./common.ts";
import {
  assertionSignatureHolds,
  bytesField,
  objectField,
  parseAuthData,
  parseClientData,
  PasskeyError,
  type PasskeyAlg,
  type PasskeyPublicKey,
} from "./passkey-verify.ts";
import { armPrune, randomCode, requirePerson } from "./web-common.ts";

/** The actions an approval can gate. */
export type GatedAction =
  | "web_pairing_approve"
  | "oauth_decide"
  | "passkey_remove"
  | "admin_user_add"
  | "admin_reinstate"
  | "admin_coordinator_grant"
  | "admin_coordinator_remove"
  | "admin_session_handle_retire"
  | "admin_topic_purge"
  | "admin_github_relay"
  | "admin_discord_mirror"
  | "admin_zulip_mirror"
  | "admin_topic_moderator"
  | "task_approval";

/** Length of the match code shown beside a request and on the approving page. */
export const MATCH_CODE_LENGTH = 6;
/** Longest secret approval id the board reads. */
const MAX_SECRET_LENGTH = 128;

export const NO_APPROVER =
  "this board requires a passkey's approval for this, and you have no passkey that can approve. " +
  "Either register a device-bound passkey in the web view while approval is off, " +
  "or redeploy the board without --require-approval.";

/**
 * The one rule for who may approve, as a SQL condition on a `passkeys` row
 * (one `?`: the allow-synced setting as 0 or 1). A passkey registered while the
 * board required approval is barred for good, in every mode: a software
 * authenticator could claim to be device-bound, so only a key registered while
 * approval was off is trusted. Otherwise it must be device-bound (BE flag 0),
 * unless the synced stopgap is on. `mayApprove`, `approverPasskeys` and the
 * finish write all use this, so they cannot drift.
 */
export const APPROVER_CONDITION = "approver_barred = 0 AND (backup_eligible = 0 OR ? = 1)";

/** The same rule on a row already read (`mayApprove` mirrors `APPROVER_CONDITION`). */
export function mayApprove(
  p: { backup_eligible: number | boolean; approver_barred: number | boolean },
  settings: ApprovalSettings,
): boolean {
  return !p.approver_barred && (!p.backup_eligible || settings.allowSynced);
}

/** The person's passkeys that may approve, oldest first. */
export function approverPasskeys(
  sql: Sql,
  handle: string,
  settings: ApprovalSettings,
): { id: string; credential_id: string; transports: string | null }[] {
  return sql.all<{ id: string; credential_id: string; transports: string | null }>(
    `SELECT id, credential_id, transports FROM passkeys
     WHERE handle = ? AND (${APPROVER_CONDITION}) ORDER BY created_at, rowid`,
    handle,
    settings.allowSynced ? 1 : 0,
  );
}

/**
 * The WebAuthn challenge of an approval: SHA-256 of the stored scope text, a
 * newline and the stored nonce, as 32 bytes in base64url. Computed from the
 * row every time; the client's copy is only compared against it.
 */
export function approvalChallenge(sha256: Sha256, scope: string, nonce: string): string {
  const hex = sha256(`${scope}\n${nonce}`);
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return base64url(bytes);
}

/**
 * The secret approval id a pairing's browser may open its approval with:
 * derived from the poll secret it already holds, so the browser can get it
 * again after a reload. The board stores only SHA-256 of it, written when the
 * pairing starts (`web_pairings.approval_hash`), so nothing stored lets a
 * database reader derive it: that takes the poll secret, of which only a hash
 * is kept. A different input from the poll secret itself, so the two secrets
 * are never the same value in two roles.
 */
export function pollApprovalId(sha256: Sha256, pollSecret: string): string {
  return sha256(`approval-poll\n${pollSecret}`);
}

export interface ApprovalRow {
  id: string;
  handle: string;
  action: GatedAction;
  ref: string;
  scope: string;
  nonce: string;
  match_code: string;
  state: "pending" | "approved" | "expired" | "declined";
  requested_via: string;
  pairing: number | null;
  created_at: number;
  expires_at: number;
  /** The agent that asked for this on the person's behalf (`bbs_request_admin_action`), or null. */
  requested_by: string | null;
}

const APPROVAL_COLUMNS =
  "a.id, a.handle, a.action, a.ref, a.scope, a.nonce, a.match_code, a.state, a.requested_via, a.pairing, a.created_at, a.expires_at, a.requested_by";

/**
 * The approval a secret id opens: the one whose stored hash it matches, or, for
 * a pairing, the one the pairing's poll-derived id matches (`pollApprovalId`).
 */
export function findApproval(sql: Sql, sha256: Sha256, secret: string): ApprovalRow | undefined {
  if (secret === "" || secret.length > MAX_SECRET_LENGTH) return undefined;
  const hash = sha256(secret);
  const row = sql.one<ApprovalRow>(
    `SELECT ${APPROVAL_COLUMNS} FROM approvals a
     WHERE a.id_hash = ?
        OR (a.pairing IS NOT NULL
            AND EXISTS (SELECT 1 FROM web_pairings w WHERE w.id = a.pairing AND w.approval_hash = ?))
     ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`,
    hash,
    hash,
  );
  return row ? { ...row, created_at: Number(row.created_at), expires_at: Number(row.expires_at) } : undefined;
}

/** A request is open while it is pending and unexpired. */
export function isOpen(row: ApprovalRow, now: number): boolean {
  return row.state === "pending" && row.expires_at > now;
}

export interface ApprovalSpec {
  action: GatedAction;
  /** What the action acts on: a pairing's row id, a request's id hash, a passkey's id. */
  ref: string;
  /** `{ action, handle, ...target }`, built by the action with its keys in a fixed order. */
  scope: Record<string, unknown>;
  /** The pairing's row id, for a pairing approval, so the browser's poll can find the request. */
  pairing?: number;
  /** The request cannot outlive what it approves. */
  notAfter?: number;
}

/**
 * Make the approval request for a gated action, instead of running it, and
 * answer `approval_required`. Refused when the person has no passkey that can
 * approve (the board fails closed). A new request for the same action and
 * target replaces that person's older pending one; the per-person cap is a
 * condition of the INSERT, judged by the rows it changes. The audit row is
 * `approval_request`, with the request's public id, the gated action and the
 * scope; never the secret id, the nonce or the challenge.
 */
export function requestApproval(tx: Tx, spec: ApprovalSpec): ActionOutcome {
  // A pinned Shoephone approver is an approver too (item 18).
  if (approverPasskeys(tx.sql, tx.actor.handle, tx.approval).length === 0 && !tx.approval.shoephone) throw denied(NO_APPROVER);
  const secret = base64url(tx.randomBytes(32));
  const nonce = base64url(tx.randomBytes(32));
  const id = `ap_${base64url(tx.randomBytes(9))}`;
  const matchCode = randomCode(tx.randomBytes, MATCH_CODE_LENGTH);
  const expiresAt = Math.min(tx.now + tx.config.approvalTtlMs, spec.notAfter ?? Number.MAX_SAFE_INTEGER);
  const target = `${spec.action}:${spec.ref}`;
  const asking = tx.asking;
  let inserted: { id: string }[];
  if (!asking) {
    // A repeat of the same request replaces the older one, so re-running a command never piles up.
    // An agent's request (item 19) is never replaced by the person's, nor counted against the person's cap.
    tx.sql.exec("DELETE FROM approvals WHERE handle = ? AND target = ? AND state = 'pending' AND requested_by IS NULL", tx.actor.handle, target);
    inserted = tx.sql.all<{ id: string }>(
      `INSERT INTO approvals
         (id, id_hash, handle, action, ref, target, scope, nonce, match_code, requested_via, pairing, created_at, expires_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM approvals WHERE handle = ? AND state = 'pending' AND expires_at > ? AND requested_by IS NULL) < ?
       RETURNING id`,
      id,
      tx.sha256(secret),
      tx.actor.handle,
      spec.action,
      spec.ref,
      target,
      JSON.stringify(spec.scope),
      nonce,
      matchCode,
      tx.ctx.via,
      spec.pairing ?? null,
      tx.now,
      expiresAt,
      tx.actor.handle,
      tx.now,
      tx.config.approvalsMaxPending,
    );
    if (inserted.length === 0) {
      throw denied("too many approval requests are waiting; finish or let one expire first", "rate_limited");
    }
  } else {
    // An agent's request replaces nothing: one waiting for the same change already is a refusal.
    if (tx.sql.one("SELECT 1 AS x FROM approvals WHERE handle = ? AND target = ? AND state = 'pending' AND expires_at > ?", tx.actor.handle, target, tx.now)) {
      throw denied("a request for that same change is already waiting", "conflict");
    }
    // The agents' limits are conditions of the INSERT: per token, waiting board-wide, and per hour.
    inserted = tx.sql.all<{ id: string }>(
      `INSERT INTO approvals
         (id, id_hash, handle, action, ref, target, scope, nonce, match_code, requested_via, pairing, created_at, expires_at,
          requested_by, request_reason)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM approvals WHERE state = 'pending' AND expires_at > ?
                AND requested_by IN (SELECT handle FROM users WHERE handle = ? OR parent = ?)) < ?
         AND (SELECT COUNT(*) FROM approvals WHERE state = 'pending' AND expires_at > ? AND requested_by IS NOT NULL) < ?
         AND (SELECT COUNT(*) FROM approvals WHERE requested_by IS NOT NULL AND created_at > ?) < ?
       RETURNING id`,
      id,
      tx.sha256(secret),
      tx.actor.handle,
      spec.action,
      spec.ref,
      target,
      JSON.stringify(spec.scope),
      nonce,
      matchCode,
      tx.ctx.via,
      spec.pairing ?? null,
      tx.now,
      expiresAt,
      asking.by,
      asking.reason,
      tx.now,
      asking.token,
      asking.token,
      asking.perToken,
      tx.now,
      asking.boardOpen,
      tx.now - 60 * 60_000,
      asking.perHour,
    );
    if (inserted.length === 0) {
      throw denied(
        "requests to the person's phone are limited (one of yours waiting at a time, a few waiting on the board, six an hour); check yours with bbs_request_admin_action_status or try later",
        "rate_limited",
      );
    }
  }
  armPrune(tx);
  return {
    // `approval` is the secret id for the person's own screen only, never in the audit row.
    value: {
      status: "approval_required",
      approval: secret,
      match_code: matchCode,
      expires_at: expiresAt,
      ...shoephoneOffer(tx.approval, JSON.stringify(spec.scope), nonce),
    },
    audit: { targetType: "approval", targetId: id, detail: { action: spec.action, scope: spec.scope, expires_at: expiresAt } },
    auditAction: "approval_request",
  };
}

/** Longest secret approval id a redeeming call may carry (`approval` argument). */
export const APPROVAL_ARG_LENGTH = MAX_SECRET_LENGTH;

export interface Redeemed {
  /** The request's public id and the passkey that signed it, for the change's audit detail. */
  approval: string;
  passkey: string | null;
}

/**
 * Redeem an approved request: the second call of an admin action whose answer
 * or input is a secret (`admin_user_add` and `admin_reinstate` answer a token;
 * the GitHub relay's setup, the Discord and Zulip mirrors' set forms carry a
 * webhook URL, API keys or a setup link), repeated by the admin's own CLI with
 * the secret approval id after the passkey signed. The approval stands for the
 * change, and the change is made, and its answer given, by this call alone, so
 * no token or credential is ever stored with the approval; the scope holds only
 * the non-secret parts. The request must be this person's, of
 * this exact action, target and board-built scope (rebuilt from the repeated
 * arguments and compared as text), approved, unexpired and not yet redeemed.
 * Spending it is a condition of the write, judged by the rows changed, so two
 * calls make one change; the caller's change runs after it in the same
 * transaction, so a change that can no longer run (a handle taken in between)
 * throws and spends nothing. Every failure is the same message: whether the id
 * is unknown, early, late, used, or for something else is not told.
 */
export function redeemApproval(
  tx: Tx,
  secret: string,
  spec: { action: GatedAction; ref: string; scope: Record<string, unknown> },
): Redeemed {
  const refused = denied(
    "no approved, unexpired, unused approval for exactly this change: ask again without the approval argument and approve the new request",
  );
  if (secret === "" || secret.length > MAX_SECRET_LENGTH) throw refused;
  const row = tx.sql.all<{ id: string; passkey: string | null }>(
    `UPDATE approvals SET redeemed_at = ?
     WHERE id_hash = ? AND handle = ? AND action = ? AND target = ? AND scope = ?
       AND state = 'approved' AND redeemed_at IS NULL AND expires_at > ?
     RETURNING id, passkey`,
    tx.now,
    tx.sha256(secret),
    tx.actor.handle,
    spec.action,
    `${spec.action}:${spec.ref}`,
    JSON.stringify(spec.scope),
    tx.now,
  )[0];
  if (!row) throw refused;
  return { approval: row.id, passkey: row.passkey };
}

/**
 * `bbs_approval_status`: whether the caller's approval request is pending,
 * approved, declined or expired, from the secret id it was given. Never the result of
 * the approved action (the CLI polls this; only the browser that signed gets
 * the result). A person, from the CLI or the web view; never on `/mcp`.
 */
export const approvalStatus: ActionDef = {
  name: "approval_status",
  kind: "read",
  run(tx, input) {
    requirePerson(tx, "check an approval", ["cli", "web"]);
    const secret = reqString(asParams(input), "approval", MAX_SECRET_LENGTH);
    const row = findApproval(tx.sql, tx.sha256, secret);
    if (!row || row.handle !== tx.actor.handle) throw denied("no such approval request (unknown, replaced or already removed)", "not_found");
    const status = row.state === "pending" && row.expires_at <= tx.now ? "expired" : row.state;
    return {
      value: { status, action: row.action, match_code: row.match_code, expires_at: row.expires_at },
      audit: { targetType: "approval", targetId: row.id },
    };
  },
};

/**
 * `bbs_approvals`: the caller's own approval requests that are still open
 * (pending and unexpired), oldest first. A read-only list for the person to see
 * what waits for their passkey; approving still takes the secret id's link.
 * Each entry carries the public id (the one the `approval_request` audit row
 * has), the gated action, the board-built scope, the match code (random, kept
 * apart from every secret, and shown to the person on the approving page) and
 * the times. A task approval (item 20) is not listed: only the phone can answer it. Never the secret id or its hash, the nonce or the challenge. A
 * person, from the CLI or the web view; never on `/mcp`.
 */
export const approvals: ActionDef = {
  name: "approvals",
  kind: "read",
  run(tx) {
    requirePerson(tx, "list approval requests", ["cli", "web"]);
    const rows = tx.sql.all<Pick<ApprovalRow, "id" | "action" | "scope" | "match_code" | "created_at" | "expires_at">>(
      `SELECT id, action, scope, match_code, created_at, expires_at FROM approvals
       WHERE handle = ? AND state = 'pending' AND expires_at > ? AND action <> 'task_approval' ORDER BY created_at, rowid`,
      tx.actor.handle,
      tx.now,
    );
    return {
      value: {
        count: rows.length,
        approvals: rows.map((r) => ({
          id: r.id,
          action: r.action,
          scope: JSON.parse(r.scope) as unknown,
          match_code: r.match_code,
          requested_at: Number(r.created_at),
          expires_at: Number(r.expires_at),
        })),
      },
      audit: { targetType: "user", targetId: tx.actor.handle },
    };
  },
};

// ---------------------------------------------------------------------------
// The browser's two calls (no credential: the approval id and the passkey are the proof).

/** What the read-only checks need from the board. */
export interface ApprovalEnv {
  sql: Sql;
  sha256: Sha256;
  now: number;
  config: BoardConfig;
  approval: ApprovalSettings;
}

export type ApprovalStart =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: string };

/**
 * `POST /api/web/approval/start`: the request's scope and the WebAuthn request
 * options for the person's approving passkeys. A read, not audited unless
 * refused (then through the failed sign-in guards, by the caller).
 */
export function approvalStartOptions(env: ApprovalEnv, secret: string, rpId: string): ApprovalStart {
  const row = findApproval(env.sql, env.sha256, secret);
  if (!row || !isOpen(row, env.now)) return { ok: false, reason: "not_pending" };
  const keys = approverPasskeys(env.sql, row.handle, env.approval);
  if (keys.length === 0) return { ok: false, reason: "no_approver" };
  return {
    ok: true,
    value: {
      action: row.action,
      scope: JSON.parse(row.scope) as unknown,
      match_code: row.match_code,
      expires_at: row.expires_at,
      publicKey: {
        challenge: approvalChallenge(env.sha256, row.scope, row.nonce),
        rpId,
        allowCredentials: keys.map((k) => ({
          type: "public-key",
          id: k.credential_id,
          ...(k.transports !== null ? { transports: JSON.parse(k.transports) as string[] } : {}),
        })),
        userVerification: "required",
        timeout: row.expires_at - env.now,
      },
    },
  };
}

export type ApprovalChecked =
  | { ok: true; handle: string; action: GatedAction; write: Record<string, unknown> }
  | { ok: false; reason: string; extra?: Record<string, unknown> };

/**
 * The checks of an approval's finish that need Web Crypto, all reads (the one
 * `await`, like `checkSignin`): the request open; `clientDataJSON` of type
 * `webauthn.get` carrying the challenge recomputed from the stored scope and
 * nonce, and the exact origin; the credential known and belonging to the
 * request's person, an active human; the passkey allowed to approve (device
 * bound unless `allowSynced`, by the stored flag and by the flag this
 * assertion carries); `rpIdHash`; user present and verified; and the signature
 * over `authenticatorData || SHA-256(clientDataJSON)` for the stored key. The
 * sign count and everything else that must hold at the moment of writing is
 * judged in the write.
 */
export async function checkApproval(
  env: ApprovalEnv,
  info: { approval: string; rpId: string; origin: string; credential: unknown },
): Promise<ApprovalChecked> {
  let passkeyId: string | undefined;
  try {
    const max = env.config.passkeyMaxFieldBytes;
    const cred = objectField(info.credential);
    const response = objectField(cred.response);
    const credentialId = bytesField(cred.id, 1_023);
    const clientData = bytesField(response.clientDataJSON, max);
    const authenticatorData = bytesField(response.authenticatorData, max);
    const signature = bytesField(response.signature, max);
    const row = findApproval(env.sql, env.sha256, info.approval);
    if (!row || !isOpen(row, env.now)) throw new PasskeyError("not_pending");
    const { challenge } = parseClientData(clientData, { type: "webauthn.get", origin: info.origin });
    if (challenge !== approvalChallenge(env.sha256, row.scope, row.nonce)) throw new PasskeyError("wrong_challenge");
    const stored = env.sql.one<{
      id: string;
      handle: string;
      public_key: string;
      alg: PasskeyAlg;
      backup_eligible: number;
      approver_barred: number;
      kind: string;
      status: string;
    }>(
      `SELECT p.id, p.handle, p.public_key, p.alg, p.backup_eligible, p.approver_barred, u.kind, u.status FROM passkeys p
       JOIN users u ON u.handle = p.handle WHERE p.credential_id = ?`,
      base64url(credentialId),
    );
    if (!stored) throw new PasskeyError("unknown_credential");
    passkeyId = stored.id;
    if (stored.handle !== row.handle) throw new PasskeyError("wrong_person");
    if (stored.kind !== "human" || stored.status !== "active") throw new PasskeyError("account_not_active");
    if (stored.approver_barred) throw new PasskeyError("passkey_barred");
    if (!mayApprove(stored, env.approval)) throw new PasskeyError("passkey_synced");
    const auth = parseAuthData(authenticatorData, false);
    if (auth.rpIdHashHex !== env.sha256(info.rpId)) throw new PasskeyError("wrong_rp_id");
    if (!auth.userPresent) throw new PasskeyError("user_not_present");
    if (!auth.userVerified) throw new PasskeyError("user_not_verified");
    // A credential stored as device-bound that now says it may sync is not trusted to approve.
    if (auth.backupEligible && !env.approval.allowSynced) throw new PasskeyError("passkey_synced");
    const key: PasskeyPublicKey = { alg: stored.alg, jwk: JSON.parse(stored.public_key) as PasskeyPublicKey["jwk"] };
    if (!(await assertionSignatureHolds(key, authenticatorData, clientData, signature))) throw new PasskeyError("bad_signature");
    return {
      ok: true,
      handle: row.handle,
      action: row.action,
      write: { approval: row.id, passkey: stored.id, sign_count: auth.signCount, backup_state: auth.backupState },
    };
  } catch (err) {
    if (err instanceof PasskeyError) {
      return { ok: false, reason: err.reason, ...(passkeyId !== undefined ? { extra: { passkey: passkeyId } } : {}) };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Approval by the Shoephone app (design §12 item 18).
//
// The CLI hands the board's statement to `shoephone attest bbs-5000`; the
// person approves on their phone; the CLI posts the phone's assertion here
// with the secret approval id. The board rebuilds the statement from its own
// stored scope and nonce, and verifies the assertion against an approver key
// pinned at deploy time. The Shoephone daemon only relays: it never holds the
// phone's key, so it cannot forge an approval.

/** The service name the Shoephone daemon's `[attest]` table lists for this board. */
export const SHOEPHONE_SERVICE = "bbs-5000";
/** Shoephone's limits on a statement (its `crate::attest`). */
const SHOEPHONE_MAX_FIELDS = 24;
const SHOEPHONE_MAX_VALUE_BYTES = 512;
const SHOEPHONE_RESERVED = new Set(["service", "service_nonce", "nonce"]);
/**
 * Characters a line the person reads must not hold as they are: what Shoephone refuses (controls, line
 * separators, bidi marks) and what a phone draws nothing for (zero-width and tag characters, other
 * default-ignorable ones, lone surrogates, unassigned ones).
 */
const UNSAFE_CHAR = /[\p{C}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
/** The same set, for a text that is refused or cleaned rather than shown escaped. */
export const HIDDEN_CHAR = UNSAFE_CHAR;

/** The deploy-time Shoephone settings, or undefined when any part is unusable (then only passkeys approve). */
export function validShoephone(s: { origin?: unknown; approvers?: unknown; relay?: unknown } | undefined): ShoephoneSettings | undefined {
  if (!s || typeof s.origin !== "string" || !Array.isArray(s.approvers)) return undefined;
  let url: URL;
  try {
    url = new URL(s.origin);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.origin !== s.origin) return undefined;
  const approvers = (s.approvers as ShoephoneApprover[]).filter(
    (a) =>
      a !== null &&
      typeof a === "object" &&
      typeof a.name === "string" &&
      /^[A-Za-z0-9_-]{1,1024}$/.test(String(a.credential_id)) &&
      a.alg === -7 &&
      a.jwk?.kty === "EC" &&
      a.jwk.crv === "P-256" &&
      typeof a.jwk.x === "string" &&
      typeof a.jwk.y === "string",
  ).map((a) => ({
    name: a.name.slice(0, 40),
    credential_id: a.credential_id,
    alg: -7,
    jwk: { kty: "EC", crv: "P-256", x: a.jwk.x as string, y: a.jwk.y as string },
  }));
  if (approvers.length === 0) return undefined;
  return { origin: s.origin, rpId: url.hostname, approvers, ...(s.relay === true ? { relay: true } : {}) };
}

/**
 * The statement's fields for a stored scope: one line per top-level key, in
 * the scope's own order. A string is its own value (an empty one is `""`);
 * anything else is its JSON. A character Shoephone would refuse is written as
 * `\u{XXXX}`, so the phone shows it instead of hiding or obeying it. Undefined
 * when the scope cannot be a statement (a key outside Shoephone's rules, too
 * many keys, a value too long); the request is then approved by passkey only.
 */
export function shoephoneFields(scopeText: string): { key: string; value: string }[] | undefined {
  const scope = JSON.parse(scopeText) as Record<string, unknown>;
  const fields: { key: string; value: string }[] = [];
  for (const [key, raw] of Object.entries(scope)) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(key) || SHOEPHONE_RESERVED.has(key)) return undefined;
    let value = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
    if (value === "") value = '""';
    value = value.replace(UNSAFE_CHAR, (c) => `\\u{${(c.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")}}`);
    if (new TextEncoder().encode(value).length > SHOEPHONE_MAX_VALUE_BYTES) return undefined;
    fields.push({ key, value });
  }
  if (fields.length === 0 || fields.length > SHOEPHONE_MAX_FIELDS) return undefined;
  return fields;
}

/** The exact text the phone signs: Shoephone's `shoephone-attest-v1` statement. */
export function shoephoneStatement(fields: { key: string; value: string }[], serviceNonce: string, daemonNonce: string): string {
  return (
    `shoephone-attest-v1\nservice=${SHOEPHONE_SERVICE}\n` +
    fields.map((f) => `${f.key}=${f.value}\n`).join("") +
    `service_nonce=${serviceNonce}\nnonce=${daemonNonce}\n`
  );
}

/**
 * The statement lines of a request: its scope's, then, for a request an agent
 * made on the person's behalf, `requested_by=<agent>`, so the phone shows who
 * asked and the signature covers it.
 */
export function statementFields(row: { scope: string; requested_by: string | null }): { key: string; value: string }[] | undefined {
  const fields = shoephoneFields(row.scope);
  if (!fields || row.requested_by === null) return fields;
  if (fields.length >= SHOEPHONE_MAX_FIELDS || fields.some((f) => f.key === "requested_by")) return undefined;
  return [...fields, { key: "requested_by", value: row.requested_by }];
}

/** The `shoephone` block of an `approval_required` answer, when the board has Shoephone approvers. */
function shoephoneOffer(settings: ApprovalSettings, scopeText: string, nonce: string): { shoephone?: Record<string, unknown> } {
  if (!settings.shoephone) return {};
  const fields = shoephoneFields(scopeText);
  if (!fields) return {};
  return { shoephone: { service: SHOEPHONE_SERVICE, fields, service_nonce: nonce } };
}

function hexToBase64url(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return base64url(bytes);
}

/**
 * The checks of a Shoephone approval, all reads (the one `await`): the request
 * open; the board able to build its statement; `clientDataJSON` of type
 * `webauthn.get` with Shoephone's exact origin and the challenge
 * SHA-256(statement) rebuilt from the stored scope, the stored nonce and the
 * daemon's nonce; the credential one of the pinned approvers; the request's
 * person an active human; `rpIdHash` Shoephone's; user present and verified;
 * not backup-eligible; and the ES256 signature. The daemon's nonce is only
 * text in the statement: freshness comes from the board's own nonce, which
 * one approval spends.
 */
export async function checkShoephoneApproval(
  env: ApprovalEnv,
  info: { approval: string; nonce: unknown; assertion: unknown },
): Promise<ApprovalChecked> {
  return checkShoephoneRow(env, () => findApproval(env.sql, env.sha256, info.approval), info);
}

/**
 * The same checks for a request the board sent to Shoephone itself (an agent's
 * `bbs_request_admin_action`), found by its public id: only such a request, never a
 * person's own, which is finished with its secret id.
 */
export async function checkShoephoneRelayed(
  env: ApprovalEnv,
  info: { id: string; nonce: unknown; assertion: unknown },
): Promise<ApprovalChecked> {
  return checkShoephoneRow(env, () => {
    const row = env.sql.one<ApprovalRow>(`SELECT ${APPROVAL_COLUMNS} FROM approvals a WHERE a.id = ? AND a.requested_by IS NOT NULL`, info.id);
    return row ? { ...row, created_at: Number(row.created_at), expires_at: Number(row.expires_at) } : undefined;
  }, info);
}

async function checkShoephoneRow(
  env: ApprovalEnv,
  find: () => ApprovalRow | undefined,
  info: { nonce: unknown; assertion: unknown },
): Promise<ApprovalChecked> {
  try {
    const settings = env.approval.shoephone;
    if (!settings) throw new PasskeyError("shoephone_off");
    const max = env.config.passkeyMaxFieldBytes;
    const cred = objectField(info.assertion);
    const response = objectField(cred.response);
    const credentialId = base64url(bytesField(cred.id, 1_023));
    const clientData = bytesField(response.clientDataJSON, max);
    const authenticatorData = bytesField(response.authenticatorData, max);
    const signature = bytesField(response.signature, max);
    if (typeof info.nonce !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(info.nonce)) throw new PasskeyError("malformed_request");
    const row = find();
    if (!row || !isOpen(row, env.now)) throw new PasskeyError("not_pending");
    const fields = statementFields(row);
    if (!fields) throw new PasskeyError("shoephone_unavailable");
    const { challenge } = parseClientData(clientData, { type: "webauthn.get", origin: settings.origin });
    const expected = hexToBase64url(env.sha256(shoephoneStatement(fields, row.nonce, info.nonce)));
    if (challenge !== expected) throw new PasskeyError("wrong_challenge");
    const approver = settings.approvers.find((a) => a.credential_id === credentialId);
    if (!approver) throw new PasskeyError("unknown_credential");
    const person = env.sql.one<{ kind: string; status: string }>("SELECT kind, status FROM users WHERE handle = ?", row.handle);
    if (!person || person.kind !== "human" || person.status !== "active") throw new PasskeyError("account_not_active");
    const auth = parseAuthData(authenticatorData, false);
    if (auth.rpIdHashHex !== env.sha256(settings.rpId)) throw new PasskeyError("wrong_rp_id");
    if (!auth.userPresent) throw new PasskeyError("user_not_present");
    if (!auth.userVerified) throw new PasskeyError("user_not_verified");
    if (auth.backupEligible) throw new PasskeyError("passkey_synced");
    const key: PasskeyPublicKey = { alg: "ES256", jwk: approver.jwk };
    if (!(await assertionSignatureHolds(key, authenticatorData, clientData, signature))) throw new PasskeyError("bad_signature");
    return {
      ok: true,
      handle: row.handle,
      action: row.action,
      write: { approval: row.id, passkey: `shoephone:${approver.name}`.slice(0, 64), shoephone: true },
    };
  } catch (err) {
    if (err instanceof PasskeyError) return { ok: false, reason: err.reason };
    throw err;
  }
}
