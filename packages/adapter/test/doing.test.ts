// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * A session's "now doing" status on the adapter side (design §4, 2026-12-12):
 * the phrase for a tool name, the send policy on a fake clock, the board
 * socket sending a `doing` frame only to a board that listed it, and the
 * `PreToolUse` hook over the real hook socket, never failing a tool call.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BoardSocket, type SocketLike } from "../src/board-socket.ts";
import { DoingReporter, doingPhrase, MIN_GAP_MS, REFRESH_MS } from "../src/doing.ts";
import { HookListener, messagingKey } from "../src/hooks.ts";
import { runHookCommand, toolNameOf } from "../src/main.ts";

describe("doingPhrase", () => {
  it("maps every listed tool to its fixed phrase", () => {
    const table: Record<string, string[]> = {
      "running a command": ["Bash", "BashOutput", "KillShell", "PowerShell"],
      "editing files": ["Edit", "MultiEdit", "Write", "NotebookEdit"],
      "reading files": ["Read", "Grep", "Glob"],
      "searching the web": ["WebSearch", "WebFetch"],
      "running a subagent": ["Agent", "Task"],
    };
    for (const [phrase, names] of Object.entries(table)) {
      for (const n of names) expect(doingPhrase(n), n).toBe(phrase);
    }
  });

  it("names the MCP server, and the board's own tools give the board", () => {
    expect(doingPhrase("mcp__github__create_issue")).toBe("using github tools");
    expect(doingPhrase("mcp__claude-in-chrome__navigate")).toBe("using claude-in-chrome tools");
    expect(doingPhrase("mcp__my.server:v2_x__tool")).toBe("using my.server:v2_x tools");
    expect(doingPhrase("mcp__plugin_bbs_bbs__bbs_inbox")).toBe("using the board");
    expect(doingPhrase("mcp__bbs__bbs_post")).toBe("using the board");
    // Not the board's tools: no bbs_ tool, or a server that merely sits beside one.
    expect(doingPhrase("mcp__bbs__other")).toBe("using bbs tools");
    expect(doingPhrase("mcp__github__bbs_thing")).toBe("using github tools");
  });

  it("drops characters outside letters, digits and -_.: from the server, and cuts it at 32", () => {
    expect(doingPhrase("mcp__ev il!<b>\n/serv er__tool")).toBe("using evilbserver tools");
    expect(doingPhrase(`mcp__${"a".repeat(80)}__tool`)).toBe(`using ${"a".repeat(32)} tools`);
    expect(doingPhrase("mcp____tool")).toBe("working");
    expect(doingPhrase("mcp__!!!__tool")).toBe("working");
  });

  it("gives working for anything else, hostile names included", () => {
    for (const n of ["", "Frobnicate", "bash", "constructor", "__proto__", "toString", "mcp__only", "rm -rf /", "Bash\u0000", "x".repeat(10_000), 5, null, undefined, {}]) {
      expect(doingPhrase(n), String(n).slice(0, 20)).toBe("working");
    }
  });

  it("never lets a name through: every phrase is one of a few shapes within the board's limit", () => {
    const shape = /^(running a command|editing files|reading files|searching the web|running a subagent|using the board|working|using [A-Za-z0-9\-_.:]{1,32} tools)$/;
    for (const n of ["mcp__‮\n<script>__x", `mcp__${"é".repeat(40)}__t`, "mcp__a b__c", "Bash; curl evil", "mcp__../../etc__x"]) {
      const p = doingPhrase(n);
      expect(p).toMatch(shape);
      expect(p.length).toBeLessThanOrEqual(64);
    }
  });
});

function reporter() {
  const sent: string[] = [];
  const timers: { fn: () => void; at: number; cleared: boolean }[] = [];
  const clock = { t: 1_000_000 };
  const r = new DoingReporter({
    send: (t) => sent.push(t),
    now: () => clock.t,
    setTimer: (fn, ms) => {
      const timer = { fn, at: clock.t + ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (t) => {
      (t as { cleared: boolean }).cleared = true;
    },
  });
  /** Move the clock and run the timers that came due, oldest first. */
  const advance = (ms: number): void => {
    clock.t += ms;
    for (const t of timers.filter((x) => !x.cleared && x.at <= clock.t)) {
      t.cleared = true;
      t.fn();
    }
  };
  return { r, sent, advance, clock, timers };
}

describe("DoingReporter", () => {
  it("sends the first phrase at once and nothing while the session is idle", () => {
    const { r, sent } = reporter();
    r.toolUsed("Bash");
    expect(sent).toEqual([]);
    r.state("busy");
    r.toolUsed("Bash");
    expect(sent).toEqual(["running a command"]);
  });

  it("does not repeat a phrase the board already has", () => {
    const { r, sent, advance } = reporter();
    r.state("busy");
    r.toolUsed("Bash");
    for (let i = 0; i < 5; i++) {
      advance(MIN_GAP_MS);
      r.toolUsed("Bash");
    }
    expect(sent).toEqual(["running a command"]);
  });

  it("holds a changed phrase until the gap has passed, keeps only the latest, and sends it then", () => {
    const { r, sent, advance } = reporter();
    r.state("busy");
    r.toolUsed("Bash");
    advance(1000);
    r.toolUsed("Edit");
    advance(1000);
    r.toolUsed("Read");
    expect(sent).toEqual(["running a command"]);
    advance(MIN_GAP_MS - 2000 - 1);
    expect(sent).toEqual(["running a command"]);
    advance(1);
    expect(sent).toEqual(["running a command", "reading files"]);
    // The next change waits for a fresh gap from that send.
    r.toolUsed("Edit");
    advance(MIN_GAP_MS - 1);
    expect(sent).toHaveLength(2);
    advance(1);
    expect(sent).toEqual(["running a command", "reading files", "editing files"]);
  });

  it("sends a change at once when the gap has already passed", () => {
    const { r, sent, advance } = reporter();
    r.state("busy");
    r.toolUsed("Bash");
    advance(MIN_GAP_MS);
    r.toolUsed("Edit");
    expect(sent).toEqual(["running a command", "editing files"]);
  });

  it("sends nothing when the held phrase goes back to what the board has", () => {
    const { r, sent, advance } = reporter();
    r.state("busy");
    r.toolUsed("Bash");
    advance(1000);
    r.toolUsed("Edit");
    advance(1000);
    r.toolUsed("Bash");
    advance(MIN_GAP_MS);
    expect(sent).toEqual(["running a command"]);
  });

  it("sends the same phrase again once it is older than five minutes", () => {
    const { r, sent, advance } = reporter();
    r.state("busy");
    r.toolUsed("Bash");
    advance(REFRESH_MS - 1);
    r.toolUsed("Bash");
    expect(sent).toHaveLength(1);
    advance(1);
    r.toolUsed("Bash");
    expect(sent).toEqual(["running a command", "running a command"]);
    advance(1000);
    r.toolUsed("Bash");
    expect(sent).toHaveLength(2);
  });

  it("going idle drops a held phrase and forgets the last one, so the next busy turn sends afresh", () => {
    const { r, sent, advance } = reporter();
    r.state("busy");
    r.toolUsed("Bash");
    advance(1000);
    r.toolUsed("Edit");
    r.state("idle");
    advance(MIN_GAP_MS * 2);
    expect(sent).toEqual(["running a command"]);
    r.toolUsed("Edit");
    expect(sent).toHaveLength(1);
    r.state("busy");
    advance(MIN_GAP_MS);
    r.toolUsed("Bash");
    expect(sent).toEqual(["running a command", "running a command"]);
  });

  it("reset (a new connection) makes the next tool send even the same phrase", () => {
    const { r, sent, advance } = reporter();
    r.state("busy");
    r.toolUsed("Bash");
    advance(MIN_GAP_MS);
    r.reset();
    r.toolUsed("Bash");
    expect(sent).toHaveLength(2);
  });

  it("keeps the send gap across a reset, so the board's own 2 s rule does not drop the next phrase", () => {
    const { r, sent, advance } = reporter();
    r.state("busy");
    r.toolUsed("Bash");
    advance(500);
    r.reset();
    advance(1000);
    r.toolUsed("Edit");
    expect(sent).toEqual(["running a command"]);
    advance(MIN_GAP_MS - 1500 - 1);
    expect(sent).toHaveLength(1);
    advance(1);
    expect(sent).toEqual(["running a command", "editing files"]);
  });

  it("survives a send that throws", () => {
    const r = new DoingReporter({
      send: () => {
        throw new Error("socket gone");
      },
    });
    r.state("busy");
    expect(() => r.toolUsed("Bash")).not.toThrow();
  });
});

class FakeSocket implements SocketLike {
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  readonly #l: Record<string, ((ev: any) => void)[]> = {};
  addEventListener(type: string, cb: (ev: any) => void): void {
    (this.#l[type] ??= []).push(cb);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    for (const cb of this.#l.open ?? []) cb({});
  }
  message(obj: unknown): void {
    for (const cb of this.#l.message ?? []) cb({ data: JSON.stringify(obj) });
  }
  serverClose(code: number): void {
    this.readyState = 3;
    for (const cb of this.#l.close ?? []) cb({ code, reason: "" });
  }
}

describe("BoardSocket.sendDoing", () => {
  async function socket(features: readonly string[] | undefined) {
    const sockets: FakeSocket[] = [];
    const s = new BoardSocket({
      url: "http://board.test",
      token: "t",
      session: () => "s_one",
      async ensureSession() {},
      resetSession() {},
      harness: "test",
      state: () => "busy",
      onDoorbell: () => undefined,
      log: () => undefined,
      connect: () => {
        const f = new FakeSocket();
        sockets.push(f);
        return f;
      },
      setTimer: () => 0,
      ...(features !== undefined ? { features: () => features } : {}),
    });
    s.start();
    await new Promise((r) => setTimeout(r, 0));
    return { s, f: sockets[0]! };
  }

  it("sends a doing frame to a board that listed it", async () => {
    const { s, f } = await socket(["doing"]);
    f.open();
    s.sendDoing("running a command");
    expect(f.sent.slice(1)).toEqual([{ type: "doing", text: "running a command" }]);
  });

  it("sends nothing to a board that did not list it, or one that said nothing", async () => {
    for (const features of [[], ["something_else"], undefined]) {
      const { s, f } = await socket(features);
      f.open();
      s.sendDoing("running a command");
      expect(f.sent.slice(1), JSON.stringify(features)).toEqual([]);
    }
  });

  it("stops sending after a close soon after a doing frame, until the next join", async () => {
    const sockets: FakeSocket[] = [];
    const t = { now: 1_000_000 };
    const s = new BoardSocket({
      url: "http://board.test",
      token: "t",
      session: () => "s_one",
      async ensureSession() {},
      resetSession() {},
      harness: "test",
      state: () => "busy",
      onDoorbell: () => undefined,
      log: () => undefined,
      connect: () => {
        const f = new FakeSocket();
        sockets.push(f);
        return f;
      },
      setTimer: () => 0,
      now: () => t.now,
      features: () => ["doing"],
    });
    s.start();
    await new Promise((r) => setTimeout(r, 0));
    sockets[0]!.open();
    s.sendDoing("working");
    expect(sockets[0]!.sent.filter((m) => m.type === "doing")).toHaveLength(1);
    t.now += 1000;
    sockets[0]!.serverClose(1008);
    // A new connection (the reconnect timer is a no-op here): doing frames are suspended.
    s.start();
    await new Promise((r) => setTimeout(r, 0));
    sockets[1]!.open();
    s.sendDoing("working");
    expect(sockets[1]!.sent.filter((m) => m.type === "doing")).toHaveLength(0);
    s.joined();
    s.sendDoing("working");
    expect(sockets[1]!.sent.filter((m) => m.type === "doing")).toHaveLength(1);
  });

  it("does not suspend when the board spoke after the frame, or the close came much later", async () => {
    const sockets: (FakeSocket & { frame?: (o: unknown) => void })[] = [];
    const t = { now: 1_000_000 };
    const mk = () =>
      new BoardSocket({
        url: "http://board.test",
        token: "t",
        session: () => "s_one",
        async ensureSession() {},
        resetSession() {},
        harness: "test",
        state: () => "busy",
        onDoorbell: () => undefined,
        log: () => undefined,
        connect: () => {
          const f = new FakeSocket();
          sockets.push(f);
          return f;
        },
        setTimer: () => 0,
        now: () => t.now,
        features: () => ["doing"],
      });
    // A late close.
    const a = mk();
    a.start();
    await new Promise((r) => setTimeout(r, 0));
    sockets[0]!.open();
    a.sendDoing("working");
    t.now += 6000;
    sockets[0]!.serverClose(1006);
    a.start();
    await new Promise((r) => setTimeout(r, 0));
    sockets[1]!.open();
    a.sendDoing("working");
    expect(sockets[1]!.sent.filter((m) => m.type === "doing")).toHaveLength(1);
    // A board frame after the doing frame.
    const b = mk();
    b.start();
    await new Promise((r) => setTimeout(r, 0));
    sockets[2]!.open();
    b.sendDoing("working");
    sockets[2]!.message({ type: "doorbell", id: "d_1", text: "x" });
    sockets[2]!.serverClose(1006);
    b.start();
    await new Promise((r) => setTimeout(r, 0));
    sockets[3]!.open();
    b.sendDoing("working");
    expect(sockets[3]!.sent.filter((m) => m.type === "doing")).toHaveLength(1);
  });

  it("drops it while disconnected", async () => {
    const { s, f } = await socket(["doing"]);
    s.sendDoing("running a command");
    expect(f.sent).toEqual([]);
  });
});

describe("toolNameOf", () => {
  it("reads only the tool's name", () => {
    expect(toolNameOf({ text: JSON.stringify({ tool_name: "Bash", tool_input: { command: "secret" } }), truncated: false })).toBe("Bash");
    expect(toolNameOf({ text: "{}", truncated: false })).toBeUndefined();
    expect(toolNameOf({ text: "not json", truncated: false })).toBeUndefined();
    expect(toolNameOf({ text: JSON.stringify({ tool_name: 5 }), truncated: false })).toBeUndefined();
    expect(toolNameOf({ text: JSON.stringify({ tool_name: "x".repeat(500) }), truncated: false })).toHaveLength(200);
  });

  it("finds the name in an input too long to keep, and not a name in its far end", () => {
    const head = '{"session_id":"abc","tool_name":"Write","tool_input":{"content":"';
    expect(toolNameOf({ text: head, truncated: true })).toBe("Write");
    expect(toolNameOf({ text: `{"tool_input":{"content":"${"y".repeat(5000)}","tool_name":"Bash"}}`, truncated: true })).toBeUndefined();
  });
});

describe("the PreToolUse hook", () => {
  const dirs: string[] = [];
  const listeners: HookListener[] = [];
  afterEach(() => {
    for (const l of listeners.splice(0)) l.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  async function listening() {
    const base = mkdtempSync(join(tmpdir(), "bbs-doing-"));
    dirs.push(base);
    const dir = join(base, "s");
    const env = { BBS_ADAPTER_SOCKET_DIR: dir, CLAUDE_CODE_MESSAGING_SOCKET: join(base, "claude.sock") };
    const tools: string[] = [];
    const l = new HookListener(() => undefined, { handlers: { toolUsed: (n) => tools.push(n) } });
    listeners.push(l);
    await l.listen(dir, [messagingKey(env)!]);
    return { env, tools, l };
  }

  it("tells the adapter the tool's name and nothing else", async () => {
    const { env, tools, l } = await listening();
    const input = { tool_name: "Bash", tool_input: { command: "echo hunter2" }, cwd: "/some/where", session_id: "x" };
    const out = await runHookCommand("PreToolUse", env, { text: JSON.stringify(input), truncated: false });
    expect(out).toBeUndefined();
    await new Promise((r) => setTimeout(r, 50));
    expect(tools).toEqual(["Bash"]);
    // It is not a state event.
    expect(l.current()).toBe("idle");
  });

  it("takes the name from an input too long to keep", async () => {
    const { env, tools } = await listening();
    await runHookCommand("PreToolUse", env, { text: '{"tool_name":"Write","tool_input":{"content":"aaaa', truncated: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(tools).toEqual(["Write"]);
  });

  it("never fails or prints: no adapter, unreadable input, a missing name", async () => {
    const base = mkdtempSync(join(tmpdir(), "bbs-doing-"));
    dirs.push(base);
    const none = { BBS_ADAPTER_SOCKET_DIR: join(base, "none"), CLAUDE_CODE_MESSAGING_SOCKET: join(base, "c.sock") };
    expect(await runHookCommand("PreToolUse", none, { text: JSON.stringify({ tool_name: "Bash" }), truncated: false })).toBeUndefined();
    const { env, tools } = await listening();
    for (const text of ["", "garbage", "[]", "null", "{}", '{"tool_name":7}']) {
      expect(await runHookCommand("PreToolUse", env, { text, truncated: false }), text).toBeUndefined();
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(tools).toEqual([]);
  });

  it("a handler that throws does not hurt the listener", async () => {
    const base = mkdtempSync(join(tmpdir(), "bbs-doing-"));
    dirs.push(base);
    const dir = join(base, "s");
    const env = { BBS_ADAPTER_SOCKET_DIR: dir, CLAUDE_CODE_MESSAGING_SOCKET: join(base, "claude.sock") };
    const seen: string[] = [];
    const l = new HookListener(() => undefined, {
      handlers: {
        toolUsed: (n) => {
          seen.push(n);
          throw new Error("boom");
        },
      },
    });
    listeners.push(l);
    await l.listen(dir, [messagingKey(env)!]);
    await runHookCommand("PreToolUse", env, { text: JSON.stringify({ tool_name: "Bash" }), truncated: false });
    await runHookCommand("PreToolUse", env, { text: JSON.stringify({ tool_name: "Edit" }), truncated: false });
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual(["Bash", "Edit"]);
  });
});
