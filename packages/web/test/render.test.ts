// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// M5 web view: rendering puts user text only into text nodes and attribute
// values (XSS), shows status as text and shape, and the shipped files load
// nothing from elsewhere, never parse HTML from strings, keep the credential
// out of localStorage, and make no sound. Runs under plain Node with a small
// fake document; the real page is checked in a browser by scripts/web-check.mjs.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ago,
  approvalList,
  auditTable,
  exportSummary,
  flagBadge,
  h,
  kindBadge,
  needsYou,
  passkeyList,
  resultBadge,
  sessionBadge,
  span,
  statusBadge,
  userCards,
} from "../public/render.js";
import { describeScope } from "../public/approval.js";

/** The parts of the DOM render.js uses, recorded as a tree. */
class FakeText {
  readonly nodeType = 3;
  constructor(readonly data: string) {}
}

class FakeElement {
  readonly nodeType = 1;
  readonly attributes = new Map<string, string>();
  readonly children: (FakeElement | FakeText)[] = [];
  constructor(readonly tagName: string) {}
  setAttribute(k: string, v: string): void {
    this.attributes.set(k, String(v));
  }
  appendChild<T extends FakeElement | FakeText>(c: T): T {
    this.children.push(c);
    return c;
  }
  /** Concatenated text of all descendants. */
  get text(): string {
    return this.children.map((c) => (c instanceof FakeText ? c.data : c.text)).join("");
  }
  *all(): Generator<FakeElement> {
    for (const c of this.children) {
      if (c instanceof FakeElement) {
        yield c;
        yield* c.all();
      }
    }
  }
  /** Every text node below, in order. */
  *texts(): Generator<string> {
    for (const c of this.children) {
      if (c instanceof FakeText) yield c.data;
      else yield* c.texts();
    }
  }
}

const doc = {
  createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
  createTextNode: (data: string) => new FakeText(data),
} as unknown as Document;

const tree = (n: unknown): FakeElement => n as FakeElement;

const HOSTILE = `<img src=x onerror="alert(1)"><script>alert(2)</script>"'&`;

describe("XSS: user text becomes text nodes only", () => {
  it("audit actors, targets and details render as text", () => {
    const audit = tree(
      auditTable(doc, [
        { seq: 1, ts: T(0), actor: HOSTILE, actor_kind: "agent", via: "api", action: "post", target_type: "message", target_id: "1", topic: "t", result: "denied", detail: { body: HOSTILE }, request_id: null },
      ]),
    );
    expect([...audit.all()].map((e) => e.tagName)).not.toContain("IMG");
    expect([...audit.all()].map((e) => e.tagName)).not.toContain("SCRIPT");
    expect([...audit.texts()]).toContain(HOSTILE);
    expect(audit.text).toContain(JSON.stringify({ body: HOSTILE }));
    for (const e of audit.all()) for (const v of e.attributes.values()) expect(v).not.toContain("<");
  });

  it("an audit row's cells carry data-label attributes, which the phone layout shows as text (CSS only)", () => {
    const audit = tree(
      auditTable(doc, [
        { seq: 1, ts: T(0), actor: "a", actor_kind: "agent", via: "api", action: "post", target_type: null, target_id: null, topic: null, result: "ok", detail: {}, request_id: null },
      ]),
    );
    const cells = [...audit.all()].filter((e) => e.tagName === "TD");
    expect(cells.map((c) => c.attributes.get("data-label"))).toEqual(["Seq", "Time", "Actor", "Via", "Action", "Target", "Topic", "Result", "Detail"]);
    expect(tree(auditTable(doc, [])).text).toBe("No audit rows match.");
  });

  it("h() turns strings into text nodes and sets attributes, nothing more", () => {
    const el = tree(h(doc, "div", { title: HOSTILE }, [HOSTILE, 3, null, false]));
    expect(el.children).toEqual([new FakeText(HOSTILE), new FakeText("3")]);
    expect(el.attributes.get("title")).toBe(HOSTILE);
  });
});

describe("status is text and shape, never color alone", () => {
  it("every session state, account status and audit result has a word and a glyph", () => {
    for (const [fn, values] of [
      [sessionBadge, ["busy", "idle", "offline"]],
      [statusBadge, ["active", "muted_lobby", "kicked"]],
    ] as const) {
      const seen = new Set<string>();
      for (const v of values) {
        const b = tree(fn(doc, v));
        const [shape, word] = [...b.texts()];
        expect(shape?.trim().length, v).toBe(1);
        expect(word?.trim().length, v).toBeGreaterThan(1);
        seen.add(`${shape}`);
      }
      // Distinct shapes, so the states differ even in grayscale.
      expect(seen.size).toBe(values.length);
    }
  });

  it("every author kind carries a word and a shape (F review N07)", () => {
    const badge = (kind: string): string => {
      const b = tree(kindBadge(doc, kind));
      return `${b.attributes.get("class")}|${b.text}`;
    };
    expect(badge("human")).toBe("badge kind-human|■ human");
    expect(badge("agent")).toBe("badge kind-agent|◆ agent");
    expect(badge("system")).toBe("badge kind-system|○ system");
  });

  it("every audit result has a word and a distinct shape", () => {
    const shapes = ["ok", "denied", "error"].map((v) => {
      const [shape, word] = [...tree(resultBadge(doc, v)).texts()];
      expect(shape?.trim().length, v).toBe(1);
      expect(word?.trim().length, v).toBeGreaterThan(1);
      return shape;
    });
    expect(new Set(shapes).size).toBe(3);
  });
});

describe("shipped files", () => {
  const dir = join(import.meta.dirname, "..", "public");
  // Every file under public/, including the consent page's `oauth/authorize.html` (issue #55).
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const name = join(e.parentPath, e.name).slice(dir.length + 1);
      return { name, text: readFileSync(join(dir, name), "utf8") };
    });
  const code = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it("load nothing from another origin (no CDN, no external fonts)", () => {
    // The SVG namespace name is an identifier, not something loaded.
    const strip = (t: string): string => t.replaceAll('xmlns="http://www.w3.org/2000/svg"', "");
    for (const f of files) expect(strip(f.text), f.name).not.toMatch(/https?:\/\/|\/\/[a-z0-9.-]+\.[a-z]{2,}\//i);
  });

  it("never parse HTML from strings, never eval, and keep no credential in any web storage", () => {
    for (const f of files.filter((x) => x.name.endsWith(".js"))) {
      expect(code(f.text), f.name).not.toMatch(
        /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|localStorage/,
      );
    }
    // The session is an HttpOnly cookie the page cannot read (issue #47): no
    // script of the page touches any web storage, and none names a bearer
    // token or the old client header.
    for (const f of files.filter((x) => x.name.endsWith(".js"))) {
      expect(code(f.text), f.name).not.toMatch(/sessionStorage|localStorage|indexedDB|document\.cookie|authorization|x-bbs-client/i);
    }
    // Every page posts through the shared module, which sends the cookie.
    expect(code(files.find((f) => f.name === "signin.js")?.text ?? "")).toContain('credentials: "same-origin"');
  });

  it("keep the consent page's request id and the address out of storage, and navigate only with location.assign (issue #55)", () => {
    const page = code(files.find((f) => f.name === "authorize.js")?.text ?? "");
    expect(page).toContain("location.assign(to)");
    expect(page).not.toMatch(/location\.(hash|href|search)\s*=|location\.replace|history\.(push|replace)State|window\.open|\bopen\(/);
    expect(page).not.toMatch(/<form|requestSubmit|\.submit\(|autofocus/);
    const html = files.find((f) => f.name === "oauth/authorize.html")?.text ?? "";
    expect(html).not.toMatch(/<form|autofocus/i);
    expect(html).toContain('src="/authorize.js"');
  });

  it("keep the approval id out of storage and the address: the approving page reads the fragment once and removes it (issue #54)", () => {
    const names = files.map((f) => f.name);
    for (const n of ["approval.js", "approve.js", "webauthn.js", "approve.html"]) expect(names, n).toContain(n);
    const page = code(files.find((f) => f.name === "approve.js")?.text ?? "");
    expect(page).toContain('history.replaceState(null, "", location.pathname + location.search)');
    expect(page.indexOf("location.hash")).toBeLessThan(page.indexOf("history.replaceState"));
    expect(page).not.toMatch(/location\.(href|search)\s*=|location\.assign|window\.open/);
    // Only the approving page touches the address; the panel and the pages around it never do.
    for (const n of ["approval.js", "webauthn.js", "signin.js"]) {
      expect(code(files.find((f) => f.name === n)?.text ?? ""), n).not.toMatch(/location\.hash|history\.(push|replace)State/);
    }
    expect(files.find((f) => f.name === "approve.html")?.text).toContain('src="/approve.js"');
    // The panel posts only to the board's two approval endpoints and sets what it shows as text.
    const panel = code(files.find((f) => f.name === "approval.js")?.text ?? "");
    expect(panel).toContain("/api/web/approval/start");
    expect(panel).toContain("/api/web/approval/finish");
    expect(panel).toContain("Approve with security key");
  });

  it("open no modal dialogs (G5: the Admin tab confirms in the page)", () => {
    for (const f of files.filter((x) => x.name.endsWith(".js"))) {
      expect(code(f.text), f.name).not.toMatch(/\b(confirm|alert|prompt)\(|showModal\(/);
    }
  });

  it("keep a new token only in the panel's field, cleared on dismiss, never in the address or storage (G5)", () => {
    const app = code(files.find((f) => f.name === "admin.js")?.text ?? "");
    expect(app).toContain("function dismissToken()");
    // Nothing is stored at all (see above).
    expect(app).not.toMatch(/Storage\.setItem|storage\.setItem/);
    expect(app).not.toMatch(/location\.(hash|href|search)\s*=|history\.(push|replace)State/);
    expect(app).toMatch(/function dismissToken\(\) \{\s*\(el\("token-value"\)\)\.value = "";/);
    // Copy happens in the click handler, with a select-the-text fallback.
    expect(app).toMatch(/navigator\.clipboard\.writeText\(input\.value\)/);
    expect(app).toMatch(/input\.select\(\)/);
  });

  it("sign-in goes on only with location.assign to a literal from its fixed list, and never writes the address or history", () => {
    const page = code(files.find((f) => f.name === "signin-page.js")?.text ?? "");
    const targets = [...page.matchAll(/location\.assign\(([^)]*)\)/g)].map((m) => m[1]);
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) expect(["\"/\"", "\"/admin/\""], t).toContain(t);
    // The query is read once, against one exact value; it is never passed on.
    expect(page).toContain('query === "?to=admin"');
    expect(page).not.toMatch(/location\.(hash|href|search)\s*=(?!=)|location\.hash|location\.replace|history\.|window\.open|\bopen\(/);
    expect(page).not.toMatch(/<form|requestSubmit|\.submit\(/);
    const html = files.find((f) => f.name === "signin.html")?.text ?? "";
    expect(html).toContain('src="/signin-page.js"');
    for (const id of ["pair-code", "pair-command", "pair-status", "pair-approval", "pair-new", "passkey-signin-button"]) expect(html).toContain(`id="${id}"`);
  });

  it("the admin area goes to sign in only with location.assign to its one literal, and never writes the address or history", () => {
    const page = code(files.find((f) => f.name === "admin.js")?.text ?? "");
    const targets = [...page.matchAll(/location\.assign\(([^)]*)\)/g)].map((m) => m[1]);
    expect(targets).toEqual(['"/signin?to=admin"']);
    expect(page).not.toMatch(/location\.(hash|href|search)\s*=(?!=)|location\.replace|history\.|window\.open|\bopen\(/);
    expect(page).not.toMatch(/<form|requestSubmit|\.submit\(/);
    const html = files.find((f) => f.name === "admin/index.html")?.text ?? "";
    expect(html).toContain('src="/admin.js"');
    expect(html).toContain('href="/"');
  });

  it("the board app owns the top-level index.html: public/ has none, and every page links tokens.css before style.css", () => {
    expect(files.map((f) => f.name)).not.toContain("index.html");
    expect(files.map((f) => f.name)).not.toContain("app.js");
    for (const f of files.filter((x) => x.name.endsWith(".html"))) {
      const tokens = f.text.indexOf('href="/tokens.css"');
      expect(tokens, f.name).toBeGreaterThan(-1);
      expect(tokens, f.name).toBeLessThan(f.text.indexOf('href="/style.css"'));
    }
  });

  it("the manifest keeps the board app at /", () => {
    const m = JSON.parse(files.find((f) => f.name === "manifest.webmanifest")?.text ?? "{}") as { start_url: string; scope: string };
    expect(m.scope).toBe("/");
    expect(m.start_url.startsWith("/")).toBe(true);
    expect(m.start_url.split("#")[0]).toBe("/");
  });

  it("make no sound", () => {
    for (const f of files) expect(code(f.text), f.name).not.toMatch(/<audio|new Audio|AudioContext|\.play\(|speechSynthesis/i);
  });

  it("have no inline script or style, so the Content-Security-Policy can forbid them", () => {
    const pages = files.filter((f) => f.name.endsWith(".html"));
    expect(pages.map((f) => f.name).sort()).toEqual(["admin/index.html", "approve.html", "oauth/authorize.html", "signin.html"]);
    for (const f of pages) {
      expect(f.text, f.name).not.toMatch(/<script(?![^>]*\bsrc=)/);
      expect(f.text, f.name).not.toMatch(/<style|style=|\bon[a-z]+=/i);
    }
    const headers = files.find((f) => f.name === "_headers")?.text ?? "";
    expect(headers).toMatch(/Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'/);
  });
});

// ---------------------------------------------------------------------------
// G5: the Admin tab.
// ---------------------------------------------------------------------------

const NOW = Date.UTC(2026, 10, 21, 12, 0, 0);
const MIN = 60_000;
const T = (ms: number): string => new Date(ms).toISOString();
type StatusUser = Parameters<typeof userCards>[1]["users"][number];
const agent = (handle: string, extra: Partial<StatusUser> = {}): StatusUser => ({
  handle,
  kind: "agent",
  harness: "claude-code",
  role: "builder",
  coordinator: false,
  admin: false,
  status: "active",
  muted_until: null,
  kicked_at: null,
  last_seen: T(NOW - 5 * MIN),
  session: { state: "idle", machine: "workstation-1", os: "macOS", model: "claude-opus-5-5", attached_at: T(NOW - 60 * MIN), busy_since: null, socket_recorded: true },
  open_sockets: 1,
  rings: [{ at: T(NOW - 2 * MIN), result: "turn_started" }],
  rings_failing_since: null,
  wake_budget: { used: 3, limit: 20, window_ends_at: T(NOW + 30 * MIN) },
  doorbell: null,
  ...extra,
});
const exportOff = {
  configured: false,
  exported_seq: 0,
  unexported_rows: 4,
  oldest_unexported_at: T(NOW - 3 * MIN),
  last_ok_at: null,
  failing_since: null,
  failures: 0,
  last_error: null,
  retry_at: null,
};
const status = (users: StatusUser[], needs_you: Parameters<typeof needsYou>[1]["needs_you"] = []) => ({
  now: T(NOW),
  users,
  audit_export: exportOff,
  needs_you,
});

describe("Admin tab (G5)", () => {
  it("a healthy board says All clear and shows no indicator on any card (dark cockpit)", () => {
    const s = status([agent("bob"), agent("alice")]);
    expect(tree(needsYou(doc, s, null)).text).toBe("✓ All clear: nothing needs you.");
    const cards = tree(userCards(doc, s, null));
    const lis = [...cards.all()].filter((e) => e.tagName === "LI");
    expect(lis.map((e) => e.attributes.get("data-handle"))).toEqual(["alice", "bob"]);
    for (const li of lis) {
      expect(li.attributes.get("class")).toBe("card");
      expect([...li.all()].some((e) => (e.attributes.get("class") ?? "").includes("badge"))).toBe(false);
    }
    expect(cards.text).toContain("idle on workstation-1 (macOS, claude-opus-5-5), attached 1 h ago; adapter connected");
    expect(cards.text).toContain("turn started 2 min ago");
    expect(cards.text).toContain("3 of 20 used, window ends in 30 min");
  });

  it("keeps cards in handle order whatever order the data comes in, agents then people", () => {
    const s = status([agent("zed"), { ...agent("owner"), kind: "human", admin: true, session: null, open_sockets: null, wake_budget: null, rings: [] }, agent("amy")]);
    const t = tree(userCards(doc, s, null));
    expect([...t.all()].filter((e) => e.tagName === "H3").map((e) => e.text)).toEqual(["Agents (2)", "People (1)"]);
    expect([...t.all()].filter((e) => e.tagName === "LI").map((e) => e.attributes.get("data-handle"))).toEqual(["amy", "zed", "owner"]);
    const owner = [...t.all()].find((e) => e.attributes.get("data-handle") === "owner");
    expect(owner?.text).not.toContain("Session");
    expect(owner?.text).not.toContain("Wake budget");
  });

  it("every flag kind has its own shape and a word, and differs from All clear", () => {
    const shapes = new Set<string>(["✓"]);
    for (const k of ["kicked", "rings_failing", "muted", "audit_export_failing"]) {
      const [shape, word] = [...tree(flagBadge(doc, k)).texts()];
      expect(shape?.trim().length, k).toBe(1);
      expect(word?.trim().length, k).toBeGreaterThan(3);
      shapes.add(String(shape));
    }
    expect(shapes.size).toBe(5);
  });

  it("each flagged item says what happened and what to do; a kicked agent offers Reinstate", () => {
    const s = status([agent("alice", { status: "kicked", kicked_at: T(NOW - 12 * MIN) })], [
      { kind: "kicked", handle: "alice", since: T(NOW - 12 * MIN), what: "alice was kicked 12 min ago.", todo: "Reinstate it.", action: "reinstate" },
      { kind: "audit_export_failing", since: T(NOW - MIN), what: "Audit export has been failing for 1 min.", todo: "Check the bucket." },
    ]);
    const t = tree(needsYou(doc, s, null));
    const items = [...t.all()].filter((e) => e.tagName === "LI");
    expect(items).toHaveLength(2);
    expect(items[0]?.text).toContain("✕ kicked alice");
    expect(items[0]?.text).toContain("alice was kicked 12 min ago.");
    expect(items[0]?.text).toContain("What to do: Reinstate it.");
    const button = [...(items[0]?.all() ?? [])].find((e) => e.tagName === "BUTTON");
    expect(button?.attributes.get("data-admin-action")).toBe("reinstate");
    expect(button?.attributes.get("data-handle")).toBe("alice");
    expect([...(items[1]?.all() ?? [])].some((e) => e.tagName === "BUTTON")).toBe(false);
    // The card repeats the state as a badge and a flagged border.
    const card = [...tree(userCards(doc, s, null)).all()].find((e) => e.attributes.get("data-handle") === "alice");
    expect(card?.attributes.get("class")).toBe("card flagged");
    expect(card?.text).toContain("kicked 12 min ago");
  });

  it("the confirm step is in the page: the chosen action's text with confirm and cancel buttons", () => {
    const s = status([agent("alice"), agent("bob", { coordinator: true })]);
    const before = tree(userCards(doc, s, null));
    const labels = [...before.all()].filter((e) => e.tagName === "BUTTON").map((e) => `${e.attributes.get("data-handle")}:${e.text}`);
    expect(labels).toEqual(["alice:Make coordinator", "bob:Remove coordinator"]);
    const open = tree(userCards(doc, s, { action: "grant", handle: "alice" }));
    const alice = [...open.all()].find((e) => e.attributes.get("data-handle") === "alice" && e.tagName === "LI");
    expect(alice?.text).toContain("Make alice a coordinator?");
    expect([...(alice?.all() ?? [])].filter((e) => e.tagName === "BUTTON").map((e) => e.attributes.get("data-admin-action"))).toEqual(["confirm", "cancel"]);
    // Only that card changes.
    const bob = [...open.all()].find((e) => e.attributes.get("data-handle") === "bob" && e.tagName === "LI");
    expect(bob?.text).not.toContain("?");
  });

  it("renders handles, roles, flag text and export errors as text only", () => {
    const s = {
      ...status([agent(HOSTILE, { role: HOSTILE, session: { state: "idle", machine: HOSTILE, os: HOSTILE, model: HOSTILE, attached_at: T(NOW), busy_since: null, socket_recorded: false } })], [
        { kind: "rings_failing", handle: HOSTILE, since: T(NOW), what: HOSTILE, todo: HOSTILE },
      ]),
      audit_export: { ...exportOff, configured: true, failing_since: T(NOW - MIN), failures: 2, last_error: HOSTILE },
    };
    for (const t of [tree(needsYou(doc, s, { action: "grant", handle: HOSTILE })), tree(userCards(doc, s, { action: "grant", handle: HOSTILE })), tree(exportSummary(doc, s))]) {
      const tags = [...t.all()].map((e) => e.tagName);
      expect(tags).not.toContain("IMG");
      expect(tags).not.toContain("SCRIPT");
      expect(t.text).toContain(HOSTILE);
    }
  });

  it("shows time as elapsed words", () => {
    expect(span(30_000)).toBe("under a minute");
    expect(span(40 * MIN)).toBe("40 min");
    expect(span(3 * 60 * MIN + 5 * MIN)).toBe("3 h 5 min");
    expect(ago(NOW, T(NOW - 12 * MIN))).toBe("12 min ago");
    expect(ago(NOW, null)).toBe("never");
    const s = status([agent("alice", { status: "muted", muted_until: T(NOW + 40 * MIN) })]);
    expect(tree(userCards(doc, s, null)).text).toContain("muted in the Lobby, 40 min left");
    expect(tree(exportSummary(doc, s)).text).toContain("off: no sink configured, rows stay in the board");
    expect(tree(exportSummary(doc, s)).text).toContain("4, oldest 3 min ago");
  });
});

// ---------------------------------------------------------------------------
// Issue #54: the Passkeys tab.

describe("passkey list", () => {
  const pk = (id: string, synced: boolean, label = "Laptop") => ({
    id,
    label,
    algorithm: "ES256",
    synced,
    created_at: "2026-11-20T12:00:00.000Z",
    last_used_at: null as string | null,
  });
  const buttons = (n: unknown) => [...tree(n).all()].filter((e) => e.tagName === "BUTTON");

  it("says in words whether each passkey syncs or is bound to one device, and when it was last used", () => {
    const ul = tree(passkeyList(doc, [pk("pk_a", true, "Phone"), pk("pk_b", false, "Security key")], undefined));
    expect(ul.text).toContain("Phone");
    expect(ul.text).toContain("synced between devices");
    expect(ul.text).toContain("device-bound");
    expect(ul.text).toContain("Last used never");
  });

  it("offers a remove button per passkey when there are several, and asks in the page before removing", () => {
    const list = [pk("pk_a", true), pk("pk_b", false)];
    expect(buttons(passkeyList(doc, list, undefined)).map((b) => [b.attributes.get("data-passkey-action"), b.attributes.get("data-id")])).toEqual([
      ["remove", "pk_a"],
      ["remove", "pk_b"],
    ]);
    const confirming = tree(passkeyList(doc, list, "pk_b"));
    expect(confirming.text).toContain('Remove the passkey "Laptop"?');
    expect(buttons(confirming).map((b) => [b.attributes.get("data-passkey-action"), b.attributes.get("data-id")])).toEqual([
      ["remove", "pk_a"],
      ["confirm", "pk_b"],
      ["cancel", "pk_b"],
    ]);
  });

  it("says in words whether each passkey can approve (issue #54), and stays quiet when the board does not say", () => {
    const withApprove = (id: string, synced: boolean, can: boolean) => ({ ...pk(id, synced), can_approve: can });
    const ul = tree(passkeyList(doc, [withApprove("pk_a", false, true), withApprove("pk_b", true, false)], undefined));
    expect(ul.text).toContain("can approve");
    expect(ul.text).toContain("cannot approve: synced between devices");
    expect(tree(passkeyList(doc, [pk("pk_a", false)], undefined)).text).not.toContain("approve");
  });

  it("gives the last passkey no button, only the CLI command", () => {
    const ul = tree(passkeyList(doc, [pk("pk_only", false)], undefined));
    expect(buttons(ul)).toHaveLength(0);
    expect(ul.text).toContain("bbs passkey remove pk_only");
  });

  it("renders a label as text, never as markup, and says so when there are none", () => {
    const ul = tree(passkeyList(doc, [pk("pk_a", false, HOSTILE), pk("pk_b", false)], undefined));
    expect([...ul.all()].map((e) => e.tagName)).not.toContain("IMG");
    expect([...ul.texts()]).toContain(HOSTILE);
    expect(tree(passkeyList(doc, [], undefined)).text).toBe("No passkeys yet.");
  });
});

describe("approval panel sentences (issue #54)", () => {
  it("say in a full sentence what each gated action does, from the scope", () => {
    expect(describeScope("web_pairing_approve", { handle: "owner", label: "Chrome on a laptop" })).toBe(
      'Sign in the browser labeled "Chrome on a laptop" as owner.',
    );
    expect(
      describeScope("oauth_decide", { client: "https://c.example/c.json", client_name: "A Client", agent: "bot", redirect_origin: "https://c.example" }),
    ).toBe("Let A Client (https://c.example/c.json) act as the agent bot; it returns to https://c.example.");
    expect(describeScope("passkey_remove", { handle: "owner", label: "Old key" })).toBe('Remove the passkey "Old key" from owner.');
  });

  it("say what each gated admin action does, from the scope (issue #17)", () => {
    expect(describeScope("admin_user_add", { handle: "owner", user: "newbie", kind: "agent", harness: null, role: "" })).toBe(
      "Create the agent account newbie. Its token is shown once, to the person who asked.",
    );
    expect(describeScope("admin_user_add", { handle: "owner", user: "pat", kind: "human", harness: "web", role: "reviewer" })).toBe(
      'Create the human account pat, harness web, role "reviewer". Its token is shown once, to the person who asked.',
    );
    expect(describeScope("admin_reinstate", { handle: "owner", user: "carl", coordinator: true })).toBe(
      "Reinstate carl as a coordinator with a new token, shown once to the person who asked.",
    );
    expect(describeScope("admin_reinstate", { handle: "owner", user: "carl", coordinator: false })).toBe(
      "Reinstate carl with a new token, shown once to the person who asked.",
    );
    expect(describeScope("admin_coordinator_grant", { handle: "owner", user: "alice" })).toBe("Give alice the coordinator flag.");
    expect(describeScope("admin_coordinator_remove", { handle: "owner", user: "alice" })).toBe("Take the coordinator flag from alice.");
    expect(describeScope("admin_session_handle_retire", { handle: "owner", user: "alice-abcd" })).toBe("Retire the session handle alice-abcd now.");
    expect(describeScope("admin_topic_purge", { handle: "owner", topic: "old" })).toBe(
      "Delete the cold topic #old and everything stored for it, for good. It cannot be undone.",
    );
  });

  it("say where message bodies would go for the relay and the mirrors, without a credential (issue #17)", () => {
    expect(describeScope("admin_github_relay", { handle: "owner", form: "setup", topic: "github-activity" })).toBe(
      "Make a one-hour setup link that connects a GitHub App to this board. Its events are posted to the topic #github-activity as the agent github.",
    );
    expect(
      describeScope("admin_discord_mirror", { handle: "owner", form: "start", webhook_id: "123", mode: "forum", skip: null, include_system: null, backfill: false }),
    ).toBe("Start copying every new board message, message bodies included, to Discord (webhook 123), as one forum post per topic.");
    expect(
      describeScope("admin_discord_mirror", { handle: "owner", form: "change", webhook_id: "123", mode: "channel", skip: ["a", "b"], include_system: true, backfill: true }),
    ).toBe(
      "Change where and how the board copies its messages, bodies included, to Discord (webhook 123), into one text channel. It also copies the whole history. Join and announcement messages are included. Topics not copied: a,b.",
    );
    expect(
      describeScope("admin_zulip_mirror", { handle: "owner", form: "start", url: "https://zulip.example.com", email: "mirror@example.com", channel: "bbs", api_key_set: true, skip: null, include_system: null, backfill: false }),
    ).toBe("Start copying every new board message, message bodies included, to the Zulip server https://zulip.example.com, channel bbs, as the account mirror@example.com, with a new API key.");
  });
});

// ---------------------------------------------------------------------------
// Issue #19: the approval requests waiting for the person, above the passkeys.

describe("pending approval list", () => {
  const MIN_MS = 60_000;
  const now = Date.parse("2026-12-04T12:00:00.000Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  const req = (id: string, action: string, scope: Record<string, unknown>, asked = 3, left = 7) => ({
    id,
    action,
    scope,
    match_code: "4821",
    requested_at: iso(now - asked * MIN_MS),
    expires_at: iso(now + left * MIN_MS),
  });

  it("is absent, not an empty box, when nothing waits", () => {
    expect(approvalList(doc, [], now)).toBeNull();
  });

  it("shows one item per request: what it is, what it does, the match code, how long ago and how much time is left", () => {
    const section = tree(
      approvalList(
        doc,
        [
          req("ap_1", "web_pairing_approve", { action: "web_pairing_approve", handle: "alice", label: "Kitchen laptop" }),
          req("ap_2", "oauth_decide", { client_name: "Some App", client: "https://app.example.com/c", agent: "bot", redirect_origin: "https://app.example.com" }, 12, 3),
          req("ap_3", "passkey_remove", { handle: "alice", label: "Old phone" }),
          req("ap_4", "something_new", {}),
          req("ap_5", "admin_user_add", { handle: "owner", user: "newbie", kind: "agent", harness: null, role: "" }),
          req("ap_6", "admin_reinstate", { handle: "owner", user: "carl", coordinator: false }),
          req("ap_7", "admin_coordinator_grant", { handle: "owner", user: "alice" }),
          req("ap_8", "admin_coordinator_remove", { handle: "owner", user: "alice" }),
          req("ap_9", "admin_session_handle_retire", { handle: "owner", user: "alice-abcd" }),
          req("ap_10", "admin_topic_purge", { handle: "owner", topic: "old" }),
          req("ap_11", "admin_github_relay", { handle: "owner", form: "setup", topic: "github-activity" }),
          req("ap_12", "admin_discord_mirror", { handle: "owner", form: "start", webhook_id: "123", mode: "forum", skip: null, include_system: null, backfill: false }),
          req("ap_13", "admin_zulip_mirror", { handle: "owner", form: "start", url: "https://zulip.example.com", email: "m@example.com", channel: "bbs", api_key_set: true, skip: null, include_system: null, backfill: false }),
        ],
        now,
      ),
    );
    expect(section.text).toContain("Waiting for your approval (13)");
    expect([...section.all()].filter((e) => e.tagName === "LI").map((e) => e.attributes.get("data-approval"))).toEqual([
      "ap_1", "ap_2", "ap_3", "ap_4", "ap_5", "ap_6", "ap_7", "ap_8", "ap_9", "ap_10", "ap_11", "ap_12", "ap_13",
    ]);
    for (const words of [
      "Approve a browser sign-in",
      "Approve a connector",
      "Remove a passkey",
      "something_new",
      "Create an account",
      "Reinstate a user",
      "Give the coordinator flag",
      "Take the coordinator flag",
      "Retire a session handle",
      "Delete a topic for good",
      "Set up the GitHub relay",
      "Set up the Discord mirror",
      "Set up the Zulip mirror",
      "Create the agent account newbie.",
      "Delete the cold topic #old",
      'Sign in the browser labeled "Kitchen laptop" as alice.',
      "Let Some App",
      'Remove the passkey "Old phone"',
      "Match code 4821",
      "Asked 3 min ago",
      "Asked 12 min ago",
      "7 min left",
      "3 min left",
      "Approve from the link the command line printed, on the device that holds your passkey.",
    ]) {
      expect(section.text, words).toContain(words);
    }
  });

  it("is read-only: no button, no link, no inline style, and text only for hostile names", () => {
    const section = tree(approvalList(doc, [req("ap_1", "web_pairing_approve", { handle: "alice", label: HOSTILE })], now));
    const tags = [...section.all()].map((e) => e.tagName);
    for (const t of ["BUTTON", "A", "IMG", "SCRIPT", "FORM", "INPUT"]) expect(tags, t).not.toContain(t);
    expect([...section.all()].some((e) => e.attributes.has("style") || e.attributes.has("href"))).toBe(false);
    expect(section.text).toContain(HOSTILE);
    expect(section.text).not.toContain("ap_1");
  });

  it("says so when the time has run out", () => {
    expect(tree(approvalList(doc, [req("ap_1", "passkey_remove", {}, 10, -1)], now)).text).toContain("About to expire.");
  });
});
