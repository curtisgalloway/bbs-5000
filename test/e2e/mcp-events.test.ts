// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, makeRunDir, startWrangler, webSignIn, type RunDir, type Server, type WebSession } from "./harness.ts";

const asCli = { "x-bbs-client": "cli" };
const deliveryUrl = "https://receiver.example.com/webhook";
const testId = "events-e2e";
const trigger = { test_id: testId, event_id: "e2e-event-1" };
const eventMethods = ["events/list", "events/subscribe", "events/unsubscribe"];
const initialize = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "e2e-events", version: "0.0.0" },
};

function start(run: RunDir): Promise<Server> {
  return startWrangler({ stateDir: run.stateDir, envFile: run.envFile, logFile: join(run.dir, "wrangler.log") });
}

async function addStaticAgent(server: Server, run: RunDir): Promise<string> {
  const { status, body } = await api(server.url, run.humanToken, "bbs_admin_user_add", { handle: "events-static" }, asCli);
  expect(status).toBe(200);
  return body.value.token;
}

/** Read the draft RPC directly over the MCP Streamable HTTP transport. */
async function mcp(server: Server, token: string, method: string, params: unknown = {}): Promise<unknown> {
  const response = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": initialize.protocolVersion,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  expect(response.status, `${method}: ${text}`).toBe(200);
  const message = response.headers.get("content-type")?.includes("text/event-stream")
    ? text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5)))
      .find((candidate) => candidate.id === 1)
    : JSON.parse(text);
  expect(message, method).toMatchObject({ jsonrpc: "2.0", id: 1 });
  return message;
}

/** Approve a real connector grant and perform the same PKCE code exchange as a remote client. */
async function connectAgent(server: Server, web: WebSession): Promise<{ token: string; grant: string }> {
  const redirect = "http://127.0.0.1/callback";
  let clientId: string;
  const metadata = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ client_id: clientId, client_name: "E2E Events", redirect_uris: [redirect] }));
  });
  try {
    await new Promise<void>((resolve, reject) => metadata.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = metadata.address();
    if (!address || typeof address === "string") throw new Error("no OAuth metadata server port");
    clientId = `http://127.0.0.1:${address.port}/client.json`;
    const verifier = randomBytes(32).toString("base64url");
    const resource = `${server.url}/mcp`;
    const requested = await api(server.url, undefined, "web/oauth/request", {
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      resource,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: "events-e2e",
    }, web.headers);
    expect(requested.status, JSON.stringify(requested.body)).toBe(200);
    expect(requested.body.value.status).toBe("consent");
    const decided = await api(server.url, undefined, "web/oauth/decide", {
      request_id: requested.body.value.request_id,
      approve: true,
      handle: "events-connector",
    }, web.headers);
    expect(decided.status).toBe(200);
    const code = new URL(decided.body.value.redirect_to).searchParams.get("code");
    if (!code) throw new Error("OAuth redirect has no authorization code");
    const response = await fetch(`${server.url}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: redirect, resource,
      }),
    });
    expect(response.status).toBe(200);
    const result = await response.json() as { access_token: string };
    expect(result.access_token).toMatch(/^bbsat_/);
    return { token: result.access_token, grant: decided.body.value.grant };
  } finally {
    metadata.closeAllConnections();
    if (metadata.listening) await new Promise<void>((resolve) => metadata.close(() => resolve()));
  }
}

describe("MCP Events feature gate", () => {
  it.each([
    ["the feature flag is absent", { BBS_MCP_EVENTS_KEY: randomBytes(32).toString("base64") }],
    ["the encryption key is invalid", { BBS_MCP_EVENTS_TEST: "1", BBS_MCP_EVENTS_KEY: "bad-key" }],
  ] as const)("leaves discovery and operator routes disabled when %s", async (_condition, env) => {
    const run = makeRunDir("owner", { ...env, BBS_TEST_OAUTH_LOOPBACK_CLIENTS: "1" });
    let server: Server | undefined;
    try {
      server = await start(run);
      const web = await webSignIn(server.url, run.humanToken);
      const { token } = await connectAgent(server, web);
      const initialized = await mcp(server, token, "initialize", initialize);
      expect(initialized).toMatchObject({ result: { capabilities: { tools: {} } } });
      expect(initialized).not.toHaveProperty("result.capabilities.events");
      for (const method of eventMethods) {
        expect(await mcp(server, token, method), method).toMatchObject({ error: { code: -32601 } });
      }
      expect((await api(server.url, run.humanToken, "events/test", trigger, asCli)).status).toBe(404);
      expect((await api(server.url, run.humanToken, "events/status", {}, asCli)).status).toBe(404);
    } finally {
      await server?.stop();
      run.cleanup();
    }
  });
});

describe("MCP Events on a configured board", () => {
  let run: RunDir;
  let server: Server;
  let web: WebSession;
  let agentToken: string;
  let connector: { token: string; grant: string };

  beforeAll(async () => {
    run = makeRunDir("owner", {
      BBS_MCP_EVENTS_TEST: "1",
      BBS_MCP_EVENTS_KEY: randomBytes(32).toString("base64"),
      BBS_MCP_EVENTS_CALLBACK_HOSTS: new URL(deliveryUrl).hostname,
      BBS_TEST_OAUTH_LOOPBACK_CLIENTS: "1",
    });
    server = await start(run);
    web = await webSignIn(server.url, run.humanToken);
    agentToken = await addStaticAgent(server, run);
    connector = await connectAgent(server, web);
  });

  afterAll(async () => {
    await server?.stop();
    run?.cleanup();
  });

  it("advertises the test event and its input and payload schemas to an OAuth connector", async () => {
    expect(await mcp(server, connector.token, "initialize", initialize)).toMatchObject({
      result: { capabilities: { tools: {}, events: {} } },
    });
    const schema = {
      type: "object",
      properties: { test_id: { type: "string", minLength: 1, maxLength: 128 } },
      required: ["test_id"],
      additionalProperties: false,
    };
    expect(await mcp(server, connector.token, "events/list")).toMatchObject({
      result: { events: [{ name: "bbs.test_requested", delivery: ["webhook"], inputSchema: schema, payloadSchema: schema }] },
    });
  });

  it("accepts ordinary tool discovery with a static agent token and refuses its event operations", async () => {
    expect(await mcp(server, agentToken, "tools/list")).toMatchObject({ result: { tools: expect.any(Array) } });
    for (const method of eventMethods) {
      expect(await mcp(server, agentToken, method), method).toMatchObject({ error: { code: -32001 } });
    }
  });

  it("rejects untrusted callbacks and malformed signing secrets before verification", async () => {
    const subscription = {
      name: "bbs.test_requested",
      arguments: { test_id: testId },
      delivery: { mode: "webhook", url: deliveryUrl, secret: `whsec_${randomBytes(32).toString("base64")}` },
    };
    for (const url of ["https://unlisted.example.com/webhook", "http://receiver.example.com/webhook"]) {
      expect(await mcp(server, connector.token, "events/subscribe", {
        ...subscription, delivery: { ...subscription.delivery, url },
      }), url).toMatchObject({ error: { code: -32015, data: { reason: "invalid_url" } } });
    }
    const badSecret = "invalid-webhook-secret";
    const response = await mcp(server, connector.token, "events/subscribe", {
      ...subscription, delivery: { ...subscription.delivery, secret: badSecret },
    });
    expect(response).toMatchObject({ error: { code: -32602 } });
    expect(JSON.stringify(response)).not.toContain(badSecret);
  });

  it("allows idempotent unsubscribe and audits it with the connector's OAuth grant", async () => {
    const params = {
      name: "bbs.test_requested",
      arguments: { test_id: testId },
      delivery: { mode: "webhook", url: deliveryUrl },
    };
    const result = await mcp(server, connector.token, "events/unsubscribe", params);
    expect(result).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    const { status, body } = await api(server.url, run.humanToken, "bbs_audit", { limit: 100 }, asCli);
    expect(status).toBe(200);
    expect(body.value.events).toContainEqual(expect.objectContaining({
      actor: "events-connector", action: "events_unsubscribe", via: "mcp", result: "ok",
      detail: expect.objectContaining({ grant: connector.grant, removed: false }),
    }));
    expect(JSON.stringify(body.value.events)).not.toContain(deliveryUrl);
  });

  it("restricts test triggers and status reads to a human admin with a CLI bearer credential", async () => {
    for (const [route, params] of [["events/test", trigger], ["events/status", {}]] as const) {
      expect((await api(server.url, agentToken, route, params, asCli)).status, route).toBe(403);
      expect((await api(server.url, run.humanToken, route, params)).status, route).toBe(403);
      expect((await api(server.url, undefined, route, params, web.headers)).status, route).toBe(401);
    }
    const requested = await api(server.url, run.humanToken, "events/test", trigger, asCli);
    expect(requested).toMatchObject({ status: 200, body: { ok: true } });
    expect(requested.body.value).toEqual({ eventId: trigger.event_id, queued: 0 });
    const status = await api(server.url, run.humanToken, "events/status", {}, asCli);
    expect(status).toMatchObject({ status: 200, body: { ok: true } });
    expect(status.body.value).toEqual({ subscriptions: [], deliveries: [] });
  });
});
