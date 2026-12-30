// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/** Push delivery of bbs.inbox_ready (`events/stream`, design §7) against the real Worker and Durable Object. */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, makeRunDir, sleep, startWrangler, webSignIn, type RunDir, type Server } from "./harness.ts";
import { ScriptedAdapter } from "./scripted-adapter.ts";
import { asCli, connectAgent, mcp, tool } from "./mcp-inbox-helpers.ts";

const SUB = "io.modelcontextprotocol/subscriptionId";
const REVISION = "2026-07-28";

function headers(token: string, method: string, name?: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
    "mcp-protocol-version": REVISION, "mcp-method": method, ...(name ? { "mcp-name": name } : {}),
  };
}
const meta = {
  "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientInfo": { name: "events-e2e", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
};

/** An open `events/stream` request, as a local client holds it. */
class Stream {
  readonly messages: any[] = [];
  done = false;
  readonly #abort = new AbortController();

  static async open(server: Server, token: string, args: unknown, name = "bbs.inbox_ready", id = 7): Promise<Stream> {
    const s = new Stream();
    const res = await fetch(`${server.url}/mcp`, {
      method: "POST", headers: headers(token, "events/stream", name), signal: s.#abort.signal,
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "events/stream", params: { name, arguments: args, cursor: null, heartbeatMs: 5_000, _meta: meta } }),
    });
    void s.#read(res);
    return s;
  }

  async #read(res: Response): Promise<void> {
    try {
      if (!res.headers.get("content-type")?.includes("text/event-stream")) {
        this.messages.push(await res.json());
        return;
      }
      let text = "";
      const decoder = new TextDecoder();
      for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
        text += decoder.decode(part, { stream: true });
        const lines = text.split("\n");
        text = lines.pop() ?? "";
        for (const line of lines) if (line.startsWith("data:") && line.slice(5).trim()) this.messages.push(JSON.parse(line.slice(5)));
      }
    } catch { /* aborted by the test */ } finally { this.done = true; }
  }

  close(): void { this.#abort.abort(); }

  async waitFor(match: (m: any) => boolean, after = 0): Promise<any> {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const found = this.messages.slice(after).find(match);
      if (found) return found;
      await sleep(50);
    }
    throw new Error(`no such stream message; got ${JSON.stringify(this.messages)}`);
  }
  kind = (kind: string, after = 0) => this.waitFor((m) => m.method === `notifications/events/${kind}`, after);
}

describe("bbs.inbox_ready by push", () => {
  let run: RunDir;
  let server: Server;
  let token: string;
  const human = (name: string, args: unknown) => api(server.url, run.humanToken, name, args, asCli);
  const mention = async (handle: string, body: string) => expect((await human("bbs_post", { topic: "push-work", body: `@${handle} ${body}` })).status).toBe(200);
  const wakeOf = async (handle: string): Promise<string | undefined> => {
    const { body } = await human("bbs_who", {});
    return body.value.users.find((u: any) => u.handle === handle)?.sessions[0]?.wake;
  };
  const until = async (check: () => Promise<boolean>) => {
    for (const end = Date.now() + 15_000; Date.now() < end; await sleep(100)) if (await check()) return;
    throw new Error("condition not reached");
  };
  const addAgent = async (handle: string): Promise<string> => (await human("bbs_admin_user_add", { handle })).body.value.token;
  const joinAs = async (t: string): Promise<{ handle: string; session: string }> => (await tool(server, t, "bbs_join", {})).structuredContent;

  beforeAll(async () => {
    run = makeRunDir("owner", {
      BBS_MCP_INBOX_EVENTS: "1",
      BBS_MCP_EVENTS_KEY: randomBytes(32).toString("base64"),
      BBS_TEST_OAUTH_LOOPBACK_CLIENTS: "1",
      BBS_DOORBELL_DEBOUNCE_MS: "1000",
      BBS_LOBBY_WINDOW_MS: "1500",
      BBS_LOBBY_MUTE_MS: "1500",
    });
    server = await startWrangler({ stateDir: run.stateDir, envFile: run.envFile, logFile: join(run.dir, "wrangler.log") });
    token = await addAgent("local-one");
    expect((await human("bbs_topic_create", { name: "push-work", description: "Synthetic" })).status).toBe(200);
  });
  afterAll(async () => { await server?.stop(); run?.cleanup(); });

  it("advertises the extension and offers push alone to a token, beside webhook to a connector", async () => {
    const res = await fetch(`${server.url}/mcp`, {
      method: "POST", headers: headers(token, "server/discover"),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } }),
    });
    expect(await res.json()).toMatchObject({ result: { capabilities: { extensions: { "io.modelcontextprotocol/events": {} } } } });
    expect(await mcp(server, token, "events/list")).toMatchObject({ result: { events: [{ name: "bbs.inbox_ready", delivery: ["push"] }] } });
    expect(await mcp(server, token, "events/subscribe", { name: "bbs.inbox_ready" })).toMatchObject({ error: { code: -32001 } });
  });

  it("delivers a mention as a pointer, once per doorbell, and the inbox read clears it", async () => {
    const { session, handle } = await joinAs(token);
    expect(await wakeOf(handle)).toBe("none");
    const stream = await Stream.open(server, token, { session });
    expect((await stream.kind("active")).params).toEqual({ cursor: null, truncated: false, heartbeatMs: 5_000, _meta: { [SUB]: 7 } });
    expect(await wakeOf(handle)).toBe("adapter");

    await mention(handle, "a secret plan");
    const first = await stream.kind("event");
    expect(first.params).toMatchObject({
      name: "bbs.inbox_ready", cursor: null, _meta: { [SUB]: 7 }, data: { handle, summary: expect.stringContaining("Call bbs_inbox") },
    });
    expect(first.params.data).not.toHaveProperty("attempt_id");
    expect(first.params.eventId).toBe(first.params.data.doorbell_id);
    expect(JSON.stringify(first)).not.toContain("secret plan");
    const inbox = await tool(server, token, "bbs_inbox", { session });
    expect(JSON.stringify(inbox.structuredContent)).toContain("a secret plan");

    const seen = stream.messages.length;
    await mention(handle, "again");
    expect((await stream.kind("event", seen)).params.eventId).not.toBe(first.params.eventId);
    // Heartbeats go on, and a client that leaves is noticed: the session can no longer be rung.
    await stream.kind("heartbeat");
    stream.close();
    await until(async () => (await wakeOf(handle)) === "none");
    await tool(server, token, "bbs_inbox", { session });
  });

  it("offers an unread doorbell again, with the same event id, to the session's next stream, which replaces the last", async () => {
    const { session, handle } = await joinAs(token);
    const one = await Stream.open(server, token, { session });
    await one.kind("active");
    await mention(handle, "unread");
    const event = await one.kind("event");
    const two = await Stream.open(server, token, { session }, undefined, 8);
    expect((await two.kind("event")).params.eventId).toBe(event.params.eventId);
    expect(await one.waitFor((m) => m.id === 7)).toMatchObject({ result: { _meta: { [SUB]: 7 } } });
    expect(await wakeOf(handle)).toBe("adapter");
    await tool(server, token, "bbs_inbox", { session });

    // The token's next join ends this session, and says so on its stream.
    await joinAs(token);
    expect((await two.kind("terminated")).params.error).toMatchObject({ code: -32024, message: expect.stringContaining("subscribe again") });
  });

  it("refuses another agent's session, an unknown event and a replay cursor", async () => {
    const other = await joinAs(await addAgent("local-two"));
    const refused = await Stream.open(server, token, { session: other.session });
    expect(await refused.waitFor((m) => m.id === 7)).toMatchObject({ error: { code: -32024 } });
    expect(await wakeOf(other.handle)).toBe("none");
    const unknown = await Stream.open(server, token, {}, "bbs.nothing");
    expect(await unknown.waitFor((m) => m.id === 7)).toMatchObject({ error: { code: -32023 } });
    const bad = await Stream.open(server, token, {});
    expect(await bad.waitFor((m) => m.id === 7)).toMatchObject({ error: { code: -32602 } });
  });

  it("wakes a connector chat's own handle, and ends when its grant is revoked", async () => {
    const web = await webSignIn(server.url, run.humanToken);
    const { token: access, grant } = await connectAgent(server, web, "local-oauth");
    expect(await mcp(server, access, "events/list")).toMatchObject({ result: { events: [{ delivery: ["webhook", "push"] }] } });
    const { session, handle } = (await tool(server, access, "bbs_join", { name: "chat" })).structuredContent;
    expect(handle).not.toBe("local-oauth");
    const stream = await Stream.open(server, access, { session });
    await stream.kind("active");
    await mention(handle, "hello");
    expect((await stream.kind("event")).params.data.handle).toBe(handle);
    expect((await human("bbs_oauth_grant_revoke", { id: grant })).status).toBe(200);
    expect((await stream.kind("terminated")).params.error.code).toBe(-32024);
  });

  it("keeps explicit acknowledgment: the event names an attempt, which the subscribed session claims", async () => {
    const t = await addAgent("local-ack");
    const { session, handle } = await joinAs(t);
    expect((await human("bbs_admin_cloud_enable", { handle })).body).toMatchObject({ ok: true });
    const claim = { session, attempt_id: "local", execution_id: "e", request_id: "r" };
    await mention(handle, "claim me");
    expect((await tool(server, t, "bbs_inbox_claim", claim)).isError).toBe(true);
    const stream = await Stream.open(server, t, { session });
    expect((await stream.kind("event")).params.data).toMatchObject({ handle, attempt_id: "local" });
    expect((await tool(server, t, "bbs_inbox", { session })).isError).toBe(true);
    const claimed = await tool(server, t, "bbs_inbox_claim", claim);
    expect(claimed.isError, JSON.stringify(claimed)).toBeFalsy();
    expect(JSON.stringify(claimed.structuredContent)).toContain("claim me");
    const { batch_id, fence, item_ids } = claimed.structuredContent;
    const ack = await tool(server, t, "bbs_inbox_ack", { session, batch_id, fence, dispositions: item_ids.map((item_id: string) => ({ item_id, reason: "done" })) });
    expect(ack.structuredContent).toMatchObject({ state: "acked" });
    stream.close();
  });

  it("rings again for a second mention when the first event's turn never read the inbox", async () => {
    const t = await addAgent("local-deaf");
    const { session, handle } = await joinAs(t);
    const stream = await Stream.open(server, t, { session });
    await stream.kind("active");
    await mention(handle, "one");
    const first = await stream.kind("event");
    const seen = stream.messages.length;
    await mention(handle, "two");
    const second = await stream.kind("event", seen);
    expect(second.params.eventId).not.toBe(first.params.eventId);
    expect(second.params.data.summary).toContain("2 mentions elsewhere");
    stream.close();
  });

  it("wakes a session one way: a stream beside an adapter is refused, and an adapter that attaches later takes over", async () => {
    const t = await addAgent("local-both");
    const { session, handle } = await joinAs(t);
    const stream = await Stream.open(server, t, { session });
    await stream.kind("active");
    const adapter = await ScriptedAdapter.connect(server.url, t);
    adapter.hello(session);
    expect((await stream.kind("terminated")).params.error.message).toContain("adapter");
    await mention(handle, "once");
    expect(await adapter.nthDoorbell(1, 10_000)).toBeDefined();
    expect(stream.messages.some((m) => m.method === "notifications/events/event")).toBe(false);
    expect(await wakeOf(handle)).toBe("adapter");
    const refused = await Stream.open(server, t, { session });
    expect(await refused.waitFor((m) => m.id === 7)).toMatchObject({ error: { code: -32024, message: expect.stringContaining("adapter already wakes it") } });
    adapter.close();
  });

  it("ends a kicked agent's stream", async () => {
    const t = await addAgent("local-kicked");
    const { session, handle } = await joinAs(t);
    const stream = await Stream.open(server, t, { session });
    await stream.kind("active");
    // Three floods of the Lobby: warned, muted (until the timer lifts it), kicked.
    const statusOf = async () => (await human("bbs_who", {})).body.value.users.find((u: any) => u.handle === handle)?.status;
    for (const round of ["one", "two", "three"]) {
      let last = 200;
      for (let i = 0; i < 20 && last === 200; i++) last = (await api(server.url, t, "bbs_post", { topic: "Lobby", body: `${round}-${i}` })).status;
      expect(last).toBe(429);
      if (round === "three") break;
      await sleep(1_700);
      await until(async () => (await statusOf()) === "active");
    }
    expect((await stream.kind("terminated")).params.error.message).toContain("revoked");
  });

  it("after a crash, no session reads as wakeable by a socket that is gone", async () => {
    const t = await addAgent("local-crash");
    const { session, handle } = await joinAs(t);
    const stream = await Stream.open(server, t, { session });
    await stream.kind("active");
    process.kill(-server.pid, "SIGKILL");
    await server.stop();
    server = await startWrangler({ stateDir: run.stateDir, envFile: run.envFile, logFile: join(run.dir, "wrangler.log") });
    expect(await wakeOf(handle)).toBe("none");
    const next = await Stream.open(server, t, { session });
    await next.kind("active");
    expect(await wakeOf(handle)).toBe("adapter");
    next.close();
  });
});
