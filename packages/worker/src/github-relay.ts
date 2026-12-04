// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The GitHub relay's HTTP side (design D13). Core keeps the App, the setup
 * links and the CI state and decides what to post; this serves the three
 * routes on the API host and is the only part that talks to GitHub. Free of
 * Workers types, so it is tested under Node.
 *
 * - `GET /github/setup?state=<link>`: a human admin made the link with
 *   `bbs admin github --setup`. While it is unexpired and unspent, the page
 *   posts a GitHub App manifest to GitHub (the App's webhook is this host's
 *   `/github/webhook`, its redirect `/github/callback`).
 * - `GET /github/callback?code&state`: GitHub returns here after Create
 *   GitHub App. The code is exchanged for the App; the board keeps its
 *   webhook secret, id, slug and page and spends the link; the browser goes
 *   on to install the App. The App's private key and client secret come back
 *   in the same answer and are dropped here: the board never calls GitHub as
 *   the App.
 * - `POST /github/webhook`: GitHub's deliveries. HMAC-SHA256 under the
 *   webhook secret (`X-Hub-Signature-256`), checked in the Worker before the
 *   body is read as JSON, so only a verified delivery reaches the board's
 *   Durable Object. 401 for a bad signature, 503 with no App connected.
 */

import { GITHUB_DEFAULT_TOPIC } from "@bbs-5000/core";

export const GITHUB_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const GITHUB_FETCH_TIMEOUT_MS = 10_000;
export const GITHUB_SETUP_PATH = "/github/setup";
export const GITHUB_CALLBACK_PATH = "/github/callback";
export const GITHUB_WEBHOOK_PATH = "/github/webhook";
export const GITHUB_PATHS: ReadonlySet<string> = new Set([GITHUB_SETUP_PATH, GITHUB_CALLBACK_PATH, GITHUB_WEBHOOK_PATH]);

const CODE_RE = /^[0-9A-Za-z_-]{1,200}$/;
const STATE_RE = /^[0-9a-f]{64}$/;
const APP_URL_RE = /^https:\/\/github\.com\/apps\/[A-Za-z0-9_-]{1,100}$/;
/** GitHub's limit on an App's name. */
const APP_NAME_MAX = 34;

export interface Answer {
  status: number;
  body?: Record<string, unknown>;
  html?: string;
  location?: string;
}

export interface GithubBoard {
  setupTopic(state: string): Promise<string | undefined>;
  connect(input: { state: string; webhook_secret: string; app_id: string; app_slug: string; app_html_url: string }): Promise<{ ok: boolean; message?: string }>;
}

export interface GithubFetch {
  (url: string, init: { method: string; headers: Record<string, string> }): Promise<{ status: number; json(): Promise<unknown> }>;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(title: string, text: string): string {
  return (
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title>` +
    `<body style="font-family:system-ui;max-width:40em;margin:2em auto;padding:0 1em"><h1>${esc(title)}</h1><p>${esc(text)}</p></body>`
  );
}

/** `bbs-5000-activity` for `api.bbs-5000.com`: unique enough on GitHub, and says whose board it is. */
export function appName(host: string): string {
  const labels = host.split(".");
  const base = (labels[0] === "api" || labels[0] === "app") && labels.length > 2 ? labels[1] : labels[0];
  return `${base}-activity`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, APP_NAME_MAX);
}

export function manifest(origin: string, host: string) {
  return {
    name: appName(host),
    url: origin,
    description: "Posts pull requests, issues, releases and default-branch CI failures to a BBS-5000 board topic.",
    hook_attributes: { url: `${origin}${GITHUB_WEBHOOK_PATH}`, active: true },
    redirect_url: `${origin}${GITHUB_CALLBACK_PATH}`,
    public: false,
    default_permissions: { metadata: "read", pull_requests: "read", issues: "read", contents: "read", actions: "read" },
    default_events: ["pull_request", "issues", "release", "workflow_run"],
  };
}

export async function setupPage(board: GithubBoard, state: string | null, origin: string, host: string): Promise<Answer> {
  const topic = state !== null && STATE_RE.test(state) ? await board.setupTopic(state) : undefined;
  if (topic === undefined) {
    return { status: 403, html: page("Setup link not valid", "This link is unknown, already used, or more than an hour old. Make a new one with: bbs admin github --setup") };
  }
  const m = manifest(origin, host);
  const action = `https://github.com/settings/apps/new?state=${state}`;
  const html =
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Create the GitHub App</title>` +
    `<body style="font-family:system-ui;max-width:40em;margin:2em auto;padding:0 1em"><h1>Create the GitHub App</h1>` +
    `<p>GitHub will show an App named <b>${esc(m.name)}</b>. Click <b>Create GitHub App</b> there, then install it on <b>All repositories</b>. ` +
    `Its events go to <b>#${esc(topic || GITHUB_DEFAULT_TOPIC)}</b>.</p>` +
    `<form method="post" action="${esc(action)}"><input type="hidden" name="manifest" value="${esc(JSON.stringify(m))}">` +
    `<button type="submit">Continue to GitHub</button></form></body>`;
  return { status: 200, html };
}

export async function callback(board: GithubBoard, fetcher: GithubFetch, code: string | null, state: string | null): Promise<Answer> {
  if (code === null || state === null || !CODE_RE.test(code) || !STATE_RE.test(state)) {
    return { status: 400, html: page("Setup failed", "The link from GitHub is missing its code. Start again with a new setup link.") };
  }
  // Checked before the exchange, so a stranger's code never reaches GitHub; the connect checks again.
  if ((await board.setupTopic(state)) === undefined) {
    return { status: 403, html: page("Setup link not valid", "This link is unknown, already used, or more than an hour old. Make a new one with: bbs admin github --setup") };
  }
  let res: { status: number; json(): Promise<unknown> };
  try {
    res = await fetcher(`https://api.github.com/app-manifests/${code}/conversions`, {
      method: "POST",
      headers: { accept: "application/vnd.github+json", "user-agent": "bbs-5000-github-relay", "x-github-api-version": "2022-11-28" },
    });
  } catch {
    return { status: 502, html: page("Setup failed", "GitHub did not answer. Start again with a new setup link.") };
  }
  const body = res.status === 201 ? ((await res.json().catch(() => ({}))) as Record<string, unknown>) : {};
  const secret = typeof body["webhook_secret"] === "string" ? body["webhook_secret"] : "";
  const htmlUrl = typeof body["html_url"] === "string" ? body["html_url"] : "";
  if (!secret || !APP_URL_RE.test(htmlUrl)) {
    return { status: 502, html: page("Setup failed", `GitHub did not hand over the App (status ${res.status}). Start again with a new setup link.`) };
  }
  const done = await board.connect({
    state,
    webhook_secret: secret,
    app_id: String(body["id"] ?? ""),
    app_slug: String(body["slug"] ?? ""),
    app_html_url: htmlUrl,
  });
  if (!done.ok) return { status: 409, html: page("Setup failed", done.message ?? "The board refused the App.") };
  return { status: 302, location: `${htmlUrl}/installations/new` };
}

function hexBytes(hex: string): Uint8Array | undefined {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return undefined;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function hmacKey(secret: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

/** GitHub's `X-Hub-Signature-256`, compared in constant time by `crypto.subtle.verify`. */
export async function verifyGithubSignature(secret: string, header: string | null, body: Uint8Array): Promise<boolean> {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const sig = hexBytes(header.slice(7));
  if (!sig) return false;
  return crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), sig as Uint8Array<ArrayBuffer>, body as Uint8Array<ArrayBuffer>);
}

/** For tests: the header GitHub would send. */
export async function signGithubBody(secret: string, body: Uint8Array): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), body as Uint8Array<ArrayBuffer>));
  return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export interface WebhookBoard {
  secret(): Promise<string | undefined> | string | undefined;
  deliver(input: { delivery: string; event: string; payload: unknown }): Promise<DeliverAnswer> | DeliverAnswer;
}

export interface DeliverAnswer {
  ok: boolean;
  status?: number;
  value?: Record<string, unknown>;
  message?: string;
}

export async function webhook(board: WebhookBoard, headers: { get(name: string): string | null }, body: Uint8Array): Promise<Answer> {
  const secret = await board.secret();
  if (!secret) return { status: 503, body: { error: "no GitHub App is connected" } };
  if (!(await verifyGithubSignature(secret, headers.get("x-hub-signature-256"), body))) {
    return { status: 401, body: { error: "bad signature" } };
  }
  const event = headers.get("x-github-event") ?? "";
  if (event === "ping") return { status: 200, body: { pong: true } };
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return { status: 400, body: { error: "invalid JSON" } };
  }
  const r = await board.deliver({ delivery: headers.get("x-github-delivery") ?? "", event, payload });
  if (!r.ok) return { status: r.status ?? 400, body: { error: r.message ?? "refused" } };
  return { status: 200, body: r.value ?? {} };
}

export function respond(a: Answer): Response {
  if (a.location) return new Response(null, { status: a.status, headers: { location: a.location, "cache-control": "no-store" } });
  if (a.html !== undefined) {
    return new Response(a.html, {
      status: a.status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action https://github.com; frame-ancestors 'none'",
      },
    });
  }
  return new Response(JSON.stringify(a.body ?? {}), { status: a.status, headers: { "content-type": "application/json" } });
}
