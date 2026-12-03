// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The Worker and Durable Object shell around `Relay` (relay.ts). One object,
 * so the webhook secret, delivery ids and CI states share one single-threaded
 * SQLite store.
 *
 * Routes: POST /github/webhook (GitHub), GET /github/setup and
 * GET /github/callback (the one-time App setup), GET /health. Everything else
 * is 404. Typed against small structural interfaces rather than the Workers
 * types, like the receiver's shell, so it is testable under Node. Deployed by
 * `npm run github-relay` with ../wrangler.jsonc.
 */

import type { Row, Sql, SqlValue } from "@bbs-5000/core";
import { DEFAULT_TOPIC, POST_TIMEOUT_MS, Relay, type Answer, type RelayConfig } from "./relay.ts";

/** GitHub caps a webhook payload at 25 MB; the events posted here are far smaller. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface RelayEnv {
  BBS_API_URL?: string;
  BBS_GITHUB_TOKEN?: string;
  BBS_GITHUB_TOPIC?: string;
  BBS_GITHUB_SETUP_KEY?: string;
  BBS_GITHUB_APP_NAME?: string;
  RELAY: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}

type DoSqlValue = ArrayBuffer | string | number | null;

export interface RelayStorageLike {
  sql: { exec(query: string, ...bindings: DoSqlValue[]): { toArray(): Record<string, unknown>[] } };
  transactionSync<T>(closure: () => T): T;
}

export interface RelayStateLike {
  storage: RelayStorageLike;
}

function toBinding(v: SqlValue): DoSqlValue {
  if (typeof v === "bigint") return Number(v);
  if (v instanceof Uint8Array) return v.slice().buffer as ArrayBuffer;
  return v;
}

class RelayDoSql implements Sql {
  readonly #s: RelayStorageLike;
  constructor(storage: RelayStorageLike) {
    this.#s = storage;
  }
  #run(sql: string, params: SqlValue[]): Record<string, unknown>[] {
    return this.#s.sql.exec(sql, ...params.map(toBinding)).toArray();
  }
  exec(sql: string, ...params: SqlValue[]): void {
    this.#run(sql, params);
  }
  one<T = Row>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.#run(sql, params)[0] as T | undefined;
  }
  all<T = Row>(sql: string, ...params: SqlValue[]): T[] {
    return this.#run(sql, params) as T[];
  }
  transaction<T>(fn: () => T): T {
    return this.#s.transactionSync(fn);
  }
}

function respond(a: Answer): Response {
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

async function readBody(request: Request): Promise<Uint8Array | undefined> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function relayConfig(env: RelayEnv): RelayConfig {
  return {
    // Missing until the deploy's `secret bulk` lands; the relay answers 503 then.
    apiUrl: (env.BBS_API_URL ?? "").replace(/\/+$/, ""),
    boardToken: env.BBS_GITHUB_TOKEN ?? "",
    topic: env.BBS_GITHUB_TOPIC || DEFAULT_TOPIC,
    setupKey: env.BBS_GITHUB_SETUP_KEY ?? "",
    appName: env.BBS_GITHUB_APP_NAME || "BBS-5000 activity",
  };
}

export class RelayObject {
  readonly #relay: Relay;

  constructor(state: RelayStateLike, env: RelayEnv, fetcher: typeof fetch = fetch) {
    this.#relay = new Relay({
      sql: new RelayDoSql(state.storage),
      config: relayConfig(env),
      now: () => Date.now(),
      fetch: (url, init) => fetcher(url, { ...init, signal: AbortSignal.timeout(POST_TIMEOUT_MS) }),
      randomHex,
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const origin = `https://${url.host}`;
    if (url.pathname === "/health") return respond(this.#relay.health());
    if (url.pathname === "/github/setup") return respond(await this.#relay.setup(url.searchParams.get("key"), origin));
    if (url.pathname === "/github/callback") {
      return respond(await this.#relay.callback(url.searchParams.get("code"), url.searchParams.get("state")));
    }
    const body = await readBody(request);
    if (!body) return respond({ status: 413, body: { error: "body too large" } });
    return respond(await this.#relay.webhook(request.headers, body));
  }
}

const ROUTES: Record<string, string> = {
  "/health": "GET",
  "/github/setup": "GET",
  "/github/callback": "GET",
  "/github/webhook": "POST",
};

export default {
  async fetch(request: Request, env: RelayEnv): Promise<Response> {
    const url = new URL(request.url);
    const method = ROUTES[url.pathname];
    if (method === undefined) return respond({ status: 404, body: { error: "not found" } });
    if (request.method !== method) return respond({ status: 405, body: { error: `${method} required` } });
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (!Number.isFinite(declared) || declared > MAX_BODY_BYTES) return respond({ status: 413, body: { error: "body too large" } });
    return env.RELAY.get(env.RELAY.idFromName("relay")).fetch(request);
  },
};
