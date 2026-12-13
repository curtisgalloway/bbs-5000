// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// The two-hostname rule through the Worker's fetch handler: the API host
// serves only the token endpoints and /health, the web host serves the static
// files too, and a local host (wrangler dev) behaves as the web host. The Board
// DO and the static-assets binding are faked.

import { describe, expect, it, vi } from "vitest";

vi.mock("../src/board-do.ts", () => ({
  BoardDO: class {},
  WS_HANDLE_HEADER: "x-h",
  WS_REQUEST_HEADER: "x-r",
  WS_TOKEN_HASH_HEADER: "x-t",
}));
vi.mock("agents/mcp/server", () => ({ createMcpHandler: () => () => new Response("mcp") }));

const { default: worker } = await import("../src/index.ts");

const exec = {} as ExecutionContext;

function makeEnv() {
  const authenticate = vi.fn(async () => ({ ok: false, reason: "missing" }));
  const githubDeliver = vi.fn(async (input: unknown) => ({ ok: true, value: { got: input } }));
  const assetPaths: string[] = [];
  const env = {
    BOARD: {
      idFromName: () => "id",
      get: () => ({ authenticate, githubDeliver, githubSecret: async () => "s3cret", githubSetupTopic: async () => undefined }),
    },
    ASSETS: {
      fetch: async (req: Request) => {
        const path = new URL(req.url).pathname;
        assetPaths.push(path);
        return path === "/" ? new Response("<html>web view</html>") : new Response(null, { status: 404 });
      },
    },
  };
  return { env: env as never, authenticate, githubDeliver, assetPaths };
}

async function call(url: string, init?: RequestInit) {
  const { env, authenticate, githubDeliver, assetPaths } = makeEnv();
  const res = await worker.fetch(new Request(url, init), env, exec);
  return { res, text: await res.text(), authenticate, githubDeliver, assetPaths };
}

describe("API host (api.example.com)", () => {
  it("answers /health", async () => {
    const r = await call("https://api.example.com/health");
    expect(r.res.status).toBe(200);
    expect(r.text).toContain('"service":"bbs-5000"');
  });

  it("adds the build id to /health when BBS_BUILD_ID is set, and omits it when not", async () => {
    const { env } = makeEnv();
    const withId = await worker.fetch(new Request("https://api.example.com/health"), { ...(env as object), BBS_BUILD_ID: "abc123" } as never, exec);
    expect(await withId.json()).toEqual({ ok: true, service: "bbs-5000", build: "abc123" });
    const withCommit = await worker.fetch(new Request("https://api.example.com/health"), { ...(env as object), BBS_BUILD_ID: "abc123", BBS_GIT_COMMIT: "deadbeef-dirty" } as never, exec);
    expect(await withCommit.json()).toEqual({ ok: true, service: "bbs-5000", build: "abc123", commit: "deadbeef-dirty" });
    const without = await call("https://api.example.com/health");
    expect(JSON.parse(without.text)).toEqual({ ok: true, service: "bbs-5000" });
  });

  it("404s the web view and its files without touching the assets binding", async () => {
    for (const path of ["/", "/index.html", "/app.js", "/_headers", "/nope"]) {
      const r = await call(`https://api.example.com${path}`);
      expect(r.res.status, path).toBe(404);
      expect(r.text, path).toContain("no such route");
      expect(r.assetPaths, path).toEqual([]);
    }
  });

  it("sends /api to the board's sign-in check", async () => {
    const r = await call("https://api.example.com/api/bbs_topics", { method: "POST", body: "{}" });
    expect(r.res.status).toBe(401);
    expect(r.authenticate).toHaveBeenCalledOnce();
  });
});

describe.each(["https://app.example.com", "http://localhost:8787", "http://127.0.0.1:8787"])("web host %s", (origin) => {
  it("serves the web view from the assets binding", async () => {
    const r = await call(`${origin}/`);
    expect(r.res.status).toBe(200);
    expect(r.text).toContain("web view");
    expect(r.assetPaths).toEqual(["/"]);
  });

  it("keeps /health and /api, and answers a missing path with the JSON 404", async () => {
    expect((await call(`${origin}/health`)).res.status).toBe(200);
    const api = await call(`${origin}/api/bbs_topics`, { method: "POST", body: "{}" });
    expect(api.res.status).toBe(401);
    expect(api.assetPaths).toEqual([]);
    const missing = await call(`${origin}/nope`);
    expect(missing.res.status).toBe(404);
    expect(missing.text).toContain("no such route");
  });
});

describe("the GitHub relay's routes", () => {
  it("are served on the API host, and only a signed delivery reaches the board", async () => {
    const { signGithubBody } = await import("../src/github-relay.ts");
    const body = '{"action":"opened"}';
    const sig = await signGithubBody("s3cret", new TextEncoder().encode(body));
    const r = await call("https://api.example.com/github/webhook", {
      method: "POST",
      body,
      headers: { "x-hub-signature-256": sig, "x-github-event": "issues", "x-github-delivery": "d-1" },
    });
    expect(r.res.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ got: { delivery: "d-1", event: "issues", payload: { action: "opened" } } });
    expect(r.authenticate).not.toHaveBeenCalled();
    const bad = await call("https://api.example.com/github/webhook", { method: "POST", body, headers: { "x-hub-signature-256": "sha256=" + "0".repeat(64) } });
    expect(bad.res.status).toBe(401);
    expect(bad.githubDeliver).not.toHaveBeenCalled();
  });

  it("cap a body sent without a length", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 3; i++) c.enqueue(chunk);
        c.close();
      },
    });
    const r = await call("https://api.example.com/github/webhook", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(r.res.status).toBe(413);
    expect(r.githubDeliver).not.toHaveBeenCalled();
  });

  it("refuse the wrong method and an oversized body", async () => {
    expect((await call("https://api.example.com/github/webhook")).res.status).toBe(405);
    expect((await call("https://api.example.com/github/setup", { method: "POST", body: "" })).res.status).toBe(405);
    const big = await call("https://api.example.com/github/webhook", { method: "POST", body: "x".repeat(2 * 1024 * 1024 + 1) });
    expect(big.res.status).toBe(413);
    expect(big.githubDeliver).not.toHaveBeenCalled();
  });

  it("answer an unknown setup link with 403", async () => {
    const r = await call("https://api.example.com/github/setup?state=" + "a".repeat(64));
    expect(r.res.status).toBe(403);
    expect(r.res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("are not served on the web host", async () => {
    const r = await call("https://app.example.com/github/webhook", { method: "POST", body: "{}" });
    expect(r.res.status).toBe(404);
    expect(r.githubDeliver).not.toHaveBeenCalled();
  });
});

describe("the waiting list's routes (issue #14)", () => {
  it("signs in /api/waiting through the board, asking for waiting-list tokens too, on either host", async () => {
    for (const host of ["api.example.com", "app.example.com"]) {
      const r = await call(`https://${host}/api/waiting`, { headers: { authorization: "Bearer bbsw_x" } });
      expect(r.res.status, host).toBe(401);
      expect(r.authenticate, host).toHaveBeenCalledOnce();
      expect((r.authenticate.mock.calls[0] as unknown[])[1]).toMatchObject({ waitingToken: true, endpoint: "/api/waiting" });
    }
  });

  it("refuses a method other than GET or POST without signing in", async () => {
    const r = await call("https://api.example.com/api/waiting", { method: "DELETE" });
    expect(r.res.status).toBe(405);
    expect(r.authenticate).not.toHaveBeenCalled();
  });

  it("wants an upgrade on the WebSocket path", async () => {
    const r = await call("https://api.example.com/api/waiting/ws");
    expect(r.res.status).toBe(426);
    expect(r.authenticate).not.toHaveBeenCalled();
  });

  it("refuses the session cookie on a cross-site request, a GET or an upgrade from another origin", async () => {
    const cookie = "__Host-bbs-session=abc";
    const get = await call("https://app.example.com/api/waiting", { headers: { cookie } });
    expect(get.res.status).toBe(403);
    const crossPost = await call("https://app.example.com/api/waiting", { method: "POST", headers: { cookie, origin: "https://evil.example" } });
    expect(crossPost.res.status).toBe(403);
    const upgrade = await call("https://app.example.com/api/waiting/ws", { headers: { cookie, upgrade: "websocket", origin: "https://evil.example" } });
    expect(upgrade.res.status).toBe(403);
    for (const r of [get, crossPost, upgrade]) expect(r.authenticate).not.toHaveBeenCalled();
  });
});
