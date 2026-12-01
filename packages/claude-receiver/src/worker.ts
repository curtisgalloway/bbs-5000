// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The Worker and Durable Object shell around `Receiver`. One Durable Object
 * per handle (one cloud owner per handle), so each handle's attempts share a
 * single-threaded SQLite store.
 *
 * Routes: POST /v1/start (signed by the board). Everything else is 404.
 *
 * Typed against small structural interfaces rather than the Workers types,
 * like the board's `DoSql`, so the shell is testable under Node. Not deployed
 * yet; a wrangler config comes with live activation.
 */

import type { Row, Sql, SqlValue } from "@bbs-5000/core";
import { AnthropicSessionProvider } from "./anthropic-provider.ts";
import { parseHandles } from "./config.ts";
import { Receiver } from "./receiver.ts";
import { HEADERS } from "./signature.ts";
import { HANDLE_PATTERN } from "./start-request.ts";
import { HttpStatusReporter, noStatusReporter } from "./status-reporter.ts";

export const MAX_BODY_BYTES = 4096;

export interface ReceiverEnv {
  ANTHROPIC_API_KEY: string;
  BBS_RECEIVER_START_SECRET: string;
  BBS_RECEIVER_STATUS_SECRET?: string;
  BBS_RECEIVER_STATUS_URL?: string;
  BBS_RECEIVER_HANDLES?: string;
  RECEIVER: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}

type DoSqlValue = ArrayBuffer | string | number | null;

export interface ReceiverStorageLike {
  sql: { exec(query: string, ...bindings: DoSqlValue[]): { toArray(): Record<string, unknown>[] } };
  transactionSync<T>(closure: () => T): T;
  setAlarm(scheduledTime: number): Promise<void>;
}

export interface ReceiverStateLike {
  storage: ReceiverStorageLike;
  waitUntil(promise: Promise<unknown>): void;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
}

function toBinding(v: SqlValue): DoSqlValue {
  if (typeof v === "bigint") return Number(v);
  if (v instanceof Uint8Array) return v.slice().buffer as ArrayBuffer;
  return v;
}

/** `Sql` over Durable Object SQLite (same approach as the board's DoSql). */
export class ReceiverDoSql implements Sql {
  readonly #s: ReceiverStorageLike;
  constructor(storage: ReceiverStorageLike) {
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

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return "exe_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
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
  } finally { reader.releaseLock(); }
  const body = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) { body.set(chunk, at); at += chunk.byteLength; }
  return body;
}

export class ReceiverObject {
  readonly #receiver: Receiver;
  readonly #state: ReceiverStateLike;

  constructor(state: ReceiverStateLike, env: ReceiverEnv) {
    this.#state = state;
    const now = () => Date.now();
    const reporter =
      env.BBS_RECEIVER_STATUS_URL && env.BBS_RECEIVER_STATUS_SECRET
        ? new HttpStatusReporter({
            url: env.BBS_RECEIVER_STATUS_URL,
            secret: env.BBS_RECEIVER_STATUS_SECRET,
            fetch: (url, init) => fetch(url, init),
            now,
          })
        : noStatusReporter;
    this.#receiver = new Receiver({
      sql: new ReceiverDoSql(state.storage),
      provider: new AnthropicSessionProvider({ apiKey: env.ANTHROPIC_API_KEY }),
      reporter,
      handles: parseHandles(env.BBS_RECEIVER_HANDLES),
      startSecret: env.BBS_RECEIVER_START_SECRET,
      now,
      newExecutionId: randomId,
      // Durable Object output gates hold responses until this write lands.
      setAlarm: (at) => state.storage.setAlarm(at),
    });
    // A fresh instance means any CREATING row belongs to a dead one. recover()
    // awaits only alarm persistence; lookups and reports run from the alarm
    // it arms, outside the initialization gate.
    void state.blockConcurrencyWhile(async () => this.#receiver.recover());
  }

  async fetch(request: Request): Promise<Response> {
    const body = await readBody(request);
    if (!body) return json(413, { error: "body too large" });
    const out = await this.#receiver.handleStart(request.headers, body);
    // The create keeps running after the response; see StartOutcome.work.
    if (out.work) this.#state.waitUntil(out.work);
    return json(out.status, out.body);
  }

  async alarm(): Promise<void> {
    await this.#receiver.tick();
  }
}

export default {
  async fetch(request: Request, env: ReceiverEnv): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/v1/start") {
      return json(404, { error: "not found" });
    }
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (!Number.isFinite(declared) || declared > MAX_BODY_BYTES) {
      return json(413, { error: "body too large" });
    }
    const handle = request.headers.get(HEADERS.handle);
    if (!handle || !HANDLE_PATTERN.test(handle)) return json(401, { error: "unauthorized: missing" });
    // Only configured handles get an object, so unsigned requests cannot
    // create objects or storage. The object verifies the signature.
    if (!Object.hasOwn(parseHandles(env.BBS_RECEIVER_HANDLES), handle)) {
      return json(404, { error: "handle not configured" });
    }
    const stub = env.RECEIVER.get(env.RECEIVER.idFromName(handle));
    return stub.fetch(request);
  },
};
