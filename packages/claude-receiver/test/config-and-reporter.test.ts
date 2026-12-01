// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { DEFAULT_BUDGET_CENTS, HttpStatusReporter, parseHandles, verify } from "../src/index.ts";

describe("parseHandles", () => {
  it("parses a handle and defaults the budget", () => {
    const h = parseHandles(JSON.stringify({ coordinator: { agent: "a", environment_id: "e", vault_ids: ["v"] } }));
    expect(h).toEqual({ coordinator: { agent: "a", environment_id: "e", vault_ids: ["v"], budget_cents: DEFAULT_BUDGET_CENTS } });
    expect(parseHandles(undefined)).toEqual({});
  });

  it("refuses bad budgets, bad handles and missing ids", () => {
    const base = { agent: "a", environment_id: "e", vault_ids: ["v"] };
    for (const bad of [
      { coordinator: { ...base, budget_cents: 0 } },
      { coordinator: { ...base, budget_cents: 1.5 } },
      { coordinator: { ...base, budget_cents: 100_000 } },
      { "bad handle": base },
      { coordinator: { agent: "a", vault_ids: [] } },
    ]) {
      expect(() => parseHandles(JSON.stringify(bad))).toThrow();
    }
  });
});

describe("HttpStatusReporter", () => {
  it("posts a status-signed report the board can verify", async () => {
    const calls: { url: string; headers: Record<string, string>; body: Uint8Array }[] = [];
    const now = 1_800_000_000_000;
    const r = new HttpStatusReporter({
      url: "https://board.invalid/cloud/status",
      secret: "status-secret",
      now: () => now,
      fetch: async (url, init) => {
        calls.push({ url, headers: init.headers, body: init.body });
        return { ok: true };
      },
    });
    const ok = await r.report({
      attempt_id: "att_1",
      handle: "coordinator",
      state: "PROMPTED",
      execution_id: "exe_1",
      session_id: "sesn_1",
      error: null,
    });
    expect(ok).toBe(true);
    const c = calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(c.body))).toMatchObject({ version: 1, state: "PROMPTED" });
    const v = await verify("status-secret", "status", new Headers(c.headers), c.body, now);
    expect(v.ok).toBe(true);
    // A status signature is not a start signature.
    expect((await verify("status-secret", "start", new Headers(c.headers), c.body, now)).ok).toBe(false);
  });

  it("never follows a redirect carrying the signed diagnostic body", async () => {
    let calls = 0;
    const r = new HttpStatusReporter({
      url: "https://board.example.com/api/cloud/receiver/status", secret: "status-secret", now: () => 0,
      fetch: async (_url, init) => {
        calls++;
        expect(init.redirect).toBe("manual");
        return new Response(null, { status: 307, headers: { location: "https://other.example.com/" } });
      },
    });
    expect(await r.report({ attempt_id: "a", handle: "h", state: "FAILED", execution_id: "e", session_id: null, error: null })).toBe(false);
    expect(calls).toBe(1);
  });

  it("returns false instead of throwing when the board is unreachable", async () => {
    const r = new HttpStatusReporter({
      url: "https://board.invalid/x",
      secret: "s",
      now: () => 0,
      fetch: async () => {
        throw new Error("down");
      },
    });
    expect(
      await r.report({ attempt_id: "a", handle: "h", state: "FAILED", execution_id: "e", session_id: null, error: "x" }),
    ).toBe(false);
  });
});
