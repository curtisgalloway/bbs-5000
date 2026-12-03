// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// The Worker shell's routing, with a node:sqlite stand-in for the object's storage.

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import worker, { MAX_BODY_BYTES, RelayObject, type RelayEnv, type RelayStateLike } from "../src/worker.ts";

function fakeState(db = new DatabaseSync(":memory:")): RelayStateLike {
  return {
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
    },
  };
}

function env(): RelayEnv & { forwarded: number } {
  const e = {
    forwarded: 0,
    BBS_API_URL: "https://api.example.com/",
    BBS_GITHUB_TOKEN: "t",
    BBS_GITHUB_SETUP_KEY: "k",
    RELAY: {
      idFromName: (n: string) => n,
      get: () => ({
        fetch: async () => {
          e.forwarded++;
          return new Response("{}");
        },
      }),
    },
  };
  return e;
}

describe("worker routing", () => {
  it("404s unknown paths and checks methods", async () => {
    const e = env();
    expect((await worker.fetch(new Request("https://g.example.com/"), e)).status).toBe(404);
    expect((await worker.fetch(new Request("https://g.example.com/github/webhook"), e)).status).toBe(405);
    expect((await worker.fetch(new Request("https://g.example.com/github/setup", { method: "POST" }), e)).status).toBe(405);
    expect(e.forwarded).toBe(0);
  });
  it("refuses a declared oversize body before the object", async () => {
    const e = env();
    const r = new Request("https://g.example.com/github/webhook", { method: "POST", headers: { "content-length": String(MAX_BODY_BYTES + 1) }, body: "x" });
    expect((await worker.fetch(r, e)).status).toBe(413);
    expect(e.forwarded).toBe(0);
  });
  it("forwards known routes to the one object", async () => {
    const e = env();
    expect((await worker.fetch(new Request("https://g.example.com/health"), e)).status).toBe(200);
    expect(e.forwarded).toBe(1);
  });
});

describe("relay object", () => {
  it("answers health and serves the setup page with a strict CSP", async () => {
    const obj = new RelayObject(fakeState(), env(), (async () => new Response("{}")) as typeof fetch);
    const h = await obj.fetch(new Request("https://g.example.com/health"));
    expect(await h.json()).toEqual({ ok: true, configured: false });
    const page = await obj.fetch(new Request("https://g.example.com/github/setup?key=k"));
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("form-action https://github.com");
    expect(await page.text()).toContain("https://g.example.com/github/webhook");
    const hook = await obj.fetch(new Request("https://g.example.com/github/webhook", { method: "POST", body: "{}" }));
    expect(hook.status).toBe(503);
  });
});
