// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// Issue #14 under `wrangler dev`: the "waiting on me" list. GET /api/waiting
// with a person's token, a read-only waiting-list token (good there and nowhere
// else) and the web session; its WebSocket feed sends a snapshot, then an
// update with the next version for each change an adapter reports; a revoked
// waiting-list token's socket is closed.

import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, groupAlive, makeRunDir, sleep, startWrangler, webSignIn, type RunDir, type Server } from "./harness.ts";
import { ScriptedAdapter } from "./scripted-adapter.ts";

let run: RunDir;
let server: Server;
let human: string;
const asCli = { "x-bbs-client": "cli" };
const open: { close(): void }[] = [];

beforeAll(async () => {
  run = makeRunDir();
  human = run.humanToken;
  server = await startWrangler({ stateDir: run.stateDir, envFile: run.envFile, logFile: join(run.dir, "wrangler.log") });
});

afterAll(async () => {
  for (const s of open) s.close();
  await server?.stop();
  if (server) expect(groupAlive(server.pid)).toBe(false);
  run?.cleanup();
});

async function call(token: string, tool: string, args: unknown = {}, headers: Record<string, string> = {}): Promise<any> {
  const r = await api(server.url, token, tool, args, headers);
  expect(r.status, `${tool}: ${JSON.stringify(r.body)}`).toBe(200);
  return r.body.value;
}

/** A waiting-list WebSocket client that records its frames. */
class Feed {
  readonly frames: any[] = [];
  closed: { code: number } | undefined;
  readonly #ws: WebSocket;
  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (ev) => this.frames.push(JSON.parse(String(ev.data))));
    ws.addEventListener("close", (ev) => {
      this.closed = { code: ev.code };
    });
  }
  static async connect(headers: Record<string, string>): Promise<Feed> {
    const ws = new WebSocket(`${server.url.replace(/^http/, "ws")}/api/waiting/ws`, { headers } as never);
    const feed = new Feed(ws);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("socket error before open")), { once: true });
    });
    open.push(feed);
    return feed;
  }
  send(msg: unknown): void {
    this.#ws.send(JSON.stringify(msg));
  }
  async next(n: number, ms = 10_000): Promise<any> {
    const deadline = Date.now() + ms;
    while (this.frames.length < n && Date.now() < deadline) await sleep(25);
    expect(this.frames.length, JSON.stringify(this.frames)).toBeGreaterThanOrEqual(n);
    return this.frames[n - 1];
  }
  close(): void {
    this.#ws.close(1000, "done");
  }
}

describe("the waiting list (issue #14)", () => {
  it("serves the list and a live feed of its changes, to a person's token, a waiting-list token and the web session", async () => {
    const agent = (await call(human, "bbs_admin_user_add", { handle: "worker1" }, asCli)).token as string;
    const { session } = await call(agent, "bbs_join", { harness: "scripted" });

    // GET with the person's own token: empty, with a version.
    const res = await fetch(`${server.url}/api/waiting`, { headers: { authorization: `Bearer ${human}` } });
    expect(res.status).toBe(200);
    const first = (await res.json()) as any;
    expect(first).toMatchObject({ ok: true, value: { count: 0, items: [], version: expect.any(Number) } });

    // A read-only waiting-list token: good for the list, refused everywhere else.
    const { token: wt, id: wtId } = await call(human, "bbs_waiting_token_create", { label: "menu bar" }, asCli);
    const viaToken = await fetch(`${server.url}/api/waiting`, { headers: { authorization: `Bearer ${wt}` } });
    expect(viaToken.status).toBe(200);
    expect(((await viaToken.json()) as any).value.version).toBe(first.value.version);
    expect((await api(server.url, wt, "bbs_who", {})).status).toBe(401);
    expect((await api(server.url, wt, "bbs_waiting", {})).status).toBe(401);

    // The feed opens with a snapshot at the same version.
    const feed = await Feed.connect({ authorization: `Bearer ${wt}` });
    expect(await feed.next(1)).toEqual({ type: "snapshot", version: first.value.version, items: [] });

    // The adapter reports a permission prompt: an update with the next version, chained on the last.
    const adapter = await ScriptedAdapter.connect(server.url, agent);
    open.push(adapter);
    adapter.hello(session, "busy");
    adapter.send({ type: "waiting", waiting: "permission" });
    const added = await feed.next(2);
    expect(added).toMatchObject({ type: "update", base: first.value.version, removed: [], changed: [] });
    expect(added.version).toBeGreaterThan(first.value.version);
    expect(added.added).toEqual([
      expect.objectContaining({
        kind: "permission",
        who: "worker1",
        for: null,
        reason: "Waiting on a permission prompt on workstation-1",
        waiting_since_at: expect.stringMatching(/Z$/),
      }),
    ]);
    // bbs_waiting and GET agree on the version.
    expect((await call(human, "bbs_waiting", {}, asCli)).version).toBe(added.version);

    // The web session reads it too (a same-origin POST), and its feed needs this site's Origin.
    const web = await webSignIn(server.url, human);
    const viaWeb = await fetch(`${server.url}/api/waiting`, { method: "POST", headers: web.headers });
    expect(viaWeb.status).toBe(200);
    expect(((await viaWeb.json()) as any).value.count).toBe(1);
    const webFeed = await Feed.connect(web.headers);
    expect(await webFeed.next(1)).toMatchObject({ type: "snapshot", version: added.version, items: [expect.objectContaining({ kind: "permission" })] });
    await expect(Feed.connect({ cookie: web.cookie, origin: "https://evil.example" })).rejects.toThrow();

    // The turn ends: removed, with the version after.
    adapter.state("idle");
    const removed = await feed.next(3);
    expect(removed).toMatchObject({ type: "update", base: added.version, added: [], removed: [added.added[0].id] });
    expect((await webFeed.next(2)).version).toBe(removed.version);

    // A client can ask for the list again.
    feed.send({ type: "snapshot" });
    expect(await feed.next(4)).toEqual({ type: "snapshot", version: removed.version, items: [] });

    // Revoking the token closes its socket at once, with no change to the list needed.
    await call(human, "bbs_waiting_token_revoke", { id: wtId }, asCli);
    const deadline = Date.now() + 10_000;
    while (!feed.closed && Date.now() < deadline) await sleep(25);
    expect(feed.closed?.code).toBe(4004);
    expect((await fetch(`${server.url}/api/waiting`, { headers: { authorization: `Bearer ${wt}` } })).status).toBe(401);
    // The web feed carries on.
    adapter.send({ type: "waiting", waiting: "question" });
    expect((await webFeed.next(3)).added).toEqual([expect.objectContaining({ kind: "question" })]);
  });

  it("ignores snapshot requests that come too fast, and replaces a handle's oldest socket past its cap", async () => {
    const { token } = await call(human, "bbs_waiting_token_create", { label: "widget" }, asCli);
    const headers = { authorization: `Bearer ${token}` };
    const fast = await Feed.connect(headers);
    await fast.next(1);
    fast.send({ type: "snapshot" });
    await fast.next(2);
    fast.send({ type: "snapshot" });
    await sleep(500);
    expect(fast.frames).toHaveLength(2);
    expect(fast.closed).toBeUndefined();
    await sleep(1600);
    fast.send({ type: "snapshot" });
    await fast.next(3);

    // Five sockets per handle (the web feed above is the person's too, if still open; close it all first).
    for (const s of open.splice(0)) s.close();
    await sleep(200);
    const five: Feed[] = [];
    for (let i = 0; i < 5; i += 1) {
      five.push(await Feed.connect(headers));
      await sleep(5);
    }
    const sixth = await Feed.connect(headers);
    expect((await sixth.next(1)).type).toBe("snapshot");
    const deadline = Date.now() + 10_000;
    while (!five[0]!.closed && Date.now() < deadline) await sleep(25);
    expect(five[0]!.closed?.code).toBe(4009);
    expect(five.slice(1).every((f) => f.closed === undefined)).toBe(true);
  });
});
