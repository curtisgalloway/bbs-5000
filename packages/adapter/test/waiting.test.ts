// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// Issue #14: the adapter reports what a Claude Code session waits on a person
// for (a permission prompt, a question), from hooks, as a kind only.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Adapter } from "../src/adapter.ts";
import type { SocketLike } from "../src/board-socket.ts";
import { HookListener, messagingKey, notifyHook, runHook, WAITING_MAX_MS } from "../src/hooks.ts";

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

function sockDir(): string {
  const d = mkdtempSync(join(tmpdir(), "bbs-w-"));
  tmp.push(d);
  return join(d, "s");
}

const settle = () => new Promise((r) => setTimeout(r, 50));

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
}

describe("waiting on a person (issue #14)", () => {
  it("a permission_prompt or AskUserQuestion hook sets it; the batch that follows, or the turn's end, clears it", async () => {
    const dir = sockDir();
    const env = { BBS_ADAPTER_SOCKET_DIR: dir, CLAUDE_CODE_MESSAGING_SOCKET: "/claude/socket" };
    const l = new HookListener(() => undefined);
    const seen: (string | null)[] = [];
    l.onWaiting((w) => seen.push(w));
    await l.listen(dir, [messagingKey(env)!]);
    expect(await runHook("UserPromptSubmit", env, 999_999)).toBe(true);
    expect(await runHook("permission_prompt", env, 999_999)).toBe(true);
    await settle();
    expect(l.waiting()).toBe("permission");
    expect(await notifyHook("PostToolBatch", { work: true }, env, 999_999)).toBe(true);
    await settle();
    expect(l.waiting()).toBeNull();
    expect(await runHook("AskUserQuestion", env, 999_999)).toBe(true);
    await settle();
    expect(l.waiting()).toBe("question");
    expect(await runHook("Stop", env, 999_999)).toBe(true);
    await settle();
    expect(l.waiting()).toBeNull();
    expect(seen).toEqual(["permission", null, "question", null]);
    // Still busy/idle as before: waiting is beside the turn's state, not instead of it.
    expect(l.current()).toBe("idle");
    l.close();
  });

  it("stays busy past the busy limit while a prompt waits on the person", () => {
    let now = 0;
    const timers: { fn: () => void; at: number }[] = [];
    const l = new HookListener(() => undefined, {
      busyMaxMs: 10 * 60_000,
      now: () => now,
      setTimer: (fn, ms) => {
        const t = { fn, at: now + ms };
        timers.push(t);
        return t;
      },
      clearTimer: (t) => {
        const i = timers.indexOf(t as never);
        if (i >= 0) timers.splice(i, 1);
      },
    });
    const fire = (): void => {
      const t = timers.shift()!;
      now = t.at;
      t.fn();
    };
    l.event("UserPromptSubmit");
    l.waitingEvent("permission_prompt");
    fire();
    expect(now).toBe(10 * 60_000);
    expect(l.current()).toBe("busy");
    // Re-armed once, for the waiting limit, never in a tight loop.
    expect(timers).toHaveLength(1);
    expect(timers[0]!.at).toBe(WAITING_MAX_MS);
    l.event("Stop");
    expect(l.current()).toBe("idle");
    expect(l.waiting()).toBeNull();
    // A prompt the person interrupted (Esc: no hook fires) ends at the waiting limit.
    l.event("UserPromptSubmit");
    l.waitingEvent("AskUserQuestion");
    const asked = now;
    while (timers.length > 0 && l.current() === "busy") fire();
    expect(now - asked).toBe(WAITING_MAX_MS);
    expect(l.current()).toBe("idle");
    expect(l.waiting()).toBeNull();
  });

  it("the adapter sends the kind at once, and the hello carries it on a reconnect", async () => {
    const l = new HookListener(() => undefined);
    const sockets: FakeSocket[] = [];
    const adapter = new Adapter({
      url: "http://board.test",
      token: "t",
      session: () => "s_one",
      ensureSession: async () => undefined,
      resetSession: () => undefined,
      ring: { harness: "claude-code", ring: async () => ({ result: "turn_started" }) },
      state: l,
      log: () => undefined,
      connect: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
    });
    adapter.start();
    await new Promise((r) => setTimeout(r, 0));
    const s = sockets[0]!;
    s.open();
    expect(s.sent[0]).toMatchObject({ type: "hello", waiting: "none" });
    l.event("UserPromptSubmit");
    l.waitingEvent("AskUserQuestion");
    l.event("Stop");
    expect(s.sent.slice(1)).toEqual([
      { type: "state", state: "busy" },
      { type: "waiting", waiting: "question" },
      { type: "waiting", waiting: "none" },
      { type: "state", state: "idle" },
    ]);
    adapter.stop();
  });
});
