// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { NodeSqliteSql } from "@bbs-5000/core/node-sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { DELIVERY_KEEP_MS, Relay, SETUP_STATE_MS, type FetchResponse, type RelayConfig } from "../src/relay.ts";
import { signGithubBody } from "../src/signature.ts";

const T0 = 1_800_000_000_000;
const ORIGIN = "https://github.example.com";
const CONFIG: RelayConfig = {
  apiUrl: "https://api.example.com",
  boardToken: "board-token",
  topic: "github-activity",
  setupKey: "setup-key-0123456789abcdef0123456789",
  appName: "test-app",
};

interface Call {
  url: string;
  init: { method: string; headers: Record<string, string>; body?: string };
}

class Harness {
  sql = new NodeSqliteSql();
  now = T0;
  calls: Call[] = [];
  postStatus = 200;
  conversion: { status: number; body: unknown } = {
    status: 201,
    body: { id: 1, slug: "test-app", html_url: "https://github.com/apps/test-app", webhook_secret: "hook-secret", pem: "PRIVATE", client_secret: "CS" },
  };
  n = 0;
  relay(config: RelayConfig = CONFIG) {
    return new Relay({
      sql: this.sql,
      config,
      now: () => this.now,
      randomHex: (bytes) => (++this.n).toString(16).padStart(bytes * 2, "0"),
      fetch: async (url, init): Promise<FetchResponse> => {
        this.calls.push({ url, init });
        if (url.includes("/app-manifests/")) return { status: this.conversion.status, json: async () => this.conversion.body };
        return { status: this.postStatus, json: async () => ({}) };
      },
    });
  }
}

function headers(h: Record<string, string>) {
  return { get: (n: string) => h[n.toLowerCase()] ?? null };
}

async function deliver(relay: Relay, event: string, payload: unknown, id = "d-1", secret = "hook-secret") {
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const sig = await signGithubBody(secret, body);
  return relay.webhook(headers({ "x-github-event": event, "x-github-delivery": id, "x-hub-signature-256": sig }), body);
}

async function setUp(h: Harness, relay: Relay) {
  const page = await relay.setup(CONFIG.setupKey, ORIGIN);
  const state = /state=([0-9a-f]{64})/.exec(page.html ?? "")?.[1] ?? "";
  return relay.callback("the-code", state);
}

const merged = {
  action: "closed",
  repository: { id: 1, full_name: "octo/widgets", default_branch: "main" },
  pull_request: { number: 3, title: "Hi @curtis", merged: true, merged_by: { login: "octo" }, html_url: "https://github.com/octo/widgets/pull/3", user: { login: "octo" } },
};

describe("setup", () => {
  let h: Harness;
  beforeEach(() => (h = new Harness()));

  it("refuses without the key, and is absent when no key is configured", async () => {
    expect((await h.relay().setup(null, ORIGIN)).status).toBe(403);
    expect((await h.relay().setup("wrong", ORIGIN)).status).toBe(403);
    expect((await h.relay({ ...CONFIG, setupKey: "" }).setup(CONFIG.setupKey, ORIGIN)).status).toBe(404);
    expect((await h.relay({ ...CONFIG, setupKey: "" }).callback("c", "0".repeat(64))).status).toBe(404);
  });

  it("serves a manifest form for this origin's webhook and callback", async () => {
    const page = await h.relay().setup(CONFIG.setupKey, ORIGIN);
    expect(page.status).toBe(200);
    expect(page.html).toContain('action="https://github.com/settings/apps/new?state=');
    const manifest = JSON.parse((/name="manifest" value="([^"]*)"/.exec(page.html ?? "")?.[1] ?? "").replace(/&#34;/g, '"').replace(/&#39;/g, "'").replace(/&#38;/g, "&").replace(/&#60;/g, "<").replace(/&#62;/g, ">"));
    expect(manifest.hook_attributes.url).toBe(`${ORIGIN}/github/webhook`);
    expect(manifest.redirect_url).toBe(`${ORIGIN}/github/callback`);
    expect(manifest.public).toBe(false);
    expect(manifest.default_events).toEqual(["pull_request", "issues", "release", "workflow_run"]);
  });

  it("exchanges the code, keeps only the webhook secret, and sends the browser to install", async () => {
    const relay = h.relay();
    const done = await setUp(h, relay);
    expect(done).toEqual({ status: 302, location: "https://github.com/apps/test-app/installations/new" });
    expect(h.calls[0]?.url).toBe("https://api.github.com/app-manifests/the-code/conversions");
    expect(relay.configured()).toBe(true);
    const stored = JSON.stringify(h.sql.all("SELECT * FROM config"));
    expect(stored).not.toContain("PRIVATE");
    expect(stored).not.toContain('"CS"');
    // Closed until the setup key is rotated.
    expect((await relay.setup(CONFIG.setupKey, ORIGIN)).status).toBe(409);
    const rotated = h.relay({ ...CONFIG, setupKey: "another-setup-key-0123456789abcdef" });
    expect((await rotated.setup("another-setup-key-0123456789abcdef", ORIGIN)).status).toBe(200);
  });

  it("refuses an unknown, reused or expired state", async () => {
    const relay = h.relay();
    expect((await relay.callback("c", "f".repeat(64))).status).toBe(403);
    const page = await relay.setup(CONFIG.setupKey, ORIGIN);
    const state = /state=([0-9a-f]{64})/.exec(page.html ?? "")?.[1] ?? "";
    h.now += SETUP_STATE_MS;
    expect((await relay.callback("c", state)).status).toBe(403);
    expect(h.calls).toHaveLength(0);
    expect((await relay.callback("bad code!", state)).status).toBe(400);
  });

  it("reports a failed exchange and stays unconfigured", async () => {
    h.conversion = { status: 404, body: {} };
    const relay = h.relay();
    expect((await setUp(h, relay)).status).toBe(502);
    expect(relay.configured()).toBe(false);
  });
});

describe("deliveries", () => {
  let h: Harness;
  let relay: Relay;
  beforeEach(async () => {
    h = new Harness();
    relay = h.relay();
    await setUp(h, relay);
    h.calls = [];
  });

  it("answers 503 before setup", async () => {
    const fresh = new Harness().relay();
    expect((await deliver(fresh, "ping", {})).status).toBe(503);
  });

  it("refuses a bad signature", async () => {
    expect((await deliver(relay, "pull_request", merged, "d-1", "other-secret")).status).toBe(401);
    expect(h.calls).toHaveLength(0);
  });

  it("posts the line to the board as the relay's handle", async () => {
    const a = await deliver(relay, "pull_request", merged);
    expect(a).toEqual({ status: 200, body: { posted: true } });
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0] as Call;
    expect(call.url).toBe("https://api.example.com/api/bbs_post");
    expect(call.init.headers["authorization"]).toBe("Bearer board-token");
    const sent = JSON.parse(call.init.body ?? "{}");
    expect(sent.topic).toBe("github-activity");
    expect(sent.body).toBe('octo/widgets: PR #3 merged by octo: "Hi ＠curtis" https://github.com/octo/widgets/pull/3');
  });

  it("drops a repeated delivery id, and forgets it after a week", async () => {
    await deliver(relay, "pull_request", merged);
    expect((await deliver(relay, "pull_request", merged)).body).toEqual({ duplicate: true });
    expect(h.calls).toHaveLength(1);
    h.now += DELIVERY_KEEP_MS + 1;
    await deliver(relay, "ping", {}, "d-2");
    await deliver(relay, "issues", { action: "edited", repository: merged.repository, issue: {} }, "d-3");
    expect((await deliver(relay, "pull_request", merged)).body).toEqual({ posted: true });
  });

  it("answers 502 when the board refuses, and records nothing", async () => {
    h.postStatus = 403;
    expect((await deliver(relay, "pull_request", merged)).status).toBe(502);
    h.postStatus = 200;
    expect((await deliver(relay, "pull_request", merged)).body).toEqual({ posted: true });
  });

  it("keeps CI state across deliveries", async () => {
    let runNo = 0;
    const run = (conclusion: string) => ({
      action: "completed",
      repository: merged.repository,
      workflow_run: { name: "CI", workflow_id: 9, run_number: ++runNo, head_branch: "main", head_sha: "1234567", event: "push", conclusion, html_url: "https://github.com/octo/widgets/actions/runs/1", head_repository: { full_name: "octo/widgets" } },
    });
    expect((await deliver(relay, "workflow_run", run("failure"), "r1")).body).toEqual({ posted: true });
    expect((await deliver(relay, "workflow_run", run("failure"), "r2")).body).toEqual({ posted: false });
    expect((await deliver(relay, "workflow_run", run("success"), "r3")).body).toEqual({ posted: true });
    expect(JSON.parse(h.calls[1]?.init.body ?? "{}").body).toContain("CI fixed on main");
  });

  it("posts once when the same delivery arrives again during the post", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow = new Relay({
      sql: h.sql,
      config: CONFIG,
      now: () => h.now,
      randomHex: () => "0".repeat(64),
      fetch: async (url, init) => {
        h.calls.push({ url, init });
        await gate;
        return { status: 200, json: async () => ({}) };
      },
    });
    const first = deliver(slow, "pull_request", merged, "same");
    await new Promise((r) => setTimeout(r, 5));
    expect((await deliver(slow, "pull_request", merged, "same")).body).toEqual({ duplicate: true });
    release();
    expect((await first).body).toEqual({ posted: true });
    expect(h.calls).toHaveLength(1);
  });

  it("undoes the CI state when the board refuses, so the redelivery posts", async () => {
    const run = { action: "completed", repository: merged.repository, workflow_run: { name: "CI", workflow_id: 9, run_number: 5, head_branch: "main", head_sha: "1234567", event: "push", conclusion: "failure", html_url: "https://github.com/octo/widgets/actions/runs/5", head_repository: { full_name: "octo/widgets" } } };
    h.postStatus = 500;
    expect((await deliver(relay, "workflow_run", run, "f1")).status).toBe(502);
    expect(h.sql.all("SELECT * FROM ci")).toEqual([]);
    h.postStatus = 200;
    expect((await deliver(relay, "workflow_run", run, "f1")).body).toEqual({ posted: true });
  });

  it("answers 503 without the board settings", async () => {
    const bare = h.relay({ ...CONFIG, apiUrl: "" });
    expect((await deliver(bare, "pull_request", merged)).status).toBe(503);
  });

  it("refuses invalid JSON and a missing delivery id", async () => {
    const body = new TextEncoder().encode("{not json");
    const sig = await signGithubBody("hook-secret", body);
    expect((await relay.webhook(headers({ "x-github-event": "issues", "x-github-delivery": "x", "x-hub-signature-256": sig }), body)).status).toBe(400);
    expect((await relay.webhook(headers({ "x-github-event": "issues", "x-hub-signature-256": sig }), body)).status).toBe(400);
  });
});
