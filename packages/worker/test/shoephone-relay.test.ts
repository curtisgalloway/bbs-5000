// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { approvalFromEnv } from "../src/http.ts";
import { relayConfig, runShoephoneRelay, type RelayDeps, type RelayItem } from "../src/shoephone-relay.ts";

const CFG = { origin: "https://approve.example", accessId: "id.access", accessSecret: "s3cret-access" };

function item(id: string, attest_id: string | null = null): RelayItem {
  return { id, service_nonce: `n-${id}`, fields: [{ key: "action", value: "admin_topic_moderator" }, { key: "requested_by", value: "alice" }], requested_by: "alice", reason: "why", attest_id };
}

function harness(items: RelayItem[], answers: Record<string, { status: number; body: unknown } | Error>, approvedOk = true) {
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const updates: unknown[] = [];
  const approvals: unknown[] = [];
  const logs: string[] = [];
  const deps: RelayDeps = {
    open: () => items,
    update: (p) => void updates.push(p),
    approved: async (info) => {
      approvals.push(info);
      return approvedOk ? { ok: true } : { ok: false, why: "bad_signature" };
    },
    fetch: async (url, init) => {
      calls.push({ url, ...init });
      const a = answers[`${init.method} ${url}`];
      if (!a) throw new Error("no answer");
      if (a instanceof Error) throw a;
      return { status: a.status, json: async () => a.body };
    },
    log: (l) => void logs.push(l),
  };
  return { deps, calls, updates, approvals, logs };
}

describe("the Shoephone relay", () => {
  it("is on only with the origin and both halves of the Access token, and turns the board's relay flag on", () => {
    expect(relayConfig({ BBS_SHOEPHONE_ORIGIN: "https://approve.example", BBS_SHOEPHONE_ACCESS_ID: "a" })).toBeUndefined();
    expect(relayConfig({ BBS_SHOEPHONE_ORIGIN: "https://approve.example", BBS_SHOEPHONE_ACCESS_ID: "a", BBS_SHOEPHONE_ACCESS_SECRET: "b" })).toEqual({ origin: "https://approve.example", accessId: "a", accessSecret: "b" });
    const approvers = [{ name: "p" }];
    const base = { BBS_REQUIRE_APPROVAL: "1", BBS_SHOEPHONE_ORIGIN: "https://approve.example", BBS_SHOEPHONE_APPROVERS: JSON.stringify(approvers) };
    expect(approvalFromEnv(base).shoephone?.relay).toBeUndefined();
    expect(approvalFromEnv({ ...base, BBS_SHOEPHONE_ACCESS_ID: "a", BBS_SHOEPHONE_ACCESS_SECRET: "b" }).shoephone?.relay).toBe(true);
  });

  it("sends the oldest unsent request with the Access headers and records the daemon's id", async () => {
    const h = harness([item("ap_1"), item("ap_2")], { "POST https://approve.example/api/attest": { status: 200, body: { id: 7, match_code: "x", pending_ttl: 300 } } });
    expect(await runShoephoneRelay(CFG, h.deps)).toEqual({ sent: 1, approved: 0, closed: 0, refused: false });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.headers).toMatchObject({ "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": "s3cret-access" });
    expect(JSON.parse(String(h.calls[0]?.body))).toEqual({
      service: "bbs-5000",
      fields: item("ap_1").fields,
      service_nonce: "n-ap_1",
      requester: "bbs-5000 (alice)",
      reason: "why",
    });
    expect(h.updates).toEqual([{ id: "ap_1", outcome: "sent", attest_id: "7" }]);
  });

  it("sends nothing new while one of its requests waits on the phone", async () => {
    const h = harness([item("ap_1", "7"), item("ap_2")], { "GET https://approve.example/api/attest/7": { status: 200, body: { state: "pending" } } });
    expect(await runShoephoneRelay(CFG, h.deps)).toEqual({ sent: 0, approved: 0, closed: 0, refused: false });
    expect(h.calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("hands an approval's assertion to the board, and closes a decline, a lapse or a refused assertion", async () => {
    const ok = harness([item("ap_1", "7")], { "GET https://approve.example/api/attest/7": { status: 200, body: { state: "approved", nonce: "dn", assertion: { id: "c" }, device: "phone" } } });
    expect((await runShoephoneRelay(CFG, ok.deps)).approved).toBe(1);
    expect(ok.approvals).toEqual([{ id: "ap_1", nonce: "dn", assertion: { id: "c" } }]);

    const refused = harness([item("ap_1", "7")], { "GET https://approve.example/api/attest/7": { status: 200, body: { state: "approved", nonce: "dn", assertion: {} } } }, false);
    await runShoephoneRelay(CFG, refused.deps);
    expect(refused.updates).toEqual([{ id: "ap_1", outcome: "expired" }]);

    for (const [state, outcome] of [["declined", "declined"], ["timed_out", "expired"], ["gone", "expired"]] as const) {
      const h = harness([item("ap_1", "7")], { "GET https://approve.example/api/attest/7": { status: 200, body: { state } }, "POST https://approve.example/api/attest": { status: 429, body: {} } });
      await runShoephoneRelay(CFG, h.deps);
      expect(h.updates).toEqual([{ id: "ap_1", outcome }]);
    }
  });

  it("leaves everything as it was when the daemon refuses or cannot be reached, and never logs the secret", async () => {
    const busy = harness([item("ap_1")], { "POST https://approve.example/api/attest": { status: 409, body: { error: "busy" } } });
    expect(await runShoephoneRelay(CFG, busy.deps)).toEqual({ sent: 0, approved: 0, closed: 0, refused: true });
    expect(busy.updates).toEqual([]);
    const down = harness([item("ap_1", "7")], { "GET https://approve.example/api/attest/7": new TypeError("network") });
    await runShoephoneRelay(CFG, down.deps);
    expect(down.updates).toEqual([]);
    // Access's sign-in redirect is not an answer.
    const redirect = harness([item("ap_1")], { "POST https://approve.example/api/attest": { status: 302, body: null } });
    await runShoephoneRelay(CFG, redirect.deps);
    expect(redirect.updates).toEqual([]);
    for (const l of [...busy.logs, ...down.logs, ...redirect.logs]) expect(l).not.toContain("s3cret");
  });
});
