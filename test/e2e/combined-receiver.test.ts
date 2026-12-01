// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// The board Worker, receiver state machine, SDK adapter and signed status reporter
// are real. Only the provider HTTP service and the model's decisions are simulated:
// a deterministic agent reads the actual initial prompt and calls the board's MCP.
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { join } from "node:path";
import { NodeSqliteSql } from "@bbs-5000/core/node-sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AnthropicSessionProvider } from "../../packages/claude-receiver/src/anthropic-provider.ts";
import { Receiver, RECONCILE_INTERVAL_MS } from "../../packages/claude-receiver/src/receiver.ts";
import { HttpStatusReporter } from "../../packages/claude-receiver/src/status-reporter.ts";
import { api, makeRunDir, sleep, type RunDir, type Server } from "./harness.ts";
import { asCli, startCallbackBoard, tool } from "./mcp-inbox-helpers.ts";

const handle = "combined-coordinator";
const topic = "combined-work";
const startSecret = randomBytes(24).toString("hex");
const statusSecret = randomBytes(24).toString("hex");
const config = { agent: "agent_test", environment_id: "env_test", vault_ids: ["vlt_test"], budget_cents: 25 };
interface CreateBody {
  metadata: Record<string, string>;
  initial_events: Array<{ type: string; content: Array<{ type: string; text: string }> }>;
  agent: string;
  environment_id: string;
  vault_ids: string[];
}
interface Start { headers: Headers; body: Uint8Array; attempt: string }
const creates: CreateBody[] = [];
const starts: Start[] = [];
const failures: unknown[] = [];
const background: Promise<void>[] = [];
const statusCodes: number[] = [];
const lookups: URL[] = [];
let ambiguousNext = false;
let clockOffset = 0;
let run: RunDir;
let board: Server;
let receiver: Receiver;
let sql: NodeSqliteSql;
let token: string;
let providerUrl: string;
let receiverUrl: string;

const providerHttp = createServer(async (req, res) => {
  try {
    const url = new URL(req.url!, "http://localhost");
    expect(url.pathname).toBe("/v1/sessions");
    if (req.method === "GET") {
      lookups.push(url);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        data: creates.map((body, index) => ({
          id: `sesn_${index + 1}`, type: "session", metadata: body.metadata, created_at: new Date().toISOString(),
        })), next_page: null,
      }));
      return;
    }
    expect(req.method).toBe("POST");
    expect(String(req.headers["anthropic-beta"])).toContain("managed-agents");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CreateBody;
    expect(body).toMatchObject({ agent: config.agent, environment_id: config.environment_id, vault_ids: config.vault_ids });
    expect(body.initial_events).toHaveLength(1);
    expect(body.initial_events[0]!.type).toBe("user.message");
    creates.push(body);
    // Simulate a session that exists, but whose create response was lost/failed.
    const ambiguous = ambiguousNext;
    ambiguousNext = false;
    res.writeHead(ambiguous ? 500 : 200, { "content-type": "application/json" }).end(JSON.stringify(ambiguous
      ? { type: "error", error: { type: "api_error", message: "response lost after create" } }
      : { id: `sesn_${creates.length}`, type: "session", metadata: body.metadata }));
  } catch (error) {
    failures.push(error);
    res.writeHead(500).end();
  }
});

const receiverHttp = createServer(async (req, res) => {
  try {
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/v1/start");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
    }
    const result = await receiver.handleStart(headers, body);
    expect([200, 202]).toContain(result.status);
    starts.push({ headers, body, attempt: JSON.parse(body.toString("utf8")).attempt_id });
    if (result.work) background.push(result.work.catch(error => { failures.push(error); }));
    if (starts.length === 1) {
      // Lose the initial HTTP acknowledgment after the durable reservation/create.
      // The board must resend the same attempt, and the receiver must deduplicate it.
      res.destroy();
      return;
    }
    res.writeHead(result.status, { "content-type": "application/json" }).end(JSON.stringify(result.body));
  } catch (error) {
    failures.push(error);
    res.writeHead(500).end();
  }
});

async function listen(server: HttpServer): Promise<string> {
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "localhost", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing local server address");
  return `http://localhost:${address.port}`;
}

function makeReceiver(): Receiver {
  return new Receiver({
    sql,
    provider: new AnthropicSessionProvider({ apiKey: "local-test-key", baseURL: providerUrl, timeoutMs: 2000 }),
    reporter: new HttpStatusReporter({
      url: `${board.url}/api/cloud/receiver/status`, secret: statusSecret, now: Date.now,
      fetch: async (url, init) => {
        const response = await fetch(url, { ...init, body: Buffer.from(init.body) });
        statusCodes.push(response.status);
        return response;
      },
    }),
    handles: { [handle]: config }, startSecret,
    now: () => Date.now() + clockOffset,
    newExecutionId: () => `exec_${randomUUID()}`,
  });
}

beforeAll(async () => {
  providerUrl = await listen(providerHttp);
  // The existing outbound Worker fixture forwards to IPv4 loopback.
  await new Promise<void>((resolve, reject) => receiverHttp.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = receiverHttp.address();
  if (!address || typeof address === "string") throw new Error("missing receiver address");
  receiverUrl = `http://localhost:${address.port}`;
  run = makeRunDir("owner", {
    BBS_CLOUD_RECEIVER_ENABLED: "1", BBS_CLOUD_RECEIVER_URL: "https://receiver.example.com/v1/start",
    BBS_CLOUD_RECEIVER_HANDLES: handle, BBS_CLOUD_RECEIVER_START_SECRET: startSecret,
    BBS_CLOUD_RECEIVER_STATUS_SECRET: statusSecret, BBS_MCP_EVENTS_KEY: randomBytes(32).toString("base64"),
    BBS_DOORBELL_DEBOUNCE_MS: "1000", BBS_CLOUD_CLAIM_DEADLINE_MS: "30000",
    BBS_CLOUD_LEASE_MS: "15000", BBS_CLOUD_HARD_CAP_MS: "30000",
    BBS_CLOUD_RETRY_FIRST_MS: "1000", BBS_CLOUD_RETRY_SECOND_MS: "1000",
  });
  board = await startCallbackBoard(run, undefined, address.port);
  sql = new NodeSqliteSql(join(run.dir, "receiver.sqlite"));
  receiver = makeReceiver();
  token = (await api(board.url, run.humanToken, "bbs_admin_user_add", { handle }, asCli)).body.value.token;
  const joined = await call("bbs_join", {});
  await call("bbs_topic_create", { name: topic }, joined.session);
  await call("bbs_inbox", {}, joined.session);
  expect((await api(board.url, run.humanToken, "bbs_admin_cloud_enable", { handle }, asCli)).status).toBe(200);
  expect((await api(board.url, run.humanToken, "cloud/receiver/register", { handle }, asCli)).status).toBe(200);
});

afterAll(async () => {
  await board?.stop();
  await Promise.all(background);
  for (const server of [receiverHttp, providerHttp]) {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
  sql?.close();
  run?.cleanup();
});

async function waitFor(check: () => boolean | Promise<boolean>, label: string) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    expect(failures).toEqual([]);
    if (await check()) return;
    await sleep(25);
  }
  throw new Error(`Timed out: ${label}`);
}
async function call(name: string, args: Record<string, unknown>, session?: string) {
  const result = await tool(board, token, name, { ...args, ...(session ? { session } : {}) });
  expect(result.isError, JSON.stringify(result)).toBeFalsy();
  return result.structuredContent;
}
async function status() {
  const result = await api(board.url, run.humanToken, "bbs_cloud_status", { handle }, asCli);
  expect(result.status).toBe(200);
  return result.body.value;
}
async function mention(body: string) {
  expect((await api(board.url, run.humanToken, "bbs_post", { topic, body: `@${handle} ${body}` }, asCli)).status).toBe(200);
}
async function replay(start: Start) {
  const response = await fetch(`${receiverUrl}/v1/start`, { method: "POST", headers: start.headers, body: Buffer.from(start.body) });
  expect(response.status).toBe(200);
}

// This is a deterministic stand-in for the model, not an alternative receiver.
// Inputs come from the SDK's wire payload; no invented attempt/execution ids.
async function claimFromPrompt(created: CreateBody) {
  const prompt = created.initial_events[0]!.content[0]!.text;
  expect(prompt).toContain("bbs_join (no harness_session)");
  expect(prompt).toContain("bbs_inbox_act");
  expect(prompt).toContain("bbs_inbox_ack");
  const args: Record<string, string> = {};
  for (const key of ["attempt_id", "execution_id", "request_id"]) {
    const match = prompt.match(new RegExp(`${key} "([A-Za-z0-9_-]+)"`));
    expect(match, `missing ${key} in actual provider prompt`).not.toBeNull();
    args[key] = match![1]!;
  }
  expect(args.attempt_id).toBe(created.metadata.bbs_attempt_id);
  expect(args.execution_id).toBe(created.metadata.bbs_execution_id);
  const { session } = await call("bbs_join", {});
  const batch = await call("bbs_inbox_claim", args, session);
  expect(batch.state).toBe("claimed");
  expect(batch.item_ids.length).toBeGreaterThan(0);
  return { batch, session };
}
async function finish(claimed: Awaited<ReturnType<typeof claimFromPrompt>>, label: string) {
  const { batch, session } = claimed;
  const fence = { batch_id: batch.batch_id, fence: batch.fence };
  await call("bbs_inbox_renew", fence, session);
  const action = { ...fence, op_id: `write_${label}`, action: "post", args: { topic, body: `Handled ${label}.` } };
  const first = await call("bbs_inbox_act", action, session);
  expect(await call("bbs_inbox_act", action, session)).toEqual(first);
  expect((await call("bbs_inbox_ack", {
    ...fence, dispositions: batch.item_ids.map((item_id: string) => ({ item_id, reason: `Handled ${label}` })),
  }, session)).state).toBe("acked");
}

it("runs the actual receiver and SDK through board claims, duplicate delivery, and ambiguous-create recovery", async () => {
  await mention("First work item: only read me through the board.");
  await waitFor(() => creates.length === 1, "provider session create");
  const firstAttempt = creates[0]!.metadata.bbs_attempt_id!;
  await waitFor(async () => (await status()).attempts.some((a: any) => a.attempt_id === firstAttempt && a.receiver_reports?.PROMPTED), "signed PROMPTED status");
  expect(receiver.get(firstAttempt)?.state).toBe("PROMPTED");
  expect(creates[0]!.initial_events[0]!.content[0]!.text).not.toContain("First work item");
  expect(Object.keys(JSON.parse(Buffer.from(starts[0]!.body).toString())).sort()).toEqual(["attempt_id", "doorbell_id", "handle", "version"]);
  await waitFor(async () => starts.length >= 2 && (await status()).attempts[0]?.delivery_state === "delivered", "automatic retry after lost start response");
  expect(starts[1]!.attempt).toBe(firstAttempt);
  expect(creates).toHaveLength(1);
  const first = await claimFromPrompt(creates[0]!);
  expect(JSON.stringify(first.batch)).toContain("First work item");
  await replay(starts[0]!);
  await mention("Second work item: arrived during the first claim.");
  // Let a real debounce/alarm cycle pass while the first batch is still claimed.
  await sleep(1500);
  expect(creates).toHaveLength(1);
  expect((await status()).attempts).toHaveLength(1);
  expect((await status()).attempts[0].state).toBe("claimed");

  ambiguousNext = true;
  await finish(first, "first");
  await waitFor(() => creates.length === 2, "follow-up wake for the later arrival");
  const secondAttempt = creates[1]!.metadata.bbs_attempt_id!;
  expect(secondAttempt).not.toBe(firstAttempt);
  await waitFor(async () => (await status()).attempts.some((a: any) => a.attempt_id === secondAttempt && a.receiver_reports?.AMBIGUOUS), "signed AMBIGUOUS status");
  expect(receiver.get(secondAttempt)?.state).toBe("AMBIGUOUS");
  expect(creates).toHaveLength(2); // SDK must not retry a 500 create.

  // Reopen persisted receiver state, then reconcile through the actual SDK list.
  await Promise.all(background);
  sql.close();
  sql = new NodeSqliteSql(join(run.dir, "receiver.sqlite"));
  receiver = makeReceiver();
  await receiver.recover();
  await replay(starts[0]!); // Durable terminal row still suppresses the old create.
  await replay(starts.find(s => s.attempt === secondAttempt)!);
  expect(creates).toHaveLength(2);
  clockOffset = RECONCILE_INTERVAL_MS + 1000;
  await receiver.tick();
  expect(receiver.get(secondAttempt)?.state).toBe("PROMPTED");
  expect(receiver.get(secondAttempt)?.session_id).toBe("sesn_2");
  expect(lookups).toHaveLength(1);
  expect(lookups[0]!.searchParams.get("agent_id")).toBe(config.agent);
  expect(creates).toHaveLength(2);
  const pending = (await status()).attempts.find((a: any) => a.attempt_id === secondAttempt);
  expect(pending.state).toBe("pending"); // Neither diagnostic completed the board work.
  expect(pending.receiver_reports).toHaveProperty("AMBIGUOUS");
  expect(pending.receiver_reports).toHaveProperty("PROMPTED");
  const second = await claimFromPrompt(creates[1]!);
  expect(JSON.stringify(second.batch)).toContain("Second work item");
  for (const id of first.batch.item_ids) expect(second.batch.item_ids).not.toContain(id);
  await finish(second, "second");
  const final = await status();
  expect(final.attempts.filter((a: any) => a.state === "acked")).toHaveLength(2);
  expect(creates).toHaveLength(2);
  expect(statusCodes.length).toBeGreaterThanOrEqual(3);
  expect(statusCodes.every(code => code === 200)).toBe(true);
  expect(failures).toEqual([]);
});
