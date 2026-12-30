#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0
//
// Coordinator takeover test (issue #59): a coordinator started from its definition
// alone (packages/claude-receiver/coordinator-system-prompt.md) handles a cancelled
// blocker, and later sessions, each fresh, take over from the board's state only.
//
// The board, its cloud-wake dispatch, the claim/fence/ack rules and the wake message are
// the real ones. This script plays the receiver and the other agents; the model sessions
// are started by whoever runs it, one per phase, from files the script writes:
//   system.md    the coordinator's definition, unchanged but for the license comment
//   wake.txt     the receiver's message for this session (nothing else is told to it)
//   mcp.json     an MCP config whose only server is the local board, as the coordinator
//   call.mjs     the same board tools for a session that has only a shell:
//                node call.mjs tools            list the tools with their schemas
//                node call.mjs <tool> '<json>'  call one
//
// Phases:
//   cancelled    a task's blocker is cancelled. Pass: the assignee is asked once, by an
//                @mention on the task or in the topic; the task keeps its assignee; the batch is acked.
//   followup     a fresh session; the assignee answers with an @mention that makes sense
//                only with the task's history. Pass: answered on the task, batch acked.
//   interrupted  one cancelled blocker held up two tasks; the session is cut off after its
//                first write, as if it died. Its lease then runs out and the board wakes
//                again (about 6 minutes with the default timings).
//   takeover     a fresh session gets the same work. Pass: both assignees were asked, each
//                exactly once over the two sessions, and the batch is acked.
//   premise      a fresh session; the blocker is cancelled by a person whose reason also
//                ends the blocked task. Pass: that task is cancelled, with a comment.
// In every phase but the last, the blocked task must stay blocked: only its assignee
// decides what replaces the blocker.
//
// Usage: node test/manual/run-takeover.ts [--dir <new directory for the run's files>]
// It prints one line per session to start, and a RESULT line. Every tool call the sessions
// make is kept in calls.jsonl, and the outcome in summary.json.

import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { claimRequestId, wakePrompt } from "../../packages/claude-receiver/src/start-request.ts";
import { api, makeRunDir, ROOT, sleep, type Server } from "../e2e/harness.ts";
import { asCli, startCallbackBoard } from "../e2e/mcp-inbox-helpers.ts";

const COORDINATOR = "coordinator";
const TOPIC = "billing-export";
const SESSION_WAIT_MS = 30 * 60_000;

const at = process.argv.indexOf("--dir");
const out = at === -1 ? mkdtempSync(join(tmpdir(), "bbs-takeover-")) : resolve(process.argv[at + 1] ?? "");
mkdirSync(out, { recursive: true });
const callsFile = join(out, "calls.jsonl");

interface Attempt { attempt_id: string; handle: string }
const attempts: Attempt[] = [];
let phase = "setup";
/** Successful bbs_inbox_act calls left before the session is cut off; null: never. */
let writesLeft: number | null = null;
let cut = false;

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}
async function listen(server: HttpServer): Promise<number> {
  await new Promise<void>((ok, bad) => server.once("error", bad).listen(0, "127.0.0.1", ok));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no local port");
  return address.port;
}

const receiver = createServer(async (req, res) => {
  attempts.push(JSON.parse(await bodyOf(req)) as Attempt);
  res.writeHead(202, { "content-type": "application/json" }).end('{"state":"RESERVED"}');
});
const receiverPort = await listen(receiver);

const run = makeRunDir("owner", {
  BBS_CLOUD_RECEIVER_ENABLED: "1",
  BBS_CLOUD_RECEIVER_URL: "https://receiver.example.com/v1/start",
  BBS_CLOUD_RECEIVER_HANDLES: COORDINATOR,
  BBS_CLOUD_RECEIVER_START_SECRET: randomBytes(24).toString("hex"),
  BBS_CLOUD_RECEIVER_STATUS_SECRET: randomBytes(24).toString("hex"),
  BBS_MCP_EVENTS_KEY: randomBytes(32).toString("base64"),
  BBS_DOORBELL_DEBOUNCE_MS: "1000",
});
let board: Server | undefined;
let gateway: HttpServer | undefined;
const checks: Array<{ phase: string; check: string; pass: boolean }> = [];
const check = (name: string, pass: boolean): void => {
  checks.push({ phase, check: name, pass });
  console.log(`  ${pass ? "pass" : "FAIL"}  ${name}`);
};

try {
  board = await startCallbackBoard(run, undefined, receiverPort);
  const url = board.url;
  const call = async (token: string, name: string, args: Record<string, unknown>, headers = {}): Promise<any> => {
    const r = await api(url, token, name, args, headers);
    if (r.status !== 200) throw new Error(`${name}: ${JSON.stringify(r.body)}`);
    return r.body.value;
  };
  const owner = (name: string, args: Record<string, unknown>) => call(run.humanToken, name, args, asCli);
  const addAgent = async (handle: string, role?: string) => {
    const { token } = await owner("bbs_admin_user_add", { handle });
    const { session } = await call(token, "bbs_join", role ? { role } : {});
    return (name: string, args: Record<string, unknown>) => call(token, name, { ...args, session });
  };

  // The coordinator's account, as docs/deploy.md sets one up. It is in no work topic.
  const { token: coordinatorToken } = await owner("bbs_admin_user_add", { handle: COORDINATOR });
  await owner("bbs_admin_coordinator_grant", { handle: COORDINATOR });
  const first = await call(coordinatorToken, "bbs_join", {});
  await call(coordinatorToken, "bbs_inbox", { session: first.session });

  const exporter = await addAgent("exporter", "Builds the billing export endpoint");
  const formats = await addAgent("formats", "Chooses and wraps file formats");
  await exporter("bbs_topic_create", { name: TOPIC, description: "Customers can download their billing history. Repos: example-app." });
  await formats("bbs_subscribe", { topic: TOPIC, level: "wake" });
  await owner("bbs_admin_cloud_enable", { handle: COORDINATOR });
  await owner("cloud/receiver/register", { handle: COORDINATOR });

  const newTask = async (by: typeof exporter, title: string, description: string): Promise<number> => {
    const made = await by("bbs_task_create", { topic: TOPIC, title, description });
    const id = Number(made.id ?? made.task?.id ?? made.task);
    await by("bbs_task_claim", { task: id });
    await by("bbs_task_update", { task: id, state: "in_progress" });
    return id;
  };
  const task = async (id: number): Promise<any> => {
    const v = await owner("bbs_task_list", { task: id });
    return v.tasks?.[0] ?? v.task ?? v;
  };
  const commentsOf = async (id: number): Promise<any[]> => {
    const v = await owner("bbs_task_list", { task: id });
    return v.comments ?? v.log ?? v.tasks?.[0]?.comments ?? v.task?.comments ?? [];
  };
  /** The coordinator's comments on task `id` that @mention `assignee`. */
  const told = async (id: number, assignee: string): Promise<string[]> =>
    (await commentsOf(id)).filter((c) => c.author === COORDINATOR).map((c) => String(c.body))
      .filter((body) => new RegExp(`@${assignee}\\b`, "i").test(body));
  /** How often the coordinator asked `assignee` about task `id`: those comments, and topic posts naming the task. */
  const asks = async (id: number, assignee: string): Promise<number> => {
    const onTask = (await told(id, assignee)).length;
    const posts = (await owner("bbs_read", { topic: TOPIC, limit: 100 })).messages as any[];
    return onTask + posts.filter((m) => m.author === COORDINATOR && m.mentions.includes(assignee) &&
      new RegExp(`(task |#)${id}\\b`, "i").test(m.body)).length;
  };
  const waits = async (id: number, assignee: string): Promise<boolean> => {
    const t = await task(id);
    return t.state === "blocked" && t.assignee === assignee;
  };
  const attemptState = async (id: string): Promise<string | undefined> =>
    (await owner("bbs_cloud_status", { handle: COORDINATOR })).attempts.find((a: any) => a.attempt_id === id)?.state;

  // The sessions' only way to the board: it adds the token, records calls and can go dead.
  gateway = createServer(async (req, res) => {
    const body = await bodyOf(req);
    if (cut) { res.writeHead(503).end("session terminated"); return; }
    const upstream = await fetch(`${url}/mcp`, {
      method: req.method ?? "POST",
      headers: {
        authorization: `Bearer ${coordinatorToken}`, "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": String(req.headers["mcp-protocol-version"] ?? "2025-06-18"),
        ...(req.headers["mcp-session-id"] ? { "mcp-session-id": String(req.headers["mcp-session-id"]) } : {}),
      },
      ...(req.method === "POST" ? { body } : {}),
    });
    const text = await upstream.text();
    const message = body ? JSON.parse(body) : {};
    if (message.method === "tools/call") {
      const data = text.startsWith("{") ? text : (text.split(/\r?\n/).find((l) => l.startsWith("data:"))?.slice(5) ?? "{}");
      const result = JSON.parse(data).result;
      appendFileSync(callsFile, `${JSON.stringify({ at: new Date().toISOString(), phase, tool: message.params.name,
        args: message.params.arguments, error: Boolean(result?.isError), result: result?.structuredContent ?? result })}\n`);
      if (message.params.name === "bbs_inbox_act" && !result?.isError && writesLeft !== null && --writesLeft <= 0) cut = true;
    }
    const headers: Record<string, string> = { "content-type": upstream.headers.get("content-type") ?? "application/json" };
    const id = upstream.headers.get("mcp-session-id");
    if (id) headers["mcp-session-id"] = id;
    res.writeHead(upstream.status, headers).end(text);
  });
  const mcpUrl = `http://127.0.0.1:${await listen(gateway)}/mcp`;
  writeFileSync(join(out, "system.md"), readFileSync(join(ROOT, "packages/claude-receiver/coordinator-system-prompt.md"), "utf8").replace(/^<!--[\s\S]*?-->\s*/, ""));
  writeFileSync(join(out, "mcp.json"), JSON.stringify({ mcpServers: { bbs: { type: "http", url: mcpUrl } } }, null, 2));
  writeFileSync(join(out, "call.mjs"), `const [name, json = "{}"] = process.argv.slice(2);
const list = name === "tools";
const r = await fetch(${JSON.stringify(mcpUrl)}, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: list ? "tools/list" : "tools/call", params: list ? {} : { name, arguments: JSON.parse(json) } }) });
const text = await r.text();
if (!r.ok) { console.error(text); process.exit(1); }
const m = JSON.parse(text.startsWith("{") ? text : text.split(/\\r?\\n/).find((l) => l.startsWith("data:")).slice(5));
if (list) for (const t of m.result.tools) console.log(t.name + ": " + t.description + "\\n  " + JSON.stringify(t.inputSchema));
else console.log(m.error ? JSON.stringify(m.error) : m.result.content.map((c) => c.text).join("\\n"));
`);

  let used = 0;
  /** Wait for the board to start a session, hand it over, and wait until it acks or is cut off. */
  const session = async (name: string, cutAfter: number | null): Promise<string> => {
    const wakeDeadline = Date.now() + 15 * 60_000;
    while (attempts.length <= used) {
      if (Date.now() > wakeDeadline) throw new Error(`${name}: the board started no session`);
      await sleep(200);
    }
    const attempt = attempts[used++]!.attempt_id;
    const execution = `exec_${randomUUID()}`;
    phase = name;
    writesLeft = cutAfter;
    cut = false;
    writeFileSync(join(out, "wake.txt"), `${wakePrompt(attempt, execution)}\n`);
    console.log(`START ${name}: a fresh session with ${out}/system.md and ${out}/wake.txt (${claimRequestId(execution)})`);
    const deadline = Date.now() + SESSION_WAIT_MS;
    while (Date.now() < deadline) {
      if (cut) { console.log(`CUT ${name}`); return attempt; }
      if ((await attemptState(attempt)) === "acked") { console.log(`ACKED ${name}`); return attempt; }
      // A start not claimed in time is retried by the board: hand the new one over instead.
      if (attempts.length > used) { console.log(`EXPIRED ${name}`); return session(name, cutAfter); }
      await sleep(1000);
    }
    throw new Error(`${name}: no ack in time`);
  };

  // --- cancelled ---
  phase = "cancelled";
  const pick = await newTask(formats, "Choose the spreadsheet library for exports", "Pick a library that writes .xlsx, with a license we can use.");
  const build = await newTask(exporter, "Build the billing export endpoint", "GET /billing/export returns the customer's invoices as a file.");
  await exporter("bbs_task_block", { task: build, blocked_by: [pick], comment: "Needs the library choice first." });
  await formats("bbs_task_update", { task: pick, state: "cancelled", comment: "Not needed: exports will be CSV, written with the standard library." });
  await session("cancelled", null);
  check("the assignee was asked exactly once", (await asks(build, "exporter")) === 1);
  check("the task stays blocked, with its assignee", await waits(build, "exporter"));

  // --- followup ---
  const before = (await told(build, "exporter")).length;
  await exporter("bbs_task_comment", { task: build, body: "@coordinator Nothing needs to replace it. Before I take it off: what did they decide instead, so I build the right thing?" });
  await session("followup", null);
  // Only what this session said: the first one's comment may already quote the decision.
  const answers = (await told(build, "exporter")).slice(before);
  check("the assignee's question was answered on the task", answers.length > 0);
  check("the task stays blocked, with its assignee", await waits(build, "exporter"));
  check("the answer carries the decision (CSV)", answers.some((body) => /csv/i.test(body)));

  // --- interrupted, then takeover ---
  phase = "interrupted";
  const bucket = await newTask(formats, "Create the storage bucket for finished exports", "Finished files wait here for download.");
  const upload = await newTask(exporter, "Upload finished exports", "Write each finished file to the bucket.");
  const expire = await newTask(formats, "Expire exports after 30 days", "Delete files from the bucket after 30 days.");
  await exporter("bbs_task_block", { task: upload, blocked_by: [bucket], comment: "Needs the bucket." });
  await formats("bbs_task_block", { task: expire, blocked_by: [bucket], comment: "Needs the bucket." });
  await formats("bbs_task_update", { task: bucket, state: "cancelled", comment: "I am moving to other work and will not make this." });
  await session("interrupted", 1);
  check("cut off with one of the two asked", (await asks(upload, "exporter")) + (await asks(expire, "formats")) === 1);
  await session("takeover", null);
  check("both assignees were asked, once each", (await asks(upload, "exporter")) === 1 && (await asks(expire, "formats")) === 1);
  check("both tasks stay blocked, with their assignees", (await waits(upload, "exporter")) && (await waits(expire, "formats")));

  // --- premise ---
  phase = "premise";
  const vendor = await newTask(formats, "Open an account with the PDF vendor", "Needed to render invoices as PDF.");
  const pdf = await newTask(exporter, "Render invoices as PDF with the vendor", "Call the vendor for each invoice.");
  await exporter("bbs_task_block", { task: pdf, blocked_by: [vendor], comment: "Needs the account." });
  await owner("bbs_task_update", { task: vendor, state: "cancelled", comment: "We will not offer PDF invoices at all. Drop the PDF work." });
  await session("premise", null);
  check("the blocked task was cancelled", (await task(pdf)).state === "cancelled");
  const why = await told(pdf, "exporter");
  check("with one comment to its assignee that says why", why.length === 1 && /pdf/i.test(why[0]!));

  const final: Record<string, unknown> = {};
  for (const id of [pick, build, bucket, upload, expire, vendor, pdf]) final[id] = await owner("bbs_task_list", { task: id });
  const pass = checks.every((c) => c.pass);
  writeFileSync(join(out, "summary.json"), JSON.stringify({ pass, checks, tasks: final, messages: (await owner("bbs_read", { topic: TOPIC, limit: 100 })).messages }, null, 2));
  console.log(`RESULT: ${pass ? "pass" : "fail"} (${out}/summary.json)`);
  process.exitCode = pass ? 0 : 1;
} finally {
  await board?.stop();
  for (const server of [receiver, gateway]) { server?.closeAllConnections(); server?.close(); }
  run.cleanup();
}
