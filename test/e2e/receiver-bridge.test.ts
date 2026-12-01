// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, makeRunDir, sleep, type RunDir, type Server } from "./harness.ts";
import { asCli, startCallbackBoard, tool } from "./mcp-inbox-helpers.ts";

const handle = "receiver-coordinator";
const otherHandle = "receiver-other";
const startSecret = randomBytes(24).toString("hex");
const statusSecret = randomBytes(24).toString("hex");
const transport = "claude-managed-agents";

/** Independent implementation of the receiver contract, not the Worker's signing helper. */
function framedMac(secret: string, purpose: "start" | "status", timestamp: string, target: string, body: string): string {
  const framed = ["v1", purpose, timestamp, target, transport, body].map((value) => {
    const bytes = Buffer.from(value, "utf8");
    const size = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    return Buffer.concat([size, bytes]);
  });
  return createHmac("sha256", Buffer.from(secret, "utf8")).update(Buffer.concat(framed)).digest("hex");
}

interface StartPointer { version: 1; attempt_id: string; handle: string; doorbell_id: string }
let run: RunDir;
let board: Server;
let token: string;
let session: string;
const starts: StartPointer[] = [];
const failures: string[] = [];

// Header names and encoding below are pinned by the receiver v1 wire contract.
const TIMESTAMP_HEADER = "bbs-timestamp";
const SIGNATURE_HEADER = "bbs-signature";
const receiver = createServer(async (request, response) => {
  try {
    expect(request.url).toBe("/v1/start");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    const pointer = JSON.parse(body) as StartPointer;
    expect(request.headers["bbs-signature-version"]).toBe("v1");
    expect(request.headers["bbs-handle"]).toBe(pointer.handle);
    expect(request.headers["bbs-transport"]).toBe(transport);
    const timestamp = String(request.headers[TIMESTAMP_HEADER] ?? "");
    const received = Buffer.from(String(request.headers[SIGNATURE_HEADER] ?? ""), "hex");
    const expected = Buffer.from(framedMac(startSecret, "start", timestamp, pointer.handle, body), "hex");
    if (!timestamp || received.length !== expected.length || !timingSafeEqual(received, expected)) {
      throw new Error("receiver rejected start signature");
    }
    starts.push(pointer);
    response.writeHead(202, { "content-type": "application/json" }).end('{"state":"RESERVED"}');
  } catch (error) {
    failures.push(String(error));
    response.writeHead(400).end();
  }
});

beforeAll(async () => {
  await new Promise<void>((resolve, reject) => receiver.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = receiver.address();
  if (!address || typeof address === "string") throw new Error("missing receiver port");
  run = makeRunDir("owner", {
    BBS_CLOUD_RECEIVER_ENABLED: "1",
    BBS_CLOUD_RECEIVER_URL: "https://receiver.example.com/v1/start",
    BBS_CLOUD_RECEIVER_HANDLES: `${handle},${otherHandle}`,
    BBS_CLOUD_RECEIVER_START_SECRET: startSecret,
    BBS_CLOUD_RECEIVER_STATUS_SECRET: statusSecret,
    BBS_MCP_EVENTS_KEY: randomBytes(32).toString("base64"),
    BBS_DOORBELL_DEBOUNCE_MS: "1000",
    BBS_CLOUD_CLAIM_DEADLINE_MS: "15000",
    BBS_CLOUD_LEASE_MS: "10000",
    BBS_CLOUD_HARD_CAP_MS: "20000",
    BBS_CLOUD_RETRY_FIRST_MS: "1000",
    BBS_CLOUD_RETRY_SECOND_MS: "1000",
  });
  board = await startCallbackBoard(run, undefined, address.port);
  token = (await api(board.url, run.humanToken, "bbs_admin_user_add", { handle }, asCli)).body.value.token;
  session = (await agentCall("bbs_join", {})).session;
  await agentCall("bbs_topic_create", { name: "receiver-work" });
  await agentCall("bbs_inbox", {});
  expect((await api(board.url, run.humanToken, "bbs_admin_cloud_enable", { handle }, asCli)).status).toBe(200);
});

afterAll(async () => {
  await board?.stop();
  receiver.closeAllConnections();
  if (receiver.listening) await new Promise<void>((resolve) => receiver.close(() => resolve()));
  run?.cleanup();
});

async function state() {
  const result = await api(board.url, run.humanToken, "bbs_cloud_status", { handle }, asCli);
  expect(result.status).toBe(200);
  return result.body.value;
}

async function agentCall(name: string, args: Record<string, unknown>) {
  const result = await tool(board, token, name, { ...(session ? { session } : {}), ...args });
  expect(result.isError, JSON.stringify(result)).toBeFalsy();
  return result.structuredContent;
}

async function report(body: Record<string, unknown>, options: { secret?: string; timestamp?: string; signature?: string; headerHandle?: string } = {}) {
  const text = JSON.stringify(body);
  const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000));
  const signedHandle = options.headerHandle ?? String(body.handle);
  return fetch(`${board.url}/api/cloud/receiver/status`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "bbs-signature-version": "v1",
      "bbs-handle": signedHandle,
      "bbs-transport": transport,
      [TIMESTAMP_HEADER]: timestamp,
      [SIGNATURE_HEADER]: options.signature ?? framedMac(options.secret ?? statusSecret, "status", timestamp, signedHandle, text),
    },
    body: text,
  });
}

describe("signed receiver bridge through the real Worker", () => {
  it("registers only approved receiver handles and dispatches a signed pointer without MCP Events enabled", async () => {
    const path = "cloud/receiver/register";
    expect((await api(board.url, undefined, path, { handle })).status).toBe(401);
    expect((await api(board.url, token, path, { handle }, asCli)).status).toBe(403);
    expect((await api(board.url, run.humanToken, path, { handle, url: "https://untrusted.example.com/v1/start" }, asCli)).status).toBe(400);
    expect((await api(board.url, run.humanToken, path, { handle: "unlisted" }, asCli)).status).toBe(400);
    const registered = await api(board.url, run.humanToken, path, { handle }, asCli);
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    expect(JSON.stringify(registered.body)).not.toContain(startSecret);
    const content = "Synthetic receiver-only work. Keep this message out of the start request.";
    expect((await api(board.url, run.humanToken, "bbs_post", { topic: "receiver-work", body: content }, asCli)).status).toBe(200);
    const deadline = Date.now() + 10000;
    while (starts.length === 0 && Date.now() < deadline) {
      expect(failures).toEqual([]);
      await sleep(50);
    }
    expect(failures).toEqual([]);
    expect(starts).toHaveLength(1);
    expect(Object.keys(starts[0]!).sort()).toEqual(["attempt_id", "doorbell_id", "handle", "version"]);
    expect(starts[0]).toMatchObject({ version: 1, handle });
    expect(JSON.stringify(starts)).not.toContain(content);
    let recorded = await state();
    while (recorded.attempts[0]?.delivery_state !== "delivered" && Date.now() < deadline) {
      await sleep(20);
      recorded = await state();
    }
    expect(recorded.attempts[0]).toMatchObject({ state: "pending", delivery_state: "delivered" });
  });

  it("rejects invalid diagnostics, records valid reports without acknowledging, then fences a real static-token workflow", async () => {
    const attempt = starts[0]!;
    const body = { version: 1, attempt_id: attempt.attempt_id, handle, state: "PROMPTED", execution_id: "receiver-execution", session_id: "provider-session", error: null };
    const before = await state();
    for (const options of [
      { signature: "00".repeat(32) },
      { secret: startSecret },
      { timestamp: String(Math.floor(Date.now() / 1000) - 301) },
    ]) expect((await report(body, options)).status).toBeGreaterThanOrEqual(400);
    expect((await report({ ...body, handle: otherHandle }, { headerHandle: handle })).status).toBeGreaterThanOrEqual(400);
    const otherAttempt = await report({ ...body, handle: otherHandle });
    expect(otherAttempt.status).toBe(200);
    expect(await otherAttempt.json()).toMatchObject({ ok: true, value: { disposition: "ignored" } });
    expect((await report({ ...body, error: "x".repeat(10000) })).status).toBeGreaterThanOrEqual(400);
    expect((await report({ ...body, error: "x".repeat(17000) })).status).toBe(413);
    expect(await state()).toEqual(before);

    const accepted = await report(body);
    expect(accepted.status).toBe(200);
    const after = await state();
    expect(after.attempts[0].state).toBe("pending");
    expect(after.attempts[0].receiver_reports.PROMPTED).toHaveProperty("received_at");
    expect(JSON.stringify(after)).not.toContain("provider-session");
    expect(JSON.stringify(after)).not.toContain("receiver-execution");
    expect((await report(body)).status).toBe(200);
    expect(await state()).toEqual(after);

    const batch = await agentCall("bbs_inbox_claim", {
      attempt_id: attempt.attempt_id, execution_id: "receiver-execution", request_id: "receiver-claim",
    });
    expect(batch.state).toBe("claimed");
    expect((await tool(board, token, "bbs_join", {})).isError).toBe(true);
    await agentCall("bbs_inbox_renew", { batch_id: batch.batch_id, fence: batch.fence });
    await agentCall("bbs_inbox_act", {
      batch_id: batch.batch_id, fence: batch.fence, op_id: "receiver-route", action: "post",
      args: { topic: "receiver-work", body: "Receiver routing recorded." },
    });
    const acknowledged = await agentCall("bbs_inbox_ack", {
      batch_id: batch.batch_id, fence: batch.fence,
      dispositions: (batch.item_ids as string[]).map(item_id => ({ item_id, reason: "Recorded by receiver-route" })),
    });
    expect(acknowledged.state).toBe("acked");
    const finished = await state();
    expect(finished.attempts[0].state).toBe("acked");
    expect((await report({ ...body, state: "FAILED", error: "Late provider failure" })).status).toBe(200);
    expect(await state()).toEqual(finished);
    const log = readFileSync(board.logFile, "utf8");
    expect(log).not.toContain(startSecret);
    expect(log).not.toContain(statusSecret);
  });
});
