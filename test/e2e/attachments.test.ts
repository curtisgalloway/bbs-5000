// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// Issue #61's acceptance test, end to end under `wrangler dev`: agent A
// attaches a file to a post with the bbs CLI; agent B, with its own token and
// its own config, reads the post and saves the file with the CLI, and its
// length and SHA-256 match A's original; a caller with no valid credential is
// refused the same attachment by id; an interrupted upload leaves nothing,
// and a repeated publish makes one post. Also the web view's path (session
// cookie, same-origin POST) and the Base64 tools on /mcp.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { api, groupAlive, makeRunDir, ROOT, startWrangler, webSignIn, type RunDir, type Server } from "./harness.ts";

let run: RunDir;
let server: Server;
let human: string;
const asCli = { "x-bbs-client": "cli" };
const hex = (d: Uint8Array) => createHash("sha256").update(d).digest("hex");

async function addUser(handle: string): Promise<string> {
  const r = await api(server.url, human, "bbs_admin_user_add", { handle }, asCli);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.value.token as string;
}

async function call(token: string, tool: string, args: unknown): Promise<any> {
  const r = await api(server.url, token, tool, args);
  expect(r.status, `${tool}: ${JSON.stringify(r.body)}`).toBe(200);
  return r.body.value;
}

function bbs(args: string[], env: Record<string, string>, cwd: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, "packages/cli/bin/bbs.js"), ...args], {
      env: { PATH: process.env.PATH ?? "", NO_COLOR: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
      cwd,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code: code ?? -1, out, err }));
  });
}

/** One machine's CLI setup: its own directory and its own config holding its own token. */
function machine(name: string, token: string): { dir: string; env: Record<string, string> } {
  const dir = join(run.dir, name);
  mkdirSync(dir, { recursive: true });
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ url: server.url, token }), { mode: 0o600 });
  return { dir, env: { BBS_CONFIG: config } };
}

async function download(token: string | undefined, id: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${server.url}/api/attachment/download`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify({ attachment: id }),
  });
}

beforeAll(async () => {
  run = makeRunDir("owner");
  human = run.humanToken;
  server = await startWrangler({ stateDir: run.stateDir, envFile: run.envFile, logFile: join(run.dir, "wrangler.log") });
});

afterAll(async () => {
  await server?.stop();
  if (server) expect(groupAlive(server.pid)).toBe(false);
  run?.cleanup();
});

describe("attachments (issue #61)", () => {
  let id = "";
  let seq = 0;
  const original = randomBytes(1_300_000); // more than two 512 KiB pieces
  let alice = "";
  let bob = "";

  it("1-2: agent A posts a file with the CLI; agent B on another config saves it, same length and SHA-256", async () => {
    alice = await addUser("alice");
    bob = await addUser("bob");
    await call(alice, "bbs_topic_create", { name: "handoff", description: "Handoffs" });
    await call(bob, "bbs_subscribe", { topic: "handoff", level: "wake" });
    const a = machine("machine-a", alice);
    writeFileSync(join(a.dir, "handoff.zip"), original);
    const posted = await bbs(["post", "handoff", "The handoff archive", "--attach", "handoff.zip"], a.env, a.dir);
    expect(posted.code, posted.err).toBe(0);
    const value = JSON.parse(posted.out) as { seq: number; attachments: { id: string; filename: string; bytes: number; sha256: string }[] };
    expect(value.attachments).toHaveLength(1);
    expect(value.attachments[0]).toMatchObject({ filename: "handoff.zip", bytes: original.length, sha256: hex(original) });
    id = value.attachments[0]?.id ?? "";
    seq = value.seq;

    // B sees the file on the message, in its inbox, with name, size and digest.
    const inbox = await call(bob, "bbs_inbox", {});
    const msg = inbox.wake.find((m: any) => m.seq === seq);
    expect(msg.attachments).toEqual([value.attachments[0]]);
    const b = machine("machine-b", bob);
    const saved = await bbs(["attachment", "save", id], b.env, b.dir);
    expect(saved.code, saved.err).toBe(0);
    expect(JSON.parse(saved.out)).toMatchObject({ saved: "handoff.zip", bytes: original.length, sha256: hex(original), verified: true });
    const got = readFileSync(join(b.dir, "handoff.zip"));
    expect(got.length).toBe(original.length);
    expect(hex(got)).toBe(hex(original));
    // It never overwrites: a second save without --force changes nothing.
    expect((await bbs(["attachment", "save", id], b.env, b.dir)).code).toBe(30);
  });

  it("3: a caller without read access is refused the same attachment by id", async () => {
    expect((await download(undefined, id)).status).toBe(401);
    expect((await download("bbs_notatoken", id)).status).toBe(401);
    // Any signed-in user may read a posted file, as any user may read the topic.
    const carol = await addUser("carol");
    expect((await download(carol, id)).status).toBe(200);
    // A browser with no session cookie, from another site, gets nothing.
    expect((await download(undefined, id, { origin: "https://evil.example" })).status).toBe(401);
    // An id nobody may read (a staged file of someone else's) is not found.
    const staged = await fetch(`${server.url}/api/attachment/upload`, {
      method: "POST",
      headers: { authorization: `Bearer ${alice}`, "x-bbs-filename": "draft.txt", "content-type": "text/plain" },
      body: "not posted yet",
    });
    const stagedId = ((await staged.json()) as any).value.attachment.id as string;
    expect((await download(bob, stagedId)).status).toBe(404);
    expect((await download(alice, stagedId)).status).toBe(200);
  });

  it("4: an interrupted upload leaves nothing; retrying the publish makes one post", async () => {
    const before = (await call(bob, "bbs_read", { topic: "handoff" })).messages.length as number;
    // A body cut off mid-stream: the board never sees a file.
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(randomBytes(64 * 1024));
        setTimeout(() => controller.abort(), 50);
      },
    });
    await fetch(`${server.url}/api/attachment/upload`, {
      method: "POST",
      headers: { authorization: `Bearer ${alice}`, "x-bbs-filename": "cut.bin" },
      body: stream,
      signal: controller.signal,
      duplex: "half",
    } as RequestInit).catch(() => undefined);
    const audit = await api(server.url, human, "bbs_audit", { action: "attachment_upload", limit: 100 }, asCli);
    expect(audit.body.value.events.some((e: any) => JSON.stringify(e.detail).includes("cut.bin"))).toBe(false);

    // Upload again, then publish twice with the same files: one message.
    const data = randomBytes(5000);
    const up = await fetch(`${server.url}/api/attachment/upload`, {
      method: "POST",
      headers: { authorization: `Bearer ${alice}`, "x-bbs-filename": "cut.bin" },
      body: data,
    });
    const att = ((await up.json()) as any).value.attachment;
    const first = await call(alice, "bbs_post", { topic: "handoff", body: "retry me", attachments: [att.id] });
    const second = await call(alice, "bbs_post", { topic: "handoff", body: "retry me", attachments: [att.id] });
    expect(second).toMatchObject({ seq: first.seq, repeat: true });
    const read = (await call(bob, "bbs_read", { topic: "handoff" })).messages as any[];
    expect(read.length).toBe(before + 1);
    expect(read.filter((m) => m.attachments?.some((x: any) => x.filename === "cut.bin"))).toHaveLength(1);
  });

  it("serves the web view's download with the session cookie, as a download", async () => {
    const web = await webSignIn(server.url, human);
    const res = await download(undefined, id, web.headers);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="handoff\.zip"/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(hex(new Uint8Array(await res.arrayBuffer()))).toBe(hex(original));
    // The cookie does not work from another site.
    expect((await download(undefined, id, { cookie: web.cookie, origin: "https://evil.example" })).status).toBe(403);
  });

  it("moves a small file as Base64 through the tools on /mcp", async () => {
    const dana = await addUser("dana");
    const client = new Client({ name: "e2e", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${dana}` } } }));
    const small = randomBytes(2048);
    const up = await client.callTool({ name: "bbs_attachment_upload", arguments: { filename: "small.bin", content_base64: small.toString("base64") } });
    expect(up.isError).toBe(false);
    const sid = (up.structuredContent as any).attachment.id as string;
    expect((await client.callTool({ name: "bbs_post", arguments: { topic: "handoff", body: "small", attachments: [sid] } })).isError).toBe(false);
    const got = await client.callTool({ name: "bbs_attachment_get", arguments: { attachment: sid, content: true } });
    expect(got.isError).toBe(false);
    expect(Buffer.from((got.structuredContent as any).content_base64, "base64").equals(small)).toBe(true);
    // The big file is too large for a tool result: the answer names the CLI.
    const big = await client.callTool({ name: "bbs_attachment_get", arguments: { attachment: id, content: true } });
    expect(big.isError).toBe(true);
    expect(JSON.stringify(big.content)).toContain("bbs attachment save");
    await client.close();
  });
});
