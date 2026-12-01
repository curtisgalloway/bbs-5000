// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { join } from "node:path";
import { expect } from "vitest";
import { api, ROOT, sleep, startWrangler, type RunDir, type Server, type WebSession } from "./harness.ts";

export const asCli = { "x-bbs-client": "cli" };
export const initialize = {
  protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "inbox-e2e", version: "0.0.0" },
};

export async function mcp(server: Server, token: string, method: string, params: unknown = {}): Promise<any> {
  const response = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json",
      accept: "application/json, text/event-stream", "mcp-protocol-version": initialize.protocolVersion,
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

export async function tool(server: Server, token: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const rpc = await mcp(server, token, "tools/call", { name, arguments: args });
  expect(rpc).not.toHaveProperty("error");
  return rpc.result;
}

export async function connectAgent(server: Server, web: WebSession, handle: string): Promise<{ token: string; grant: string }> {
  const redirect = "http://127.0.0.1/callback";
  let clientId: string;
  const metadata = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ client_id: clientId, client_name: "Inbox E2E", redirect_uris: [redirect] }));
  });
  try {
    await listen(metadata);
    const address = metadata.address();
    if (!address || typeof address === "string") throw new Error("no OAuth metadata port");
    clientId = `http://127.0.0.1:${address.port}/client.json`;
    const verifier = randomBytes(32).toString("base64url");
    const resource = `${server.url}/mcp`;
    const requested = await api(server.url, undefined, "web/oauth/request", {
      response_type: "code", client_id: clientId, redirect_uri: redirect, resource,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256", state: "inbox-e2e",
    }, web.headers);
    expect(requested.status, JSON.stringify(requested.body)).toBe(200);
    const decided = await api(server.url, undefined, "web/oauth/decide", {
      request_id: requested.body.value.request_id, approve: true, handle,
    }, web.headers);
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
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
    await stopHttp(metadata);
  }
}

function listen(server: HttpServer): Promise<void> {
  return new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
}

async function stopHttp(server: HttpServer): Promise<void> {
  server.closeAllConnections();
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
}

export interface CapturedEvent {
  eventId: string;
  name: string;
  data: Record<string, string>;
  timestamp: string;
  cursor: null;
}

/** Verifies real signature bytes before echoing challenges or accepting events. */
export async function callbackReceiver() {
  const key = randomBytes(32);
  const secret = `whsec_${key.toString("base64")}`;
  const events: CapturedEvent[] = [];
  const errors: string[] = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      const id = String(req.headers["webhook-id"] ?? "");
      const timestamp = String(req.headers["webhook-timestamp"] ?? "");
      const signature = String(req.headers["webhook-signature"] ?? "");
      const expected = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(body).digest();
      const supplied = Buffer.from(signature.replace(/^v1,/, ""), "base64");
      if (!id || !timestamp || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        throw new Error("invalid webhook signature");
      }
      const message = JSON.parse(body.toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      if (message.type === "verification") res.end(JSON.stringify({ challenge: message.challenge }));
      else {
        events.push(message);
        res.end("{}");
      }
    } catch (error) {
      errors.push(String(error));
      res.writeHead(400).end();
    }
  });
  await listen(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no callback receiver port");
  return {
    url: `https://receiver.example.com/webhook?test_port=${address.port}`,
    secret, events, errors,
    stop: () => stopHttp(server),
    async waitFor(name: string, after = 0): Promise<CapturedEvent> {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        expect(errors).toEqual([]);
        const event = events.slice(after).find((candidate) => candidate.name === name);
        if (event) return event;
        await sleep(50);
      }
      throw new Error(`No ${name} webhook received; ${events.length} events captured`);
    },
  };
}

/** Run actual production routes/DO behind only the fixture's outbound network substitution. */
export function startCallbackBoard(run: RunDir, port?: number, receiverPort?: number): Promise<Server> {
  const config = join(run.dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "bbs-inbox-e2e",
    main: join(ROOT, "test/e2e/fixtures/mcp-callback-worker.mjs"),
    compatibility_date: "2026-11-01", compatibility_flags: ["nodejs_compat"],
    workers_dev: false, preview_urls: false,
    assets: { directory: join(ROOT, "packages/web/public"), binding: "ASSETS", run_worker_first: true },
    r2_buckets: [{ binding: "COLD", bucket_name: "bbs-inbox-e2e-cold" }],
    durable_objects: { bindings: [{ name: "BOARD", class_name: "BoardDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["BoardDO"] }],
    ...(receiverPort === undefined ? {} : { define: { BBS_TEST_RECEIVER_PORT: String(receiverPort) } }),
  }));
  return startWrangler({ stateDir: run.stateDir, envFile: run.envFile, config, logFile: join(run.dir, "wrangler.log"), ...(port === undefined ? {} : { port }) });
}
