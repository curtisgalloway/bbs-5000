// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The relay's logic over a small SQLite store, free of Workers types so it
 * runs under Node in tests.
 *
 * Setup, once: the operator opens `/github/setup?key=<setup key>`, which posts
 * a GitHub App manifest to GitHub; the operator clicks Create, GitHub sends
 * the browser back to `/github/callback` with a one-time code, and the relay
 * exchanges it for the App's webhook secret, keeps that secret (and the App's
 * id, slug and page), and sends the browser on to install the App. The App's
 * private key and client secret come back in the same answer and are thrown
 * away: the relay never calls GitHub as the App. Rotating the setup key (a new
 * BBS_GITHUB_SETUP_KEY) opens setup again; until then it answers 409.
 *
 * Then, per delivery: check the signature, drop a delivery id already handled,
 * describe the event (events.ts), claim the delivery and record the CI state
 * (before any await, so concurrent deliveries see them), and post the line to
 * the board as the relay's agent handle. A refused post undoes the claim and
 * answers 502, so GitHub shows the delivery as failed and it can be
 * redelivered from the App's settings.
 */

import type { Sql } from "@bbs-5000/core";
import { describe, type CiRecord, type CiState } from "./events.ts";
import { sha256Hex, SIGNATURE_HEADER, verifyGithubSignature } from "./signature.ts";

export const DELIVERY_KEEP_MS = 7 * 24 * 3600 * 1000;
export const SETUP_STATE_MS = 3600 * 1000;
export const POST_TIMEOUT_MS = 10_000;
export const DEFAULT_TOPIC = "github-activity";

export interface RelayConfig {
  /** The board's API origin, e.g. https://api.example.com. */
  apiUrl: string;
  /** The relay's own board token (an agent handle). */
  boardToken: string;
  topic: string;
  /** Opens setup; empty means setup is closed. */
  setupKey: string;
  /** The GitHub App's name; must be unique on GitHub. */
  appName: string;
}

export interface FetchResponse {
  status: number;
  json(): Promise<unknown>;
}

export interface RelayDeps {
  sql: Sql;
  config: RelayConfig;
  now(): number;
  fetch(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<FetchResponse>;
  randomHex(bytes: number): string;
}

export interface Answer {
  status: number;
  /** JSON body, or HTML when `html` is set. */
  body?: Record<string, unknown>;
  html?: string;
  location?: string;
}

interface HeaderBag {
  get(name: string): string | null;
}

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS setup_states (state TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS ci (key TEXT PRIMARY KEY, state TEXT NOT NULL, run INTEGER NOT NULL, at INTEGER NOT NULL)",
];

const DELIVERY_RE = /^[0-9A-Za-z-]{1,64}$/;
const CODE_RE = /^[0-9A-Za-z_-]{1,200}$/;
const STATE_RE = /^[0-9a-f]{64}$/;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(title: string, text: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title><body style="font-family:system-ui;max-width:40em;margin:2em auto;padding:0 1em"><h1>${esc(title)}</h1><p>${esc(text)}</p></body>`;
}

export class Relay {
  readonly #d: RelayDeps;

  constructor(deps: RelayDeps) {
    this.#d = deps;
    for (const s of SCHEMA) deps.sql.exec(s);
  }

  #get(k: string): string | undefined {
    return this.#d.sql.one<{ v: string }>("SELECT v FROM config WHERE k = ?", k)?.v;
  }

  configured(): boolean {
    return this.#get("webhook_secret") !== undefined;
  }

  health(): Answer {
    return { status: 200, body: { ok: true, configured: this.configured() } };
  }

  // ---- setup ----

  async setup(key: string | null, origin: string): Promise<Answer> {
    const want = this.#d.config.setupKey;
    if (!want) return { status: 404, body: { error: "not found" } };
    const wantHash = await sha256Hex(want);
    if (key === null || (await sha256Hex(key)) !== wantHash) {
      return { status: 403, html: page("Wrong setup link", "This setup link is not valid. Ask for a new one.") };
    }
    if (this.configured() && this.#get("setup_key_hash") === wantHash) {
      return { status: 409, html: page("Already set up", `The GitHub App ${this.#get("app_slug") ?? ""} is already connected. To set it up again, rotate the setup key.`) };
    }
    const now = this.#d.now();
    const state = this.#d.randomHex(32);
    this.#d.sql.transaction(() => {
      this.#d.sql.exec("DELETE FROM setup_states WHERE expires_at <= ?", now);
      this.#d.sql.exec("INSERT INTO setup_states (state, expires_at) VALUES (?, ?)", state, now + SETUP_STATE_MS);
    });
    const manifest = {
      name: this.#d.config.appName,
      url: origin,
      description: "Posts pull requests, issues, releases and default-branch CI failures to a BBS-5000 board topic.",
      hook_attributes: { url: `${origin}/github/webhook`, active: true },
      redirect_url: `${origin}/github/callback`,
      public: false,
      default_permissions: { metadata: "read", pull_requests: "read", issues: "read", contents: "read", actions: "read" },
      default_events: ["pull_request", "issues", "release", "workflow_run"],
    };
    const action = `https://github.com/settings/apps/new?state=${state}`;
    const html =
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Create the GitHub App</title>` +
      `<body style="font-family:system-ui;max-width:40em;margin:2em auto;padding:0 1em"><h1>Create the GitHub App</h1>` +
      `<p>GitHub will show the App <b>${esc(manifest.name)}</b>. Click <b>Create GitHub App</b> there, then install it on <b>All repositories</b>.</p>` +
      `<form method="post" action="${esc(action)}"><input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest))}">` +
      `<button type="submit">Continue to GitHub</button></form></body>`;
    return { status: 200, html };
  }

  async callback(code: string | null, state: string | null): Promise<Answer> {
    if (!this.#d.config.setupKey) return { status: 404, body: { error: "not found" } };
    if (code === null || state === null || !CODE_RE.test(code) || !STATE_RE.test(state)) {
      return { status: 400, html: page("Setup failed", "The link from GitHub is missing its code. Start again from the setup link.") };
    }
    const now = this.#d.now();
    const row = this.#d.sql.one<{ expires_at: number }>("SELECT expires_at FROM setup_states WHERE state = ?", state);
    this.#d.sql.exec("DELETE FROM setup_states WHERE state = ?", state);
    if (!row || Number(row.expires_at) <= now) {
      return { status: 403, html: page("Setup expired", "This setup attempt is unknown or more than an hour old. Start again from the setup link.") };
    }
    const res = await this.#d.fetch(`https://api.github.com/app-manifests/${code}/conversions`, {
      method: "POST",
      headers: { accept: "application/vnd.github+json", "user-agent": "bbs-5000-github-relay", "x-github-api-version": "2022-11-28" },
    });
    const body = res.status === 201 ? ((await res.json().catch(() => ({}))) as Record<string, unknown>) : {};
    const secret = typeof body["webhook_secret"] === "string" ? body["webhook_secret"] : "";
    const htmlUrl = typeof body["html_url"] === "string" ? body["html_url"] : "";
    if (!secret || !/^https:\/\/github\.com\/apps\/[A-Za-z0-9_-]+$/.test(htmlUrl)) {
      return { status: 502, html: page("Setup failed", `GitHub did not hand over the App (status ${res.status}). Start again from the setup link.`) };
    }
    const wantHash = await sha256Hex(this.#d.config.setupKey);
    this.#d.sql.transaction(() => {
      const set = (k: string, v: string) => this.#d.sql.exec("INSERT INTO config (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
      set("webhook_secret", secret);
      set("app_id", String(body["id"] ?? ""));
      set("app_slug", String(body["slug"] ?? ""));
      set("app_html_url", htmlUrl);
      set("setup_key_hash", wantHash);
      this.#d.sql.exec("DELETE FROM setup_states");
    });
    return { status: 302, location: `${htmlUrl}/installations/new` };
  }

  // ---- deliveries ----

  async webhook(headers: HeaderBag, body: Uint8Array): Promise<Answer> {
    const secret = this.#get("webhook_secret");
    if (!secret || !this.#d.config.apiUrl || !this.#d.config.boardToken) return { status: 503, body: { error: "not set up" } };
    if (!(await verifyGithubSignature(secret, headers.get(SIGNATURE_HEADER), body))) {
      return { status: 401, body: { error: "bad signature" } };
    }
    const event = headers.get("x-github-event") ?? "";
    const delivery = headers.get("x-github-delivery") ?? "";
    if (!DELIVERY_RE.test(delivery)) return { status: 400, body: { error: "missing delivery id" } };
    if (event === "ping") return { status: 200, body: { pong: true } };
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return { status: 400, body: { error: "invalid JSON" } };
    }
    // Claim the delivery and record the CI state before the post's await: a
    // Durable Object takes other requests while a fetch is pending, so a
    // redelivery or a second run of the same workflow must already see them.
    // A refused post undoes both.
    const sql = this.#d.sql;
    const now = this.#d.now();
    const claimed = sql.transaction(() => {
      if (sql.one("SELECT 1 AS x FROM deliveries WHERE id = ?", delivery)) return undefined;
      sql.exec("DELETE FROM deliveries WHERE at < ?", now - DELIVERY_KEEP_MS);
      const d = describe(event, payload, (key) => {
        const row = sql.one<{ state: CiState; run: number }>("SELECT state, run FROM ci WHERE key = ?", key);
        return row ? ({ state: row.state, run: Number(row.run) } satisfies CiRecord) : undefined;
      });
      sql.exec("INSERT INTO deliveries (id, at) VALUES (?, ?)", delivery, now);
      let prior: { state: string; run: number; at: number } | undefined;
      if (d.ci) {
        prior = sql.one<{ state: string; run: number; at: number }>("SELECT state, run, at FROM ci WHERE key = ?", d.ci.key);
        sql.exec(
          "INSERT INTO ci (key, state, run, at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET state = excluded.state, run = excluded.run, at = excluded.at",
          d.ci.key,
          d.ci.state,
          d.ci.run,
          now,
        );
      }
      return { d, prior };
    });
    if (!claimed) return { status: 200, body: { duplicate: true } };
    const { d, prior } = claimed;
    if (d.message === undefined) return { status: 200, body: { posted: false } };
    const posted = await this.#post(d.message);
    if (posted.ok) return { status: 200, body: { posted: true } };
    sql.transaction(() => {
      sql.exec("DELETE FROM deliveries WHERE id = ?", delivery);
      if (d.ci) {
        // Undo only if no later delivery has moved this workflow on.
        const cur = sql.one<{ run: number }>("SELECT run FROM ci WHERE key = ?", d.ci.key);
        if (cur && Number(cur.run) === d.ci.run) {
          if (prior) sql.exec("UPDATE ci SET state = ?, run = ?, at = ? WHERE key = ?", prior.state, prior.run, prior.at, d.ci.key);
          else sql.exec("DELETE FROM ci WHERE key = ?", d.ci.key);
        }
      }
    });
    return { status: 502, body: { error: `board refused the post (${posted.status})` } };
  }

  async #post(body: string): Promise<{ ok: boolean; status: number }> {
    const c = this.#d.config;
    try {
      const res = await this.#d.fetch(`${c.apiUrl}/api/bbs_post`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${c.boardToken}` },
        body: JSON.stringify({ topic: c.topic, body }),
      });
      return { ok: res.status >= 200 && res.status < 300, status: res.status };
    } catch {
      return { ok: false, status: 0 };
    }
  }
}
