// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The GitHub relay (design D13): a GitHub App installed on the operator's
 * repositories sends its webhook to the board, which posts one line per
 * event worth a line to a topic, as the agent handle `github`. Core keeps
 * the App's webhook secret, the setup links, recent delivery ids and the CI
 * state per workflow, and decides what to post (github.ts); the Worker
 * serves the setup page, talks to GitHub and checks signatures (core never
 * fetches).
 *
 * - `admin_github_relay` (human admin, `/api` or the CLI, never `/mcp`):
 *   show the relay's state, make a one-time setup link (`setup`, with the
 *   topic to post to), or disconnect (`off`). The webhook secret is in no
 *   answer or audit row. On a board that requires a passkey's approval
 *   (design §12 item 16) making the setup link asks first and is redeemed by
 *   the repeated call, so no setup link exists until the person approved;
 *   the later `github_relay_connect`, reached from GitHub's redirect and
 *   authorized by that link's state, is not approved again. Off and show are
 *   never gated.
 * - `githubSetupTopic` (a read): the topic of an unexpired setup link.
 * - `github_relay_connect` (system): after GitHub hands over the App, spend
 *   the setup link and keep the App's webhook secret, id, slug and page.
 * - `githubRelaySecret` (a read): the webhook secret, for the signature check.
 * - `githubRelayPlan` (a read) and `github_relay_deliver` (system): a
 *   delivery that posts nothing and changes no CI state writes nothing, so
 *   pushes and comments add no audit rows; one that does is one audited
 *   transaction (dedupe, the post, the CI state, the delivery id).
 */

import { describe as describeEvent, type CiRecord, type CiState, type Described } from "../github.ts";
import { asParams, optBool, optString } from "../params.ts";
import type { Sql } from "../sql.ts";
import { BbsError, denied, type ActionDef, type Tx } from "../types.ts";
import { APPROVAL_ARG_LENGTH, redeemApproval, requestApproval, type Redeemed } from "./approval.ts";
import { getTopic, insertMessage, insertUserOnce, requireActiveTopic } from "./common.ts";

export const GITHUB_HANDLE = "github";
export const GITHUB_DEFAULT_TOPIC = "github-activity";
export const GITHUB_SETUP_MS = 3600 * 1000;
export const GITHUB_DELIVERY_KEEP_MS = 7 * 24 * 3600 * 1000;

const TOPIC_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const STATE_RE = /^[0-9a-f]{64}$/;
const DELIVERY_RE = /^[0-9A-Za-z-]{1,64}$/;
const APP_URL_RE = /^https:\/\/github\.com\/apps\/[A-Za-z0-9_-]{1,100}$/;
const EVENT_RE = /^[a-z_]{1,64}$/;

interface RelayRow {
  webhook_secret: string;
  app_id: string;
  app_slug: string;
  app_html_url: string;
  topic: string;
  connected_at: number;
}

function relayRow(sql: Sql): RelayRow | undefined {
  return sql.one<RelayRow>("SELECT * FROM github_relay WHERE id = 1");
}

function requireAdmin(tx: Tx): void {
  if (tx.actor.kind !== "human" || !tx.actor.isAdmin || (tx.ctx.via !== "cli" && tx.ctx.via !== "api")) {
    throw denied("only a human admin can configure the GitHub relay");
  }
}

/**
 * Why the relay cannot post as `github`, or undefined. The handle must be
 * free (in any letter case) or already the relay's own: an agent with no
 * token, no parent and no connector grant, so nothing can sign in as it.
 * Checked when the setup link is made, so no App is created on GitHub for
 * a board that would then refuse it, and again at connect.
 */
function githubHandleProblem(sql: Sql, now: number): string | undefined {
  const row = sql.one<{ handle: string; kind: string; token_hash: string | null; parent: string | null }>(
    "SELECT handle, kind, token_hash, parent FROM users WHERE handle COLLATE NOCASE = ? LIMIT 1",
    GITHUB_HANDLE,
  );
  if (!row) return undefined;
  const grants = Number(sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM oauth_grants WHERE handle = ? AND expires_at > ?", row.handle, now)?.n ?? 0);
  if (row.handle === GITHUB_HANDLE && row.kind === "agent" && row.token_hash === null && row.parent === null && grants === 0) return undefined;
  return `the relay posts as ${GITHUB_HANDLE}, and an account ${row.handle} already exists that can sign in or is not an agent`;
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function status(tx: Tx): Record<string, unknown> {
  const row = relayRow(tx.sql);
  const pendingSetup = Number(tx.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM github_setup WHERE expires_at > ?", tx.now)?.n ?? 0);
  if (!row) return { connected: false, pending_setup_links: pendingSetup };
  return {
    connected: true,
    app: row.app_slug,
    app_url: row.app_html_url,
    topic: row.topic,
    connected_at: Number(row.connected_at),
    pending_setup_links: pendingSetup,
  };
}

/**
 * What makes a setup link impossible, checked before a request is made and
 * again at the approval's finish: a topic that is not active, and a `github`
 * account the relay cannot post as.
 */
export function githubSetupChecks(tx: Tx, topic: string): void {
  requireActiveTopic(getTopic(tx, topic));
  const problem = githubHandleProblem(tx.sql, tx.now);
  if (problem) throw new BbsError("conflict", problem);
}

/** `bbs_admin_github_relay`: show (no arguments), make a setup link, or disconnect. */
export const adminGithubRelay: ActionDef = {
  name: "admin_github_relay",
  kind: "change",
  run(tx, input) {
    requireAdmin(tx);
    const p = asParams(input);
    const off = optBool(p, "off") ?? false;
    const setup = optBool(p, "setup") ?? false;
    const topicArg = optString(p, "topic", 65)?.trim().replace(/^#/, "");
    if (off && (setup || topicArg !== undefined)) throw new BbsError("bad_request", "off takes no other arguments");
    if (topicArg !== undefined && !setup) throw new BbsError("bad_request", "topic goes with setup");
    if (off) {
      const was = relayRow(tx.sql) !== undefined;
      tx.sql.exec("DELETE FROM github_relay");
      tx.sql.exec("DELETE FROM github_setup");
      tx.sql.exec("DELETE FROM github_ci");
      return { value: status(tx), audit: { targetType: "github_relay", detail: { off: true, was_connected: was } } };
    }
    if (!setup) return { value: status(tx), audit: { targetType: "github_relay", detail: { show: true } } };
    const topic = topicArg || GITHUB_DEFAULT_TOPIC;
    if (!TOPIC_RE.test(topic)) throw new BbsError("bad_request", `not a topic name: ${topic}`);
    githubSetupChecks(tx, topic);
    let by: Redeemed | undefined;
    if (tx.approval.required) {
      // No setup link (a one-time credential) exists until the repeated call: the scope names the topic only.
      const spec = {
        action: "admin_github_relay" as const,
        ref: topic,
        scope: { action: "admin_github_relay", handle: tx.actor.handle, form: "setup", topic },
      };
      const secret = optString(p, "approval", APPROVAL_ARG_LENGTH);
      if (secret === undefined) return requestApproval(tx, spec);
      by = redeemApproval(tx, secret, spec);
    }
    const state = hex(tx.randomBytes(32));
    tx.sql.exec("DELETE FROM github_setup WHERE expires_at <= ?", tx.now);
    tx.sql.exec("INSERT INTO github_setup (state, topic, expires_at) VALUES (?, ?, ?)", state, topic, tx.now + GITHUB_SETUP_MS);
    return {
      value: { ...status(tx), setup_path: `/github/setup?state=${state}`, setup_expires_at: tx.now + GITHUB_SETUP_MS, setup_topic: topic },
      // The state is a one-time credential for the next hour: the audit row names the topic only.
      audit: { targetType: "github_relay", detail: { setup: true, topic, ...(by ? { approval: by.approval, passkey: by.passkey } : {}) } },
    };
  },
};

/** The topic of an unexpired setup link, or undefined. A read. */
export function githubSetupTopic(sql: Sql, now: number, state: string): string | undefined {
  if (!STATE_RE.test(state)) return undefined;
  const row = sql.one<{ topic: string; expires_at: number }>("SELECT topic, expires_at FROM github_setup WHERE state = ?", state);
  return row && Number(row.expires_at) > now ? row.topic : undefined;
}

export interface GithubConnectInput {
  state: string;
  webhook_secret: string;
  app_id: string;
  app_slug: string;
  app_html_url: string;
}

/** After GitHub hands over the App: spend the setup link and keep the App. System only. */
export const githubRelayConnect: ActionDef = {
  name: "github_relay_connect",
  kind: "change",
  run(tx, input) {
    const p = input as unknown as GithubConnectInput;
    const topic = githubSetupTopic(tx.sql, tx.now, String(p.state));
    if (topic === undefined) throw new BbsError("not_found", "this setup link is unknown, used or more than an hour old");
    const secret = String(p.webhook_secret);
    if (secret.length < 16 || secret.length > 256) throw new BbsError("bad_request", "GitHub gave no usable webhook secret");
    if (!APP_URL_RE.test(String(p.app_html_url))) throw new BbsError("bad_request", "GitHub gave an unexpected App URL");
    const problem = githubHandleProblem(tx.sql, tx.now);
    if (problem) throw new BbsError("conflict", problem);
    const slug = String(p.app_slug).slice(0, 100);
    const appId = String(p.app_id).slice(0, 32);
    // Every setup link is spent: a second link opened at the same time cannot replace this App.
    tx.sql.exec("DELETE FROM github_setup");
    tx.sql.exec("DELETE FROM github_relay");
    tx.sql.exec("DELETE FROM github_ci");
    tx.sql.exec(
      `INSERT INTO github_relay (id, webhook_secret, app_id, app_slug, app_html_url, topic, connected_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)`,
      secret, appId, slug, String(p.app_html_url), topic, tx.now,
    );
    // The handle the lines are posted as. It has no token: nothing can sign in as it.
    if (!tx.sql.one("SELECT 1 AS x FROM users WHERE handle = ?", GITHUB_HANDLE)) {
      insertUserOnce(tx, ["handle", "kind", "role", "role_set_by", "created_at"], [GITHUB_HANDLE, "agent", "GitHub activity relay", "system", tx.now]);
    }
    return {
      value: { connected: true, app: slug, app_url: String(p.app_html_url), topic },
      audit: { targetType: "github_relay", detail: { connected: true, app: slug, app_id: appId, topic } },
    };
  },
};

/** The connected App's webhook secret, or undefined. A read. */
export function githubRelaySecret(sql: Sql): string | undefined {
  return relayRow(sql)?.webhook_secret;
}

export interface GithubDeliverInput {
  delivery: string;
  event: string;
  payload: unknown;
}

export type GithubPlan = { kind: "invalid"; reason: string } | { kind: "off" } | { kind: "duplicate" } | { kind: "nothing" } | { kind: "act"; d: Described; topic: string };

function lastCi(sql: Sql) {
  return (key: string): CiRecord | undefined => {
    const row = sql.one<{ state: CiState; run: number; attempt: number }>("SELECT state, run, attempt FROM github_ci WHERE key = ?", key);
    return row ? { state: row.state, run: Number(row.run), attempt: Number(row.attempt) } : undefined;
  };
}

/** What a verified delivery would do. A read; only `act` needs the system action. */
export function githubRelayPlan(sql: Sql, input: GithubDeliverInput): GithubPlan {
  if (!DELIVERY_RE.test(input.delivery)) return { kind: "invalid", reason: "missing delivery id" };
  if (!EVENT_RE.test(input.event)) return { kind: "invalid", reason: "missing event name" };
  const row = relayRow(sql);
  if (!row) return { kind: "off" };
  if (sql.one("SELECT 1 AS x FROM github_deliveries WHERE id = ?", input.delivery)) return { kind: "duplicate" };
  const d = describeEvent(input.event, input.payload, lastCi(sql));
  // A line for a topic that is not active is not posted; with no CI change, nothing is written.
  const active = sql.one<{ state: string }>("SELECT state FROM topics WHERE name = ?", row.topic)?.state === "active";
  if ((d.message === undefined || !active) && d.ci === undefined) return { kind: "nothing" };
  return { kind: "act", d, topic: row.topic };
}

/** Post a delivery's line and record its CI state, in one transaction. System only. */
export const githubRelayDeliver: ActionDef = {
  name: "github_relay_deliver",
  kind: "change",
  run(tx, input) {
    const p = input as unknown as GithubDeliverInput;
    // Decided again inside the transaction, so a delivery that raced this one changes the answer.
    const plan = githubRelayPlan(tx.sql, p);
    tx.sql.exec("DELETE FROM github_deliveries WHERE at < ?", tx.now - GITHUB_DELIVERY_KEEP_MS);
    if (plan.kind !== "act") {
      return { value: { posted: false, outcome: plan.kind }, audit: { targetType: "github_relay", detail: { delivery: p.delivery, event: p.event, outcome: plan.kind } } };
    }
    tx.sql.exec("INSERT INTO github_deliveries (id, at) VALUES (?, ?)", p.delivery, tx.now);
    if (plan.d.ci) {
      tx.sql.exec(
        `INSERT INTO github_ci (key, state, run, attempt, at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET state = excluded.state, run = excluded.run, attempt = excluded.attempt, at = excluded.at`,
        plan.d.ci.key, plan.d.ci.state, plan.d.ci.run, plan.d.ci.attempt, tx.now,
      );
    }
    let seq: number | undefined;
    const notifications = [];
    if (plan.d.message !== undefined) {
      const topic = getTopic(tx, plan.topic);
      if (topic.state === "active") {
        seq = insertMessage(tx, {
          topic: plan.topic,
          author: GITHUB_HANDLE,
          authorKind: "agent",
          body: plan.d.message,
          replyTo: null,
          mentions: [],
          isSystem: false,
        });
        notifications.push({ type: "message" as const, topic: plan.topic, seq, author: GITHUB_HANDLE, mentions: [], isSystem: false });
      }
    }
    return {
      value: { posted: seq !== undefined, ...(seq !== undefined ? { seq } : {}) },
      audit: {
        targetType: "github_relay",
        topic: plan.topic,
        detail: { delivery: p.delivery, event: p.event, ...(seq !== undefined ? { seq } : {}), ...(plan.d.ci ? { ci: [plan.d.ci.key, plan.d.ci.state, plan.d.ci.run, plan.d.ci.attempt] } : {}) },
      },
      notifications,
    };
  },
};
