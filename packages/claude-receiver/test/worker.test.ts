// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// The Worker and Durable Object shell, with a node:sqlite stand-in for the
// object's storage. No request here reaches the provider.

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import worker, { MAX_BODY_BYTES, ReceiverObject, type ReceiverEnv, type ReceiverStateLike } from "../src/worker.ts";
import { startBody } from "./helpers.ts";

function fakeState(db = new DatabaseSync(":memory:")): ReceiverStateLike & { alarms: number[]; db: DatabaseSync } {
  const alarms: number[] = [];
  return {
    db,
    alarms,
    storage: {
      sql: {
        exec: (query, ...bindings) => {
          const stmt = db.prepare(query);
          const args = bindings as (string | number | null)[];
          const rows = /^\s*(SELECT|WITH)/i.test(query) ? stmt.all(...args) : (stmt.run(...args), []);
          return { toArray: () => rows as Record<string, unknown>[] };
        },
      },
      transactionSync: <T>(fn: () => T): T => {
        db.exec("BEGIN");
        try {
          const out = fn();
          db.exec("COMMIT");
          return out;
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      },
      setAlarm: async (at: number) => {
        alarms.push(at);
      },
    },
    waitUntil: () => {},
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
  };
}

const HANDLES = JSON.stringify({
  coordinator: { agent: "agent_x", environment_id: "env_x", vault_ids: ["vlt_x"] },
});

function env(forwarded: string[] = []): ReceiverEnv {
  return {
    ANTHROPIC_API_KEY: "unused",
    BBS_RECEIVER_START_SECRET: "start-secret",
    BBS_RECEIVER_HANDLES: HANDLES,
    RECEIVER: {
      idFromName: (name) => name,
      get: (id) => ({
        fetch: async () => {
          forwarded.push(String(id));
          return new Response("{}", { status: 202 });
        },
      }),
    },
  };
}

function post(path: string, headers: Record<string, string>, body: string | Uint8Array = "{}"): Request {
  return new Request(`https://receiver.example.com${path}`, { method: "POST", headers, body });
}

describe("Worker routing", () => {
  it("routes a configured handle to its object", async () => {
    const forwarded: string[] = [];
    const res = await worker.fetch(post("/v1/start", { "bbs-handle": "coordinator" }), env(forwarded));
    expect(res.status).toBe(202);
    expect(forwarded).toEqual(["coordinator"]);
  });

  it("creates no object for unknown handles, other paths or oversized bodies", async () => {
    const forwarded: string[] = [];
    const e = env(forwarded);
    expect((await worker.fetch(post("/v1/start", { "bbs-handle": "stranger" }), e)).status).toBe(404);
    expect((await worker.fetch(post("/v1/start", {}), e)).status).toBe(401);
    expect((await worker.fetch(post("/other", { "bbs-handle": "coordinator" }), e)).status).toBe(404);
    const big = "x".repeat(MAX_BODY_BYTES + 1);
    const tooBig = post("/v1/start", { "bbs-handle": "coordinator", "content-length": String(big.length) }, big);
    expect((await worker.fetch(tooBig, e)).status).toBe(413);
    expect(forwarded).toEqual([]);
  });
});

describe("ReceiverObject", () => {
  it("refuses an unsigned start without writing an attempt", async () => {
    const state = fakeState();
    const obj = new ReceiverObject(state, env());
    const res = await obj.fetch(post("/v1/start", { "bbs-handle": "coordinator" }, startBody("att_1")));
    expect(res.status).toBe(401);
    const n = state.db.prepare("SELECT COUNT(*) AS n FROM receiver_attempts").get() as { n: number };
    expect(n.n).toBe(0);
  });

  it("cancels an oversized chunked body before consuming the rest", async () => {
    const state = fakeState();
    const obj = new ReceiverObject(state, env());
    let pulls = 0, canceled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { pulls++; controller.enqueue(new Uint8Array(MAX_BODY_BYTES)); },
      cancel() { canceled = true; },
    }, { highWaterMark: 0 });
    const request = new Request("https://receiver.example.com/v1/start", {
      method: "POST", body, duplex: "half",
    } as RequestInit);
    expect((await obj.fetch(request)).status).toBe(413);
    expect(canceled).toBe(true);
    expect(pulls).toBe(2);
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM receiver_attempts").get()).toMatchObject({ n: 0 });
  });

  it("recovers a CREATING row left by a dead instance when it starts", async () => {
    const db = new DatabaseSync(":memory:");
    new ReceiverObject(fakeState(db), env()); // creates the schema
    db.prepare(
      `INSERT INTO receiver_attempts (attempt_id, handle, execution_id, state, created_at, updated_at, create_started_at)
       VALUES ('att_dead', 'coordinator', 'exe_1', 'CREATING', 0, 0, 0)`,
    ).run();
    const state = fakeState(db);
    new ReceiverObject(state, env());
    await Promise.resolve();
    const row = db.prepare("SELECT state FROM receiver_attempts WHERE attempt_id = 'att_dead'").get() as { state: string };
    expect(row.state).toBe("AMBIGUOUS");
    expect(state.alarms.length).toBeGreaterThan(0);
  });
});
