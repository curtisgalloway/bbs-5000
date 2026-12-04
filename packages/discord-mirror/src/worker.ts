// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The Worker and Durable Object shell around `Mirror` (mirror.ts). The cron
 * trigger calls the one object, which keeps cursors and forum posts in a
 * single-threaded SQLite store. The Worker serves no HTTP routes: every
 * request gets 404, so it has nothing to attack and needs no hostname.
 * Typed against small structural interfaces rather than the Workers types,
 * like the GitHub relay's shell, so it is testable under Node. Deployed by
 * `npm run discord-mirror` with ../wrangler.jsonc.
 */

import type { Row, Sql, SqlValue } from "@bbs-5000/core";
import { isWebhookUrl } from "./format.ts";
import { DEFAULT_MAX_POSTS, FETCH_TIMEOUT_MS, Mirror, type MirrorConfig } from "./mirror.ts";

export interface MirrorEnv {
  BBS_API_URL?: string;
  BBS_DISCORD_TOKEN?: string;
  BBS_DISCORD_WEBHOOK?: string;
  /** "forum" (default) or "channel". */
  BBS_DISCORD_MODE?: string;
  /** Comma-separated topics never mirrored. */
  BBS_DISCORD_SKIP?: string;
  /** "1" to mirror the board's system messages too. */
  BBS_DISCORD_SYSTEM?: string;
  MIRROR: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}

type DoSqlValue = ArrayBuffer | string | number | null;

export interface MirrorStorageLike {
  sql: { exec(query: string, ...bindings: DoSqlValue[]): { toArray(): Record<string, unknown>[] } };
  transactionSync<T>(closure: () => T): T;
}

export interface MirrorStateLike {
  storage: MirrorStorageLike;
}

function toBinding(v: SqlValue): DoSqlValue {
  if (typeof v === "bigint") return Number(v);
  if (v instanceof Uint8Array) return v.slice().buffer as ArrayBuffer;
  return v;
}

class MirrorDoSql implements Sql {
  readonly #s: MirrorStorageLike;
  constructor(storage: MirrorStorageLike) {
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

export function mirrorConfig(env: MirrorEnv): MirrorConfig {
  const webhook = (env.BBS_DISCORD_WEBHOOK ?? "").trim();
  return {
    // Missing until the deploy's `secret bulk` lands; the mirror does nothing then.
    apiUrl: (env.BBS_API_URL ?? "").replace(/\/+$/, ""),
    boardToken: env.BBS_DISCORD_TOKEN ?? "",
    // Only a Discord webhook URL: the mirror never sends board text anywhere else.
    webhookUrl: isWebhookUrl(webhook) ? webhook : "",
    mode: env.BBS_DISCORD_MODE === "channel" ? "channel" : "forum",
    skipTopics: new Set((env.BBS_DISCORD_SKIP ?? "").split(",").map((s) => s.trim().replace(/^#/, "")).filter(Boolean)),
    includeSystem: env.BBS_DISCORD_SYSTEM === "1",
    maxPostsPerRun: DEFAULT_MAX_POSTS,
  };
}

export class MirrorObject {
  readonly #mirror: Mirror;

  constructor(state: MirrorStateLike, env: MirrorEnv, fetcher: typeof fetch = fetch) {
    this.#mirror = new Mirror({
      sql: new MirrorDoSql(state.storage),
      config: mirrorConfig(env),
      now: () => Date.now(),
      fetch: (url, init) => fetcher(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
      sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
      log: (line) => console.log(line),
    });
  }

  /** Only the cron handler below reaches this; the Worker routes no requests here. */
  async fetch(_request: Request): Promise<Response> {
    const result = await this.#mirror.run();
    if (result.status !== "done" || result.posted > 0 || result.skipped > 0) {
      console.log(`discord-mirror: ${JSON.stringify(result)}`);
    }
    return new Response(JSON.stringify(result), { headers: { "content-type": "application/json" } });
  }
}

export default {
  async fetch(): Promise<Response> {
    return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
  },
  async scheduled(_controller: unknown, env: MirrorEnv): Promise<void> {
    await env.MIRROR.get(env.MIRROR.idFromName("mirror")).fetch(new Request("https://mirror.internal/run", { method: "POST" }));
  },
};
