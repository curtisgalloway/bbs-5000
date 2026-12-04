// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import {
  appName,
  callback,
  manifest,
  respond,
  setupPage,
  signGithubBody,
  verifyGithubSignature,
  webhook,
  type GithubBoard,
  type GithubFetch,
  type WebhookBoard,
} from "../src/github-relay.ts";

const STATE = "a".repeat(64);
const ORIGIN = "https://api.bbs-5000.com";
const HOST = "api.bbs-5000.com";

function fakeBoard(topic: string | undefined = "github-activity") {
  const connected: unknown[] = [];
  const board: GithubBoard = {
    setupTopic: async (s) => (s === STATE ? topic : undefined),
    connect: async (input) => {
      connected.push(input);
      return { ok: true };
    },
  };
  return { board, connected };
}

function fakeFetch(status: number, body: unknown) {
  const calls: string[] = [];
  const fetcher: GithubFetch = async (url) => {
    calls.push(url);
    return { status, json: async () => body };
  };
  return { fetcher, calls };
}

const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });
const bytes = (s: string) => new TextEncoder().encode(s);

describe("the App manifest", () => {
  it("names the App after the board's host, within GitHub's limit", () => {
    expect(appName("api.bbs-5000.com")).toBe("bbs-5000-activity");
    expect(appName("board.example.org")).toBe("board-activity");
    expect(appName("localhost")).toBe("localhost-activity");
    expect(appName(`api.${"x".repeat(60)}.com`).length).toBe(34);
  });

  it("points the webhook and redirect at this host and asks only to read", () => {
    const m = manifest(ORIGIN, HOST);
    expect(m.hook_attributes.url).toBe(`${ORIGIN}/github/webhook`);
    expect(m.redirect_url).toBe(`${ORIGIN}/github/callback`);
    expect(m.public).toBe(false);
    expect(Object.values(m.default_permissions).every((p) => p === "read")).toBe(true);
    expect(m.default_events).toEqual(["pull_request", "issues", "release", "workflow_run"]);
  });
});

describe("the setup page", () => {
  it("posts the manifest to GitHub for a valid link", async () => {
    const { board } = fakeBoard();
    const a = await setupPage(board, STATE, ORIGIN, HOST);
    expect(a.status).toBe(200);
    expect(a.html).toContain(`action="https://github.com/settings/apps/new?state=${STATE}"`);
    expect(a.html).toContain("#github-activity");
    expect(a.html).toContain("&#34;redirect_url&#34;");
  });

  it("refuses an unknown, spent or malformed link", async () => {
    const { board } = fakeBoard();
    expect((await setupPage(board, "b".repeat(64), ORIGIN, HOST)).status).toBe(403);
    expect((await setupPage(board, "<script>", ORIGIN, HOST)).status).toBe(403);
    expect((await setupPage(board, null, ORIGIN, HOST)).status).toBe(403);
  });
});

describe("the callback", () => {
  const app = { id: 12, slug: "bbs-5000-activity", html_url: "https://github.com/apps/bbs-5000-activity", webhook_secret: "whsec-0123456789abcdef", pem: "PRIVATE", client_secret: "CLIENT" };

  it("exchanges the code, keeps only the webhook side, and goes on to install", async () => {
    const { board, connected } = fakeBoard();
    const { fetcher, calls } = fakeFetch(201, app);
    const a = await callback(board, fetcher, "code123", STATE);
    expect(calls).toEqual(["https://api.github.com/app-manifests/code123/conversions"]);
    expect(a).toEqual({ status: 302, location: "https://github.com/apps/bbs-5000-activity/installations/new" });
    expect(connected).toEqual([{ state: STATE, webhook_secret: app.webhook_secret, app_id: "12", app_slug: app.slug, app_html_url: app.html_url }]);
    expect(JSON.stringify(connected)).not.toContain("PRIVATE");
    expect(JSON.stringify(connected)).not.toContain("CLIENT");
  });

  it("never sends a code to GitHub for a link the board does not know", async () => {
    const { board } = fakeBoard();
    const { fetcher, calls } = fakeFetch(201, app);
    expect((await callback(board, fetcher, "code123", "b".repeat(64))).status).toBe(403);
    expect((await callback(board, fetcher, "bad/code", STATE)).status).toBe(400);
    expect((await callback(board, fetcher, null, STATE)).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("fails cleanly when GitHub refuses, hands back a foreign URL, or is down", async () => {
    const { board, connected } = fakeBoard();
    expect((await callback(board, fakeFetch(404, {}).fetcher, "c", STATE)).status).toBe(502);
    expect((await callback(board, fakeFetch(201, { ...app, html_url: "https://evil.example/apps/x" }).fetcher, "c", STATE)).status).toBe(502);
    const down: GithubFetch = async () => {
      throw new Error("timeout");
    };
    expect((await callback(board, down, "c", STATE)).status).toBe(502);
    expect(connected).toEqual([]);
  });

  it("reports the board's refusal", async () => {
    const board: GithubBoard = { setupTopic: async () => "t", connect: async () => ({ ok: false, message: "used" }) };
    const a = await callback(board, fakeFetch(201, app).fetcher, "c", STATE);
    expect(a.status).toBe(409);
    expect(a.html).toContain("used");
  });
});

describe("signatures", () => {
  it("accepts GitHub's header and refuses anything else", async () => {
    const body = bytes('{"a":1}');
    const sig = await signGithubBody("s3cret", body);
    expect(await verifyGithubSignature("s3cret", sig, body)).toBe(true);
    expect(await verifyGithubSignature("other", sig, body)).toBe(false);
    expect(await verifyGithubSignature("s3cret", sig, bytes('{"a":2}'))).toBe(false);
    expect(await verifyGithubSignature("s3cret", sig.replace("sha256=", "sha1="), body)).toBe(false);
    expect(await verifyGithubSignature("s3cret", "sha256=zz", body)).toBe(false);
    expect(await verifyGithubSignature("s3cret", null, body)).toBe(false);
    expect(await verifyGithubSignature("", sig, body)).toBe(false);
  });
});

describe("the webhook", () => {
  function hookBoard(secret: string | undefined) {
    const delivered: unknown[] = [];
    const board: WebhookBoard = {
      secret: () => secret,
      deliver: (input) => {
        delivered.push(input);
        return { ok: true, value: { posted: true, seq: 5 } };
      },
    };
    return { board, delivered };
  }

  it("delivers a signed event with its id and name", async () => {
    const { board, delivered } = hookBoard("s3cret");
    const body = bytes('{"action":"opened"}');
    const h = headers({ "x-hub-signature-256": await signGithubBody("s3cret", body), "x-github-event": "pull_request", "x-github-delivery": "d-1" });
    expect(await webhook(board, h, body)).toEqual({ status: 200, body: { posted: true, seq: 5 } });
    expect(delivered).toEqual([{ delivery: "d-1", event: "pull_request", payload: { action: "opened" } }]);
  });

  it("answers 503 with no App, 401 for a bad signature, pong for ping, 400 for bad JSON", async () => {
    const body = bytes("not json");
    expect((await webhook(hookBoard(undefined).board, headers({}), body)).status).toBe(503);
    const { board, delivered } = hookBoard("s3cret");
    expect((await webhook(board, headers({ "x-hub-signature-256": await signGithubBody("other", body) }), body)).status).toBe(401);
    const sig = await signGithubBody("s3cret", body);
    expect(await webhook(board, headers({ "x-hub-signature-256": sig, "x-github-event": "ping" }), body)).toEqual({ status: 200, body: { pong: true } });
    expect((await webhook(board, headers({ "x-hub-signature-256": sig, "x-github-event": "issues" }), body)).status).toBe(400);
    expect(delivered).toEqual([]);
  });

  it("passes on the board's refusal", async () => {
    const board: WebhookBoard = { secret: () => "s", deliver: () => ({ ok: false, status: 400, message: "missing delivery id" }) };
    const body = bytes("{}");
    const a = await webhook(board, headers({ "x-hub-signature-256": await signGithubBody("s", body), "x-github-event": "issues" }), body);
    expect(a).toEqual({ status: 400, body: { error: "missing delivery id" } });
  });
});

describe("respond", () => {
  it("locks the HTML pages down and never caches them", () => {
    const r = respond({ status: 200, html: "<p>x</p>" });
    expect(r.headers.get("content-security-policy")).toContain("form-action https://github.com");
    expect(r.headers.get("cache-control")).toBe("no-store");
    const redirect = respond({ status: 302, location: "https://github.com/apps/x/installations/new" });
    expect(redirect.headers.get("location")).toBe("https://github.com/apps/x/installations/new");
  });
});
