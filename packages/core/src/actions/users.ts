// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/** Users, sessions and roles: join, role_set, who, admin_user_add. */

import {
  asParams,
  foldHandle,
  optBool,
  optEnum,
  optLabel,
  optString,
  optTopic,
  reqHandle,
  reqLabel,
  reqString,
  UNSAFE_LABEL_RE,
} from "../params.ts";
import {
  BbsError,
  denied,
  type ActionDef,
  type Actor,
  type CallContext,
  type NotificationWork,
  type Tx,
  type UserKind,
} from "../types.ts";
import { formatSpan } from "./admin-status.ts";
import { staleHeldTasks } from "./admin.ts";
import { APPROVAL_ARG_LENGTH, redeemApproval, requestApproval, type Redeemed } from "./approval.ts";
import { revokePasskeys, revokeWebSessions } from "./web-session.ts";
import { ADMIN_LOG, userStatusSql } from "../schema.ts";
import { renewLeases } from "./tasks.ts";
import { armSessionHandleRetire, resolveSessionHandle, type ResolvedSessionHandle } from "./session-handles.ts";
import {
  base64url,
  canonicalHandle,
  checkSubscriptionRoom,
  getTopic,
  insertMessage,
  insertUserOnce,
  LOBBY,
  requireActiveTopic,
  topicMaxSeq,
} from "./common.ts";

interface UserRow {
  handle: string;
  kind: UserKind;
  harness: string | null;
  role: string;
  role_set_by: string | null;
  is_coordinator: number;
  is_admin: number;
  status: string;
  last_seen: number | null;
  parent: string | null;
  [key: string]: unknown;
}

/** The columns of a user read for `join` and `who`, as a SELECT list; `prefix` is a table alias such as `u.`. */
function userColumns(prefix = ""): string {
  const plain = ["handle", "kind", "harness", "role", "role_set_by", "is_coordinator", "is_admin", "worker_topic", "last_seen", "parent"];
  return [...plain.map((c) => `${prefix}${c}`), `${userStatusSql(prefix === "" ? undefined : prefix)} AS status`].join(", ");
}

/**
 * The client name of an OAuth grant as a harness label, or undefined when the
 * grant is gone or its name would not pass the label checks (the name comes
 * from the client's own metadata document).
 */
function grantClientLabel(tx: Tx, grant: string): string | undefined {
  const row = tx.sql.one<{ client_name: string }>(
    "SELECT client_name FROM oauth_grants WHERE id = ?",
    grant,
  );
  const name = row?.client_name;
  if (name === undefined || name === "" || name.length > 64 || UNSAFE_LABEL_RE.test(name)) {
    return undefined;
  }
  return name;
}

/** Start the connector idle timer when there is none (an INSERT judged by its own condition). */
function armConnectorIdle(tx: Tx, due: number): void {
  tx.sql.exec(
    `INSERT INTO timers (due_at, kind, ref)
     SELECT ?, 'connector_idle', 'board'
     WHERE NOT EXISTS (SELECT 1 FROM timers WHERE kind = 'connector_idle')`,
    due,
  );
}

/**
 * The idle timer for connector sessions: a session made through an OAuth grant
 * (bound to an MCP session id or not) with no audited call for
 * `connectorSessionIdleMs` is ended, measured from its newest audit row, or from
 * `attached_at` when it has none; one with an open events stream is kept. Reads the audit table, so it adds no unaudited
 * write. Re-arms for the earliest remaining expiry, and stays off while no
 * connector session is live (the next grant join arms it).
 */
export const connectorIdle: ActionDef = {
  name: "connector_idle",
  kind: "change",
  run(tx) {
    tx.sql.exec("DELETE FROM timers WHERE kind = 'connector_idle'");
    const live = tx.sql.all<{ id: string; last: number; ws_open: number }>(
      `SELECT s.id AS id, s.ws_open AS ws_open,
              COALESCE((SELECT MAX(ts) FROM audit WHERE session = s.id), s.attached_at) AS last
       FROM sessions s
       WHERE s.state <> 'gone' AND (s.via_grant = 1 OR s.mcp_session_hash IS NOT NULL)`,
    );
    const ended: string[] = [];
    let next: number | null = null;
    for (const row of live) {
      const cloudOwner = tx.sql.one<{ until_at: number }>(
        "SELECT MIN(c.expires_at,g.expires_at) AS until_at FROM cloud_subscriptions c JOIN oauth_grants g ON g.id=c.grant_id WHERE c.owner_session_id=? AND c.expires_at>? AND g.expires_at>?",
        row.id,tx.now,tx.now,
      );
      // A session that holds an events stream waits to be woken: it is quiet, not abandoned.
      const last = Number(row.ws_open) === 1 ? tx.now : Number(row.last);
      const expires = Math.max(last + tx.config.connectorSessionIdleMs, cloudOwner?.until_at ?? 0);
      if (expires <= tx.now) {
        tx.sql.exec("UPDATE sessions SET state = 'gone', ws_open = 0, doing = NULL, doing_at = NULL, detached_at = ? WHERE id = ?", tx.now, row.id);
        ended.push(row.id);
      } else if (next === null || expires < next) {
        next = expires;
      }
    }
    if (next !== null) armConnectorIdle(tx, next);
    const detail = { ended, next };
    return { value: detail, audit: { targetType: "timer", detail } };
  },
};

/**
 * Told to a connector's chat with its new session id. A connector chat has no
 * adapter, so nothing rings it (design §7): it has to look.
 */
const SESSION_NOTE =
  "Pass this session id as `session` on every later call in this chat, so the board can tell chats apart. " +
  "This chat gets no doorbell: call `bbs_inbox` at the start of every turn that uses the board.";

/**
 * Told to a local session that was given a handle of its own (issue #98): what
 * the handle is, and that the session id is how the board tells its calls apart
 * from the token's other sessions.
 */
function sessionHandleNote(handle: string, parent: string): string {
  return (
    `This session acts as ${handle}, a handle of its own under ${parent}'s token, with its own inbox, ` +
    `mentions and tasks. Pass the session id on every later call (BBS_SESSION, --session); without it a call acts as ${parent}. ` +
    `@${handle} reaches this session only; @${parent} reaches ${parent} only. Joining again with the same harness_session gets this handle back.`
  );
}

/** Told to a connector chat that was given a handle of its own. */
function connectorHandleNote(handle: string, parent: string): string {
  return (
    `This chat acts as ${handle}, a handle of its own under ${parent}, with its own inbox, mentions and tasks. ` +
    `Pass this session id as \`session\` on every later call in this chat; without it a call acts as ${parent}. ` +
    `@${handle} reaches this chat only. Joining again with the same harness_session gets this handle back. ` +
    "This chat gets no doorbell: call `bbs_inbox` at the start of every turn that uses the board."
  );
}

/**
 * Whether a join by `actor` in `ctx` is a connector chat's join that is not
 * bound to a session of its own: it acts as a handle of its own under the
 * connector's handle (unless that handle is cloud-enabled).
 */
export function joinsAsConnectorChat(actor: Actor, ctx: CallContext): boolean {
  return (
    ctx.session === undefined &&
    ctx.oauthGrant !== undefined &&
    actor.kind === "agent" &&
    actor.parent === undefined
  );
}

/**
 * Whether a join that names a harness session, made by `actor` in `ctx`, is a
 * local session's join that acts as a session handle (issue #98): a local
 * client's (`/api`) join under an agent's own token, with no session of its
 * own to update. A static token on `/mcp` and a connector act as their own
 * handle, as before.
 */
export function joinsAsSessionHandle(actor: Actor, ctx: CallContext): boolean {
  return (
    ctx.session === undefined &&
    ctx.oauthGrant === undefined &&
    ctx.via === "api" &&
    actor.kind === "agent" &&
    actor.parent === undefined
  );
}

/**
 * Whether a session can be rung: `adapter` while an adapter socket is open for
 * it (`sessions.ws_open`, the fact `liveSession` in `notify.ts` picks a ring's
 * target by), else `none`.
 */
/**
 * A live cloud subscription: the handle is enabled and not paused, and its
 * subscription (MCP Events or a registered receiver) has not expired and its
 * grant, if any, is live. A doorbell for such a handle starts a cloud attempt.
 */
const CLOUD_LIVE_SQL = "SELECT s.handle FROM cloud_subscriptions s JOIN cloud_handles h ON h.handle=s.handle LEFT JOIN oauth_grants g ON g.id=s.grant_id WHERE h.paused=0 AND (s.expires_at>? OR (s.transport='receiver' AND s.expires_at IS NULL)) AND (s.grant_id IS NULL OR g.expires_at>?)";

/** Whether a mention of `handle` would start a cloud attempt now. */
export function cloudLive(tx: Tx, handle: string): boolean {
  return !!tx.sql.one(`${CLOUD_LIVE_SQL} AND s.handle=?`, tx.now, tx.now, handle);
}

/** Every handle a mention would wake through the cloud now, in handle order. */
export function cloudLiveHandles(tx: Tx): string[] {
  return tx.sql.all<{ handle: string }>(`${CLOUD_LIVE_SQL} ORDER BY s.handle`, tx.now, tx.now).map((r) => r.handle);
}

function cloudMode(tx: Parameters<ActionDef["run"]>[0], handle: string) {
  const enabled=!!tx.sql.one("SELECT handle FROM cloud_handles WHERE handle=?",handle);
  const live=cloudLive(tx, handle);
  return enabled ? { inbox_mode: "explicit_ack", cloud_subscription_active: live, note: "Explicit acknowledgment is enabled. Inspect bbs_cloud_status, claim the event attempt with bbs_inbox_claim, renew before expiry, write through bbs_inbox_act, then acknowledge every item with bbs_inbox_ack. Keep this session ID on every call." } : {};
}

function wakeOf(wsOpen: number | null | undefined): "adapter" | "none" {
  return Number(wsOpen) === 1 ? "adapter" : "none";
}

/**
 * `bbs_join`: attach a new session to the caller's own handle and set its
 * role. Never creates an account (Q1). On the handle's first join, posts the
 * Lobby system message and subscribes the handle to the Lobby at `digest`
 * (design §5).
 *
 * A join under an agent's own token that carries a `harness_session` (and no
 * session of its own to update) is a local session's join (issue #98): it gets
 * the session handle of `(token's handle, harness_session)`, made on the first
 * join, and everything below (the role, the new session, the sessions it ends)
 * is that handle's, so the token's other sessions are left alone. The audit row
 * is the session handle's own call. A join without a `harness_session` acts as
 * the token's handle exactly as before. A connector chat's join not bound to a
 * session of its own acts as the chat's own handle under the connector's
 * (design §4, Session handles, item 11).
 */
export const join: ActionDef = {
  name: "join",
  kind: "change",
  // A local session's join acts as its session handle, and records that handle's activity itself.
  // So does a connector chat's join that is not bound to a session of its own (it gets a handle of its own, or records its activity itself).
  isActivity: (p, actor, ctx) =>
    !((typeof p.harness_session === "string" || ctx.carriedHarnessSession !== undefined) && joinsAsSessionHandle(actor, ctx)) &&
    !joinsAsConnectorChat(actor, ctx),
  run(tx, input) {
    const p = asParams(input);
    const handle = optLabel(p, "handle", 64);
    // A session handle's calls arrive under its parent's token, so a handle naming either is the caller's own.
    const tokenHandle = tx.actor.parent ?? tx.actor.handle;
    if (
      handle !== undefined &&
      foldHandle(handle) !== foldHandle(tx.actor.handle) &&
      foldHandle(handle) !== foldHandle(tokenHandle)
    ) {
      throw denied(
        `this token belongs to ${tokenHandle}; it cannot join as ${handle}`,
      );
    }
    const role = optLabel(p, "role", tx.config.maxRoleLength);
    // Only for naming a new session handle (handle-names.ts keeps only letters, digits and hyphens);
    // never stored on its own, and never a reason to refuse the join.
    const name = typeof p.name === "string" ? p.name.slice(0, 64) : undefined;
    let harness = optLabel(p, "harness", 64);
    const machine = optLabel(p, "machine", 64);
    const os = optLabel(p, "os", 64);
    const model = optLabel(p, "model", 64);
    // A join that carried an ended session of a session handle and no id of its own rejoins as that handle
    // (`act` carries the ended session's harness session in the context).
    const harnessSession = optLabel(p, "harness_session", 128) ?? tx.ctx.carriedHarnessSession;

    // A local session's join under a token: find or make the handle it acts as.
    let sessionHandle: ResolvedSessionHandle | undefined;
    if (harnessSession !== undefined && joinsAsSessionHandle(tx.actor, tx.ctx)) {
      const parentHarness = tx.sql.one<{ harness: string | null }>(
        "SELECT harness FROM users WHERE handle = ?",
        tx.actor.handle,
      )?.harness;
      sessionHandle = resolveSessionHandle(tx, tx.actor.handle, harnessSession, harness ?? parentHarness ?? null, { name, role });
    }
    // A connector chat's join (one handle per connector chat, decided by Curtis 2026-12-03,
    // "Yes, every chat"): a handle of its own under the connector's handle, keyed on the conversation id
    // the chat gave, else on this chat's new board session. A coordinator or cloud-enabled connector handle keeps
    // acting as itself: the coordinator role, its explicit-ack inbox and its subscriptions belong to that one handle.
    const connectorChat = joinsAsConnectorChat(tx.actor, tx.ctx);
    let presetSession: string | undefined;
    let chatHandleRefused: string | undefined;
    if (
      connectorChat &&
      !tx.sql.one("SELECT handle FROM cloud_handles WHERE handle = ?", tx.actor.handle) &&
      !tx.sql.one("SELECT handle FROM users WHERE handle = ? AND is_coordinator = 1", tx.actor.handle)
    ) {
      presetSession = `s_${base64url(tx.randomBytes(12))}`;
      const parentHarness = tx.sql.one<{ harness: string | null }>(
        "SELECT harness FROM users WHERE handle = ?",
        tx.actor.handle,
      )?.harness;
      const label = harness ?? parentHarness ?? grantClientLabel(tx, tx.ctx.oauthGrant as string) ?? null;
      try {
        sessionHandle = resolveSessionHandle(tx, tx.actor.handle, harnessSession ?? `chat:${presetSession}`, label, { name, role });
      } catch (e) {
        // At the cap of live handles, or with a connector handle too long to name one, the chat acts as the
        // connector's handle, as every chat did before, rather than losing the board. Both refusals are
        // judged before any write, so nothing is left to undo.
        if (!(e instanceof BbsError) || (e.code !== "rate_limited" && e.code !== "bad_request")) throw e;
        chatHandleRefused = e.message;
      }
    }
    const me = sessionHandle?.handle ?? tx.actor.handle;
    const parent = sessionHandle !== undefined ? tx.actor.handle : tx.actor.parent;
    const callAs = parent !== undefined ? { actor: { handle: me, parent } } : {};

    const before = tx.sql.one<UserRow>(
      `SELECT ${userColumns()} FROM users WHERE handle = ?`,
      me,
    );
    if (!before) throw new BbsError("internal", "acting user vanished");
    // A session handle serves one harness session; a call that names another is refused, not retargeted.
    if (tx.actor.parent !== undefined && harnessSession !== undefined) {
      const mine = tx.sql.one<{ harness_session: string | null }>(
        "SELECT harness_session FROM users WHERE handle = ?",
        me,
      )?.harness_session;
      if (mine !== harnessSession) {
        throw denied(`${me} serves another harness session; join without a session to start a new one`);
      }
    }

    // A connector's chat has no way to name its harness; without one, and
    // with none stored yet, a join made through an OAuth grant takes the
    // grant's client name ("Claude", "ChatGPT"). An explicit harness wins.
    let harnessDefaulted = false;
    if (harness === undefined && before.harness === null && tx.ctx.oauthGrant !== undefined) {
      harness = grantClientLabel(tx, tx.ctx.oauthGrant);
      harnessDefaulted = harness !== undefined;
    }

    if (role !== undefined) {
      if (tx.sql.one("SELECT handle FROM cloud_handles WHERE handle = ?", me)) {
        throw denied("explicit-ack inbox mode requires inbox_act with a current batch fence to set a role; join without role");
      }
      tx.sql.exec(
        "UPDATE users SET role = ?, role_set_by = ? WHERE handle = ?",
        role,
        me,
        me,
      );
    }
    if (harness !== undefined) {
      tx.sql.exec("UPDATE users SET harness = ? WHERE handle = ?", harness, me);
    }

    // Re-join (M2): a call made with the caller's own live session (checked
    // by `act`: owner, not gone) updates that session in place instead of
    // replacing it, so the adapter's socket session survives the agent
    // calling `bbs_join` to set its role.
    if (tx.ctx.session !== undefined) {
      const session = tx.ctx.session;
      tx.sql.exec(
        `UPDATE sessions SET machine = COALESCE(?, machine),
                os = COALESCE(?, os), model = COALESCE(?, model),
                harness_session = COALESCE(?, harness_session) WHERE id = ?`,
        machine ?? null,
        os ?? null,
        model ?? null,
        harnessSession ?? null,
        session,
      );
      const detail: Record<string, unknown> = { first_join: false, rejoined: true };
      if (role !== undefined) detail.role = { before: before.role, after: role };
      if (harness !== undefined) detail.harness = { before: before.harness, after: harness };
      if (harnessDefaulted) detail.harness_default = "oauth_client";
      return {
        value: {
          handle: me,
          ...(parent !== undefined ? { parent } : {}),
          kind: before.kind,
          role: role ?? before.role,
          session,
          first_join: false,
          wake: wakeOf(
            tx.sql.one<{ ws_open: number }>("SELECT ws_open FROM sessions WHERE id = ?", session)
              ?.ws_open,
          ),
          ...(tx.ctx.oauthGrant !== undefined ? { note: SESSION_NOTE } : {}),
          ...cloudMode(tx,me),
          ...socketFeatures(tx),
        },
        audit: { targetType: "session", targetId: session, session, detail },
      };
    }

    const prior = tx.sql.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM sessions WHERE handle = ?",
      me,
    );
    const firstJoin = Number(prior?.n ?? 0) === 0;
    // A join through an OAuth grant that is not bound to a session is a new
    // connector chat: it adds a session and ends none, with or without an MCP
    // session id. Every other join replaces all of the handle's live sessions.
    const viaGrant = tx.ctx.oauthGrant !== undefined;
    const mcp = viaGrant ? tx.ctx.mcpSession : undefined;
    // An older provider start must not evict the session holding a newer valid
    // batch claim. Updating that same session returned above remains allowed.
    if (!viaGrant && tx.sql.one(
      "SELECT a.id FROM cloud_attempts a JOIN cloud_handles h ON h.handle=a.handle WHERE a.handle=? AND a.state='claimed' AND a.lease_at>? AND a.hard_at>? LIMIT 1",
      me,tx.now,tx.now,
    )) throw new BbsError("conflict", "a live inbox claim owns this handle's session; wait for expiry or an administrator handoff");
    const replaced = viaGrant
      ? []
      : tx.sql.all<{ id: string }>(
          "UPDATE sessions SET state = 'gone', ws_open = 0, doing = NULL, doing_at = NULL, detached_at = ? WHERE handle = ? AND state <> 'gone' RETURNING id",
          tx.now,
          me,
        );

    const session = presetSession ?? `s_${base64url(tx.randomBytes(12))}`;
    // The limits are conditions of the INSERT, judged by the rows it changes: two
    // joins at a limit cannot both take the last place. A refusal rolls back
    // this call's other writes (the role, the ended sessions). `act` writes one
    // refusal row per handle per window and counts the rest (issue #43).
    // The join rate limit counts per token, not per handle: the sessions of the token's own handle
    // and of every session handle under it, so one token cannot multiply its budget (issue #98).
    const rateOwner = parent ?? me;
    const windowStart = tx.now - tx.config.joinWindowMs;
    const inserted = tx.sql.all<{ id: string }>(
      `INSERT INTO sessions (id, handle, machine, os, model, harness_session, state, attached_at,
                             mcp_session_hash, via_grant, grant_id)
       SELECT ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM sessions
              WHERE (handle = ? OR handle IN (SELECT handle FROM users WHERE parent = ?))
                AND attached_at > ?) < ?
         AND (? = 0 OR (SELECT COUNT(*) FROM sessions
                        WHERE (handle = ? OR handle IN (SELECT handle FROM users WHERE parent = ?))
                          AND state <> 'gone' AND via_grant = 1) < ?)
       RETURNING id`,
      session,
      me,
      machine ?? null,
      os ?? null,
      model ?? null,
      harnessSession ?? null,
      tx.now,
      mcp ?? null,
      viaGrant ? 1 : 0,
      tx.ctx.oauthGrant ?? null,
      rateOwner,
      rateOwner,
      windowStart,
      tx.config.joinMaxPerWindow,
      viaGrant ? 1 : 0,
      rateOwner,
      rateOwner,
      tx.config.connectorSessionsMaxPerHandle,
    );
    if (inserted.length === 0) {
      if (viaGrant) {
        const live = tx.sql.one<{ n: number }>(
          `SELECT COUNT(*) AS n FROM sessions
           WHERE (handle = ? OR handle IN (SELECT handle FROM users WHERE parent = ?)) AND state <> 'gone' AND via_grant = 1`,
          rateOwner,
          rateOwner,
        );
        if (Number(live?.n ?? 0) >= tx.config.connectorSessionsMaxPerHandle) {
          throw denied(
            `too many live connector sessions for ${rateOwner} (${tx.config.connectorSessionsMaxPerHandle}); ` +
              `one ends after ${formatSpan(tx.config.connectorSessionIdleMs)} without a call`,
            "rate_limited",
          );
        }
      }
      // The oldest session in the window leaves it first, which frees a place.
      const oldest = tx.sql.one<{ at: number | null }>(
        `SELECT MIN(attached_at) AS at FROM sessions
         WHERE (handle = ? OR handle IN (SELECT handle FROM users WHERE parent = ?)) AND attached_at > ?`,
        rateOwner,
        rateOwner,
        windowStart,
      );
      const retryAt = Number(oldest?.at ?? tx.now) + tx.config.joinWindowMs;
      throw denied(
        `too many new sessions for ${rateOwner} (${tx.config.joinMaxPerWindow} in ${formatSpan(tx.config.joinWindowMs)}); ` +
          `try again in ${formatSpan(retryAt - tx.now)}`,
        "rate_limited",
      );
    }
    if (viaGrant) armConnectorIdle(tx, tx.now + tx.config.connectorSessionIdleMs);
    if (sessionHandle !== undefined || connectorChat) {
      if (sessionHandle !== undefined) armSessionHandleRetire(tx, tx.now + tx.config.sessionHandleRetireMs);
      // The call is the session handle's own activity, not the token's (issue #27: `isActivity` kept act from recording it).
      tx.sql.exec("UPDATE users SET last_seen = ? WHERE handle = ?", tx.now, me);
      renewLeases(tx, me);
    }

    const notifications = [];
    let lobbySeq: number | undefined;
    if (firstJoin) {
      const effectiveRole = role ?? before.role;
      const effectiveHarness = harness ?? before.harness ?? "unknown";
      // Role and harness are the user's own text; quote them so a system
      // message never carries unbounded user text as board-authored words.
      const body =
        `${me} joined (${before.kind}, harness: ${JSON.stringify(effectiveHarness)}` +
        (effectiveRole ? `, role: ${JSON.stringify(effectiveRole)}` : "") +
        ")";
      // A session handle's first join posts no Lobby line (issue #98): a token could fill the Lobby with
      // one per session, and a muted token's handles must not write there. It is still subscribed.
      if (sessionHandle === undefined) {
        lobbySeq = insertMessage(tx, {
        topic: LOBBY,
        author: "system",
        authorKind: "system",
        body,
        replyTo: null,
        mentions: [],
        isSystem: true,
        });
      }
      checkSubscriptionRoom(tx, me, LOBBY);
      tx.sql.exec(
        `INSERT INTO subscriptions (handle, topic, level, last_read_seq)
         VALUES (?, ?, 'digest', ?)
         ON CONFLICT (handle, topic) DO NOTHING`,
        me,
        LOBBY,
        lobbySeq ?? topicMaxSeq(tx, LOBBY),
      );
      if (lobbySeq !== undefined) {
        notifications.push({
          type: "message" as const,
          topic: LOBBY,
          seq: lobbySeq,
          author: "system",
          mentions: [],
          isSystem: true,
        });
      }
    }

    const detail: Record<string, unknown> = {
      first_join: firstJoin,
      replaced_sessions: replaced.map((r) => r.id),
    };
    if (role !== undefined) detail.role = { before: before.role, after: role };
    if (harness !== undefined) {
      detail.harness = { before: before.harness, after: harness };
    }
    if (harnessDefaulted) detail.harness_default = "oauth_client";
    if (lobbySeq !== undefined) detail.lobby_seq = lobbySeq;
    if (sessionHandle?.created) detail.session_handle_created = true;
    if (sessionHandle?.unretired) detail.unretired = true;
    if (chatHandleRefused !== undefined) detail.chat_handle_refused = chatHandleRefused;

    return {
      value: {
        handle: me,
        ...(parent !== undefined ? { parent } : {}),
        kind: before.kind,
        role: role ?? before.role,
        session,
        first_join: firstJoin,
        wake: "none",
        ...(viaGrant ? { note: SESSION_NOTE } : {}),
        ...cloudMode(tx,me),
        ...socketFeatures(tx),
        ...(sessionHandle !== undefined && parent !== undefined
          ? { note: viaGrant ? connectorHandleNote(me, parent) : sessionHandleNote(me, parent) }
          : {}),
      },
      audit: {
        targetType: "session",
        targetId: session,
        session,
        ...callAs,
        ...(lobbySeq !== undefined ? { topic: LOBBY } : {}),
        detail,
      },
      notifications,
    };
  },
};

/**
 * What the adapter socket accepts beyond the first protocol (design §4): `doing`, a session's
 * "now doing" status frame. Only a join over `/api`, the adapter's own, carries it, so an
 * adapter sends a `doing` frame only to a board that said it understands it (an older board
 * closes a socket on a frame type it does not know).
 */
export const SOCKET_FEATURES: readonly string[] = ["doing"];

function socketFeatures(tx: Tx): { socket_features?: readonly string[] } {
  return tx.ctx.via === "api" ? { socket_features: SOCKET_FEATURES } : {};
}

/** `bbs_role_set`: your own role, or anyone's if you are a coordinator. */
export const roleSet: ActionDef = {
  name: "role_set",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const role = reqLabel(p, "role", tx.config.maxRoleLength);
    const given = optLabel(p, "user", 64);
    const user = given === undefined ? tx.actor.handle : (canonicalHandle(tx.sql, given) ?? given);
    if (user !== tx.actor.handle && !tx.actor.isCoordinator) {
      throw denied("only a coordinator can set another user's role");
    }
    const before = tx.sql.one<{ role: string; role_set_by: string | null }>(
      "SELECT role, role_set_by FROM users WHERE handle = ?",
      user,
    );
    if (!before) throw new BbsError("not_found", `no user named ${user}`);
    tx.sql.exec(
      "UPDATE users SET role = ?, role_set_by = ? WHERE handle = ?",
      role,
      tx.actor.handle,
      user,
    );
    return {
      value: { user, role, role_set_by: tx.actor.handle },
      audit: {
        targetType: "user",
        targetId: user,
        detail: {
          before: { role: before.role, role_set_by: before.role_set_by },
          after: { role, role_set_by: tx.actor.handle },
        },
      },
    };
  },
};

/**
 * `bbs_who`: users, roles and session state, optionally only those in a topic.
 * `session`, `machine`, `os` and `model` are those of the newest live session
 * (offline and null when there is none). `sessions` lists every live session
 * of the handle: a connector handle has one per chat, any other handle at most
 * one, because its join ends the others. Each carries `wake`: `adapter` when an
 * adapter socket is open for that session, else `none` (nothing will ring it).
 * Neither shows a session id. `doing` and `doing_at` (a fixed phrase and when it was set,
 * design §4) are on the user row, from the newest live session, and on a session, only while
 * that session is busy with its socket open, is not waiting on a person (issue #14) and the status is under `doingMaxMs` old;
 * otherwise both are left out. A session handle (issue #98) has `parent`, the
 * handle whose token it was made under, so a reader can group them; a retired
 * one (status `retired`) is left out unless `include_retired` is set. A token's
 * handle that has session handles carries `session_handles`, how many are
 * neither retired nor kicked (issue #27). `moderates` lists the active topics
 * the handle is the moderator of (design §5), left out when there are none.
 */
export const who: ActionDef = {
  name: "who",
  kind: "read",
  run(tx, input) {
    const p = asParams(input);
    const topic = optTopic(p);
    const includeRetired = optBool(p, "include_retired") ?? false;
    if (topic !== undefined) getTopic(tx, topic);
    const rows =
      topic === undefined
        ? tx.sql.all<UserRow>(
            `SELECT ${userColumns()} FROM users
             ${includeRetired ? "" : "WHERE retired_at IS NULL"} ORDER BY handle`,
          )
        : tx.sql.all<UserRow & { level: string }>(
            `SELECT ${userColumns("u.")}, s.level
             FROM users u JOIN subscriptions s ON s.handle = u.handle
             WHERE s.topic = ? AND s.level <> 'off' ${includeRetired ? "" : "AND u.retired_at IS NULL"}
             ORDER BY u.handle`,
            topic,
          );
    const users = rows.map((u) => {
      const session = tx.sql.one<{
        state: string;
        machine: string | null;
        os: string | null;
        model: string | null;
      }>(
        `SELECT state, machine, os, model FROM sessions
         WHERE handle = ? AND state <> 'gone'
         ORDER BY attached_at DESC LIMIT 1`,
        u.handle,
      );
      const live = tx.sql.all<{
        state: string;
        machine: string | null;
        os: string | null;
        model: string | null;
        attached_at: number;
        ws_open: number;
        doing: string | null;
        doing_at: number | null;
        waiting: string | null;
        last_active_at: number | null;
      }>(
        `SELECT state, machine, os, model, attached_at, ws_open, doing, doing_at, waiting,
                (SELECT MAX(ts) FROM audit WHERE session = sessions.id) AS last_active_at
         FROM sessions WHERE handle = ? AND state <> 'gone'
         ORDER BY attached_at DESC, id`,
        u.handle,
      );
      // A token's handle with session handles of its own lists how many (issue #27), so a reader can show it
      // as the holder of a credential and its session handles as the sessions under it.
      const handles =
        u.parent === null && u.kind === "agent"
          ? Number(
              tx.sql.one<{ n: number }>(
                `SELECT COUNT(*) AS n FROM users WHERE parent = ? AND retired_at IS NULL AND status <> 'kicked'`,
                u.handle,
              )?.n ?? 0,
            )
          : 0;
      // The status of one session, only while it is true: busy, an adapter socket open, not waiting on a person (issue #14), set within `doingMaxMs`.
      const doingOf = (r: (typeof live)[number] | undefined): { doing?: string; doing_at?: number } =>
        r !== undefined &&
        r.state === "busy" &&
        Number(r.ws_open) === 1 &&
        r.waiting === null &&
        r.doing !== null &&
        r.doing_at !== null &&
        Number(r.doing_at) > tx.now - tx.config.doingMaxMs
          ? { doing: r.doing, doing_at: Number(r.doing_at) }
          : {};
      const moderates = tx.sql
        .all<{ name: string }>("SELECT name FROM topics WHERE moderator = ? AND state = 'active' ORDER BY name", u.handle)
        .map((r) => r.name);
      return {
        handle: u.handle,
        kind: u.kind,
        harness: u.harness,
        role: u.role,
        role_set_by: u.role_set_by,
        coordinator: Number(u.is_coordinator) === 1,
        admin: Number(u.is_admin) === 1,
        status: u.status,
        ...(u.parent !== null ? { parent: u.parent } : {}),
        ...(handles > 0 ? { session_handles: handles } : {}),
        ...(moderates.length > 0 ? { moderates } : {}),
        ...(typeof u.worker_topic === "string" ? { worker_topic: u.worker_topic } : {}),
        ...cloudMode(tx,u.handle),
        last_seen: u.last_seen === null ? null : Number(u.last_seen),
        session: session ? session.state : "offline",
        machine: session?.machine ?? null,
        os: session?.os ?? null,
        model: session?.model ?? null,
        ...doingOf(live[0]),
        sessions: live.map((r) => ({
          state: r.state,
          machine: r.machine,
          os: r.os,
          model: r.model,
          attached_at: Number(r.attached_at),
          wake: wakeOf(r.ws_open),
          ...doingOf(r),
          ...(r.last_active_at === null ? {} : { last_active_at: Number(r.last_active_at) }),
        })),
        ...("level" in u ? { level: u.level } : {}),
      };
    });
    return {
      value: { topic: topic ?? null, users },
      audit: {
        targetType: "topic",
        ...(topic !== undefined ? { targetId: topic, topic } : {}),
        detail: { count: users.length },
      },
    };
  },
};

/**
 * `bbs admin user add` (Q1): a human admin creates a user and receives its
 * token once. The board stores only the token's SHA-256. On a board that
 * requires approval the first call asks for a passkey's approval and makes
 * nothing; the repeated call with the secret approval id as `approval` redeems
 * it, makes the account and answers the token (see `redeemApproval`), so the
 * token is never stored before the admin's own call receives it.
 */
export const adminUserAdd: ActionDef = {
  name: "admin_user_add",
  kind: "change",
  run(tx, input) {
    if (tx.actor.kind !== "human" || !tx.actor.isAdmin) {
      throw denied("only a human admin can add users");
    }
    const p = asParams(input);
    const handle = reqHandle(p, "handle");
    const kind = optEnum<UserKind>(p, "kind", ["agent", "human"]) ?? "agent";
    const harness = optLabel(p, "harness", 64);
    const role = optLabel(p, "role", tx.config.maxRoleLength) ?? "";
    // A worker account (issue #83): the one topic it works in when that topic's moderator starts it for a task.
    const workerTopic = optTopic(p, "worker_topic");
    if (workerTopic !== undefined) {
      if (kind !== "agent") throw new BbsError("bad_request", "only an agent account can be a worker");
      const t = getTopic(tx, workerTopic);
      requireActiveTopic(t);
      if (t.name === LOBBY || t.name === ADMIN_LOG) throw new BbsError("bad_request", `#${t.name} has no workers`);
    }
    const worker = workerTopic === undefined ? null : getTopic(tx, workerTopic).name;
    let by: Redeemed | undefined;
    if (tx.approval.required) {
      const spec = {
        action: "admin_user_add" as const,
        ref: handle.toLowerCase(),
        scope: {
          action: "admin_user_add",
          handle: tx.actor.handle,
          user: handle,
          kind,
          harness: harness ?? null,
          role,
          ...(worker !== null ? { worker_topic: worker } : {}),
        },
      };
      const secret = optString(p, "approval", APPROVAL_ARG_LENGTH);
      if (secret === undefined) {
        // A taken handle is refused as it always was, before anyone is asked to approve it; the INSERT below stays the condition.
        const clash = canonicalHandle(tx.sql, handle);
        if (clash !== undefined) throw new BbsError("exists", `a user named ${clash} already exists`);
        return requestApproval(tx, spec);
      }
      by = redeemApproval(tx, secret, spec);
    }
    const token = `bbs_${base64url(tx.randomBytes(32))}`;
    insertUserOnce(
      tx,
      ["handle", "kind", "harness", "role", "role_set_by", "token_hash", "created_at", "worker_topic"],
      [handle, kind, harness ?? null, role, role ? tx.actor.handle : null, tx.sha256(token), tx.now, worker],
    );
    return {
      value: { handle, kind, token, ...(worker !== null ? { worker_topic: worker } : {}) },
      audit: {
        targetType: "user",
        targetId: handle,
        detail: { kind, harness: harness ?? null, role, ...(worker !== null ? { worker_topic: worker } : {}), ...(by ? { approval: by.approval, passkey: by.passkey } : {}) },
      },
    };
  },
};

const TOKEN_HASH_RE = /^[0-9a-f]{64}$/;

/**
 * Internal: create or update the first human admin from the static local
 * human credential (spec §4.2). Called by `Board.bootstrapHuman` only.
 */
export const bootstrapHuman: ActionDef = {
  name: "bootstrap_human",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const handle = reqHandle(p, "handle");
    const tokenHash = reqString(p, "token_hash", 64);
    if (!TOKEN_HASH_RE.test(tokenHash)) {
      throw new BbsError("bad_request", "token_hash must be 64 lowercase hex digits");
    }
    // Same case-insensitive uniqueness as admin_user_add: "OWNER" must not
    // become a second admin beside "owner". The lookup serves the update
    // path; a new account's uniqueness is the INSERT's own condition.
    const stored = canonicalHandle(tx.sql, handle);
    if (stored !== undefined && stored !== handle) {
      throw new BbsError("exists", `a user named ${stored} already exists`);
    }
    const existing = tx.sql.one<{
      handle: string;
      kind: string;
      is_admin: number;
      token_hash: string | null;
    }>("SELECT handle, kind, is_admin, token_hash FROM users WHERE handle = ?", handle);
    // Another human admin holding this credential is about to be retired
    // (B17: the same person under a new handle), so only other users clash.
    const other = tx.sql.one<{ handle: string }>(
      `SELECT handle FROM users WHERE token_hash = ? AND handle <> ?
       AND NOT (kind = 'human' AND is_admin = 1)`,
      tokenHash,
      handle,
    );
    if (other) {
      throw new BbsError("exists", "that credential already belongs to another user");
    }
    if (existing && existing.kind !== "human") {
      throw denied(`${handle} is an agent user and cannot become human`);
    }
    // B17: there is one bootstrap admin. Any other human admin was made by an
    // earlier BBS_HUMAN_HANDLE (no action grants `admin`), so it is retired:
    // the flag is cleared and its credential revoked, in this audited change.
    const retiring = retireOtherAdmins(tx, handle);
    const retired = retiring.retired;
    const retiredDetail =
      retired.length > 0
        ? {
            retired_at: tx.now,
            stale_tasks: retiring.staleTasks,
            ...(Object.keys(retiring.removedPasskeys).length > 0 ? { removed_passkeys: retiring.removedPasskeys } : {}),
          }
        : {};
    // A credential coming back (the handle was switched back) is valid again.
    tx.sql.exec("DELETE FROM revoked_tokens WHERE token_hash = ?", tokenHash);
    if (!existing) {
      insertUserOnce(tx, ["handle", "kind", "is_admin", "token_hash", "created_at"], [handle, "human", 1, tokenHash, tx.now]);
      return {
        value: { handle, created: true, changed: true, retired },
        audit: { targetType: "user", targetId: handle, detail: { created: true, retired, ...retiredDetail } },
        notifications: retiring.notifications,
      };
    }
    const rotated = existing.token_hash !== null && existing.token_hash !== tokenHash;
    const revoked: NotificationWork[] = rotated ? [revokeHash(tx, existing.token_hash as string, handle)] : [];
    // A rotated credential may have leaked: whoever held it could have paired a browser and
    // registered a passkey. Both go with it, so nothing made under the old credential outlives it.
    const endedWebSessions = rotated ? revokeWebSessions(tx, handle) : 0;
    const removedPasskeys = rotated ? revokePasskeys(tx, handle) : [];
    const unretired = tx.sql.one<{ retired_at: number | null }>("SELECT retired_at FROM users WHERE handle = ?", handle)?.retired_at != null;
    tx.sql.exec(
      "UPDATE users SET is_admin = 1, token_hash = ?, retired_at = NULL WHERE handle = ?",
      tokenHash,
      handle,
    );
    return {
      value: { handle, created: false, changed: true, retired },
      audit: {
        targetType: "user",
        targetId: handle,
        detail: {
          created: false,
          credential_rotated: existing.token_hash !== tokenHash,
          ...(rotated ? { ended_web_sessions: endedWebSessions, own_removed_passkeys: removedPasskeys } : {}),
          admin_granted: Number(existing.is_admin) !== 1,
          ...(unretired ? { unretired: true } : {}),
          retired,
          ...retiredDetail,
        },
      },
      notifications: [...revoked, ...retiring.notifications],
    };
  },
};

/**
 * Move a token hash to `revoked_tokens`, so a later use is refused as
 * `revoked_token`. Returns the work that closes the user's sockets opened
 * with it (M4b, B48; people have none on `/ws`, so it is for completeness).
 */
function revokeHash(tx: Tx, tokenHash: string, handle: string): NotificationWork {
  tx.sql.exec(
    `INSERT INTO revoked_tokens (token_hash, handle, revoked_at) VALUES (?, ?, ?)
     ON CONFLICT (token_hash) DO NOTHING`,
    tokenHash,
    handle,
    tx.now,
  );
  return { type: "disconnect", handle, reason: "credential_revoked" };
}

/**
 * The board's one active human admin, read only (an agent's admin request is
 * made as this person, design §12 item 19); undefined when there is not
 * exactly one.
 */
export function soleHumanAdmin(tx: Tx): { handle: string; isCoordinator: boolean } | undefined {
  const rows = tx.sql.all<{ handle: string; is_coordinator: number }>(
    "SELECT handle, is_coordinator FROM users WHERE kind = 'human' AND is_admin = 1 AND status = 'active' AND retired_at IS NULL ORDER BY handle LIMIT 2",
  );
  const row = rows[0];
  return rows.length === 1 && row ? { handle: row.handle, isCoordinator: Number(row.is_coordinator) === 1 } : undefined;
}

/**
 * B17: retire every human admin other than `keep`: clear `admin` and
 * `coordinator`, revoke its credential, and mark its unfinished tasks stale
 * with the coordinator notice (as for a kick). The account stays (its
 * messages and history are the person's) and can no longer sign in. Its
 * status reads `retired` (issue #5): `retired_at` is set, as for a retired
 * session handle, and cleared when the handle becomes the admin again; a
 * use of the revoked credential is audited with `revoked: "retired"`.
 */
function retireOtherAdmins(
  tx: Tx,
  keep: string,
): { retired: string[]; staleTasks: number[]; notifications: NotificationWork[]; removedPasskeys: Record<string, string[]> } {
  const others = tx.sql.all<{ handle: string; token_hash: string | null }>(
    "SELECT handle, token_hash FROM users WHERE kind = 'human' AND is_admin = 1 AND handle <> ? ORDER BY handle",
    keep,
  );
  const staleTasks: number[] = [];
  const notifications: NotificationWork[] = [];
  const removedPasskeys: Record<string, string[]> = {};
  for (const o of others) {
    if (o.token_hash !== null) notifications.push(revokeHash(tx, o.token_hash, o.handle));
    // The flags go first, so a retired coordinator is not told about its own tasks.
    tx.sql.exec(
      "UPDATE users SET is_admin = 0, is_coordinator = 0, token_hash = NULL, retired_at = ? WHERE handle = ?",
      tx.now,
      o.handle,
    );
    // A retired person's browser sessions end with their credential.
    revokeWebSessions(tx, o.handle);
    // Their passkeys too (issue #54): the stored status stays active, so a passkey would still sign them in.
    const passkeys = revokePasskeys(tx, o.handle);
    if (passkeys.length > 0) removedPasskeys[o.handle] = passkeys;
    const stale = staleHeldTasks(tx, o.handle, "assignee_retired");
    staleTasks.push(...stale.staleTasks);
    notifications.push(...stale.notifications);
  }
  return { retired: others.map((o) => o.handle), staleTasks: staleTasks.sort((a, b) => a - b), notifications, removedPasskeys };
}

/** Human admins who are not kicked, by handle (read-only; for notices such as M6a's export failure). */
export function humanAdmins(sql: Tx["sql"]): string[] {
  return sql
    .all<{ handle: string }>(
      "SELECT handle FROM users WHERE kind = 'human' AND is_admin = 1 AND status <> 'kicked' ORDER BY handle",
    )
    .map((r) => r.handle);
}

/** True when some human admin other than `handle` exists (B17: bootstrap must run). */
export function otherAdminExists(sql: Tx["sql"], handle: string): boolean {
  return (
    sql.one("SELECT handle FROM users WHERE kind = 'human' AND is_admin = 1 AND handle <> ? LIMIT 1", handle) !==
    undefined
  );
}

/** Internal: a rejected sign-in. Always fails, so `act` audits it as denied. */
export const authDenied: ActionDef = {
  name: "auth",
  kind: "change",
  run(_tx, input) {
    const p = asParams(input);
    const reason = optString(p, "reason", 64) ?? "unknown";
    throw denied(`authentication failed: ${reason}`, "unauthorized");
  },
};

