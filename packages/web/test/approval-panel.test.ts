// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// Issue #18: the approving panel's Decline button. Runs the real
// `startApproval` under plain Node against a small fake document and a stubbed
// `fetch`; the real page is checked in a browser by scripts/web-check.mjs.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startApproval } from "../public/approval.js";

class FakeText {
  readonly nodeType = 3;
  constructor(readonly data: string) {}
}

class FakeEl {
  readonly nodeType = 1;
  readonly attributes = new Map<string, string>();
  children: (FakeEl | FakeText)[] = [];
  className = "";
  hidden = false;
  disabled = false;
  type = "";
  focused = 0;
  private listeners = new Map<string, (() => void)[]>();
  constructor(
    readonly tagName: string,
    readonly ownerDocument: unknown,
  ) {}
  set textContent(v: string) {
    this.children = v === "" ? [] : [new FakeText(v)];
  }
  get textContent(): string {
    return this.text;
  }
  get text(): string {
    return this.children.map((c) => (c instanceof FakeText ? c.data : c.text)).join("");
  }
  setAttribute(k: string, v: string): void {
    this.attributes.set(k, String(v));
  }
  append(...nodes: (FakeEl | FakeText)[]): void {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: (FakeEl | FakeText)[]): void {
    this.children = nodes;
  }
  addEventListener(name: string, fn: () => void): void {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
  }
  focus(): void {
    this.focused++;
  }
  click(): void {
    if (this.disabled) return;
    for (const fn of this.listeners.get("click") ?? []) fn();
  }
  *all(): Generator<FakeEl> {
    for (const c of this.children) {
      if (c instanceof FakeEl) {
        yield c;
        yield* c.all();
      }
    }
  }
  /** The first descendant button whose label contains `label`. */
  button(label: string): FakeEl | undefined {
    return [...this.all()].find((e) => e.tagName === "BUTTON" && e.text.includes(label));
  }
  /** Whether the element and every ancestor up to the container is shown. */
  shown(root: FakeEl, target: FakeEl): boolean {
    const walk = (n: FakeEl, path: boolean): boolean | undefined => {
      const here = path && !n.hidden;
      if (n === target) return here;
      for (const c of n.children) if (c instanceof FakeEl) {
        const r = walk(c, here);
        if (r !== undefined) return r;
      }
      return undefined;
    };
    return walk(root, true) === true;
  }
}

const HOSTILE = '<img src=x onerror="alert(1)"> "quoted" <script>';
const doc = { createElement: (tag: string) => new FakeEl(tag.toUpperCase(), doc) };
const container = () => new FakeEl("DIV", doc);

const EXPIRED_TEXT = "This request has expired, was already decided, or does not exist. Nothing was approved.";
const ASK_TEXT = "Decline this request? It will be canceled and has to be asked again.";

interface Call {
  path: string;
  body: unknown;
  method: string | undefined;
}

/** Stub `fetch`: `/start` answers an open request; `/decline` answers `declineReply`. */
function stubBoard(declineReply: { status: number; body: unknown }, scope: Record<string, unknown> = { handle: "alice", label: "Chrome" }) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (path: string, init: { method?: string; body: string }) => {
    calls.push({ path, body: JSON.parse(init.body), method: init.method });
    if (path === "/api/web/approval/start") {
      const value = {
        action: "web_pairing_approve",
        scope,
        match_code: "4821",
        expires_at: Date.now() + 5 * 60_000,
        publicKey: { challenge: "AAAA", rpId: "board.example", timeout: 60000, allowCredentials: [] },
      };
      return { status: 200, json: async () => ({ ok: true, value }) };
    }
    return { status: declineReply.status, json: async () => declineReply.body };
  });
  return calls;
}

const settled = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("the approving panel's Decline button (issue #18)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function open(reply: { status: number; body: unknown }, scope?: Record<string, unknown>) {
    const calls = stubBoard(reply, scope);
    const c = container();
    const run = startApproval("secret-id", c as unknown as HTMLElement);
    await settled();
    return { calls, c, run };
  }

  it("shows a Decline button beside the approve button once the request is open, after it in tab order", async () => {
    const { c, run } = await open({ status: 200, body: { ok: true, value: {} } });
    const decline = c.button("Decline");
    expect(decline).toBeDefined();
    expect(decline?.text).toBe("✕ Decline");
    expect(decline?.className).toContain("approval-decline");
    expect(c.shown(c, decline as FakeEl)).toBe(true);
    const buttons = [...c.all()].filter((e) => e.tagName === "BUTTON").map((e) => e.text);
    expect(buttons.indexOf("Approve with security key")).toBeLessThan(buttons.indexOf("✕ Decline"));
    run.stop();
  });

  it("has no Decline button while the request is not open", async () => {
    vi.stubGlobal("fetch", async () => ({ status: 404, json: async () => ({ ok: false, error: { message: "gone", code: "not_found" } }) }));
    const c = container();
    startApproval("secret-id", c as unknown as HTMLElement);
    await settled();
    const decline = c.button("Decline") as FakeEl;
    expect(c.shown(c, decline)).toBe(false);
    expect(c.text).toContain(EXPIRED_TEXT);
  });

  it("asks once in the panel, and Keep it restores the buttons without posting", async () => {
    const { calls, c, run } = await open({ status: 200, body: { ok: true, value: {} } });
    const decline = c.button("✕ Decline") as FakeEl;
    decline.click();
    const yes = c.button("Yes, decline") as FakeEl;
    expect(c.shown(c, yes)).toBe(true);
    expect(c.shown(c, decline)).toBe(false);
    expect(c.text).toContain(ASK_TEXT);
    expect((c.button("Keep it") as FakeEl).focused).toBe(1);
    (c.button("Keep it") as FakeEl).click();
    expect(c.shown(c, decline)).toBe(true);
    expect(c.shown(c, yes)).toBe(false);
    expect(calls.map((x) => x.path)).toEqual(["/api/web/approval/start"]);
    run.stop();
  });

  it("posts the secret id to the decline path and then shows the declined text, with the countdown stopped", async () => {
    const { calls, c, run } = await open({ status: 200, body: { ok: true, value: { status: "declined" } } });
    (c.button("✕ Decline") as FakeEl).click();
    (c.button("Yes, decline") as FakeEl).click();
    await settled();
    expect(calls.at(-1)).toEqual({ path: "/api/web/approval/decline", body: { approval: "secret-id" }, method: "POST" });
    expect(c.text).toContain("Declined. Nothing was changed.");
    expect(c.text).not.toContain(EXPIRED_TEXT);
    for (const label of ["Approve with security key", "✕ Decline", "Yes, decline", "Keep it"]) {
      expect(c.shown(c, c.button(label) as FakeEl), label).toBe(false);
    }
    expect(await run.done).toBeNull();
    const before = c.text;
    vi.advanceTimersByTime(10 * 60_000);
    expect(c.text).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows the expired text when the decline is refused as not pending", async () => {
    const { c } = await open({ status: 404, body: { ok: false, error: { message: "not pending", code: "not_found" } } });
    (c.button("✕ Decline") as FakeEl).click();
    (c.button("Yes, decline") as FakeEl).click();
    await settled();
    expect(c.text).toContain(EXPIRED_TEXT);
    expect(c.text).not.toContain("Declined.");
    expect(c.shown(c, c.button("✕ Decline") as FakeEl)).toBe(false);
  });

  it("keeps a request open and says so when the decline call fails for another reason", async () => {
    const { c, run } = await open({ status: 500, body: { ok: false, error: { message: "board unavailable", code: "internal" } } });
    (c.button("✕ Decline") as FakeEl).click();
    (c.button("Yes, decline") as FakeEl).click();
    await settled();
    expect(c.text).toContain("Could not decline: board unavailable. Nothing was changed.");
    expect(c.shown(c, c.button("✕ Decline") as FakeEl)).toBe(true);
    run.stop();
  });

  it("renders hostile scope text as text, never as markup", async () => {
    const { c, run } = await open({ status: 200, body: { ok: true, value: {} } }, { handle: "alice", label: HOSTILE });
    expect(c.text).toContain(HOSTILE);
    expect([...c.all()].some((e) => e.tagName === "IMG" || e.tagName === "SCRIPT")).toBe(false);
    run.stop();
  });
});
