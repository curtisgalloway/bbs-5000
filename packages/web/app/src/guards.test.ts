// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/// <reference types="node" />

// The web view's security rules (AGENTS.md), enforced over every file under
// packages/web/app/ the way render.test.ts enforces them over public/: user
// text only as React text or attribute values, no inline style, no web storage,
// nothing from another origin, no sound, no modal dialogs. The test files
// themselves and the fake board they use (src/testing/, never imported by the
// app) are not scanned: they have to name the forbidden things to look for them
// (the hostile strings the component tests feed in).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEGACY } from "./logic.ts";

const root = join(import.meta.dirname, "..");
const files = readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => {
    const name = join(e.parentPath, e.name).slice(root.length + 1);
    return { name, text: readFileSync(join(root, name), "utf8") };
  })
  .filter((f) => !/\.test\.tsx?$/.test(f.name) && !f.name.startsWith("src/testing/"));
const sources = files.filter((f) => /\.(tsx?|css|html)$/.test(f.name));
const scripts = files.filter((f) => /\.tsx?$/.test(f.name));
const html = files.find((f) => f.name === "index.html");

/** The file's code: comments out (they may say what is forbidden). */
const code = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/<!--[\s\S]*?-->/g, "");

describe("the board app's files", () => {
  it("covers the sources it means to", () => {
    const names = files.map((f) => f.name);
    for (const n of ["index.html", "src/App.tsx", "src/api.ts", "src/app.css", "src/main.tsx"]) expect(names, n).toContain(n);
  });

  it("render user text only as React text or attribute values, never as markup", () => {
    for (const f of scripts) {
      expect(code(f.text), f.name).not.toMatch(
        /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|srcDoc/,
      );
    }
  });

  it("carry no inline style: all styling is classes in a style sheet", () => {
    for (const f of sources) {
      expect(code(f.text), f.name).not.toMatch(/\bstyle\s*=|<style|setAttribute\(\s*["']style|\.style\b|cssText/);
    }
  });

  it("keep nothing in web storage or a cookie, and send no bearer token or client header", () => {
    for (const f of scripts) {
      expect(code(f.text), f.name).not.toMatch(/sessionStorage|localStorage|indexedDB|document\.cookie|authorization|x-bbs-client/i);
    }
  });

  it("post only through api.ts, to this origin, with the session cookie", () => {
    for (const f of scripts.filter((x) => x.name !== "src/api.ts")) expect(code(f.text), f.name).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon/);
    const api = code(files.find((f) => f.name === "src/api.ts")?.text ?? "");
    expect(api).toContain('credentials: "same-origin"');
    expect(api).toContain("`/api/${tool}`");
  });

  it("load nothing from another origin (no CDN, no external fonts)", () => {
    // The SVG namespace name is an identifier, not something loaded.
    const strip = (t: string): string => t.replaceAll('xmlns="http://www.w3.org/2000/svg"', "");
    for (const f of sources) expect(strip(f.text), f.name).not.toMatch(/https?:\/\/|\/\/[a-z0-9.-]+\.[a-z]{2,}\//i);
    for (const f of files.filter((x) => x.name.endsWith(".css"))) expect(f.text, f.name).not.toMatch(/@import|url\(/);
  });

  it("make no sound and open no modal dialogs", () => {
    for (const f of scripts) {
      expect(code(f.text), f.name).not.toMatch(/<audio|new Audio|\bAudio\(|AudioContext|\.play\(|speechSynthesis/i);
      expect(code(f.text), f.name).not.toMatch(/\b(confirm|alert|prompt)\(|showModal\(/);
    }
  });

  it("leave the address only with location.assign, and put topic names into a fragment only through encodeURIComponent", () => {
    for (const f of scripts) {
      expect(code(f.text), f.name).not.toMatch(/location\.(href|replace)\b|window\.open|\bopen\(/);
      for (const m of code(f.text).matchAll(/topic\/\$\{(?!encodeURIComponent\()/g)) expect.fail(`${f.name}: topic name in a fragment without encodeURIComponent: ${m[0]}`);
      for (const m of code(f.text).matchAll(/#topic\/["'`]\s*\+/g)) expect.fail(`${f.name}: ${m[0]}`);
    }
    expect(code(files.find((f) => f.name === "src/logic.ts")?.text ?? "")).toContain("#topic/${encodeURIComponent(name)}");
    expect(code(files.find((f) => f.name === "src/App.tsx")?.text ?? "")).toContain("location.assign(url)");
  });

  it("import nothing but react, react/jsx-runtime and react-dom/client, and depend on react and react-dom only", () => {
    const allowed = new Set(["react", "react/jsx-runtime", "react-dom/client"]);
    for (const f of scripts) {
      const specifiers = [
        ...code(f.text).matchAll(/\b(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']/g),
        ...code(f.text).matchAll(/\bimport\s*["']([^"']+)["']/g),
        ...code(f.text).matchAll(/\bimport\(\s*["']([^"']+)["']/g),
        ...code(f.text).matchAll(/\brequire\(\s*["']([^"']+)["']/g),
      ].map((m) => m[1] as string);
      for (const spec of specifiers) {
        if (spec.startsWith("./") || spec.startsWith("../")) continue;
        expect(allowed.has(spec), `${f.name} imports ${spec}`).toBe(true);
      }
    }
    expect(scripts.some((f) => /from "react-dom\/client"/.test(f.text))).toBe(true);
    const pkg = JSON.parse(readFileSync(join(root, "..", "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual(["react", "react-dom"]);
  });

  it("navigate only to a string literal or an address from the fixed legacy table, which holds only /admin/ addresses", () => {
    for (const to of Object.values(LEGACY)) expect(to).toMatch(/^\/admin\//);
    let calls = 0;
    let legacy = 0;
    for (const f of scripts) {
      for (const m of code(f.text).matchAll(/\bnavigate\(([^()]*)\)/g)) {
        calls += 1;
        const arg = (m[1] ?? "").trim();
        expect(/^"[^"\\]*"$/.test(arg) || arg === "route.to", `${f.name}: navigate(${arg})`).toBe(true);
      }
      // The table is the only source of a legacy route's address.
      for (const m of code(f.text).matchAll(/kind:\s*"legacy",[^}]*/g)) {
        legacy += 1;
        expect(m[0], f.name).toMatch(/to:\s*LEGACY\[/);
      }
    }
    expect(calls).toBeGreaterThan(0);
    expect(legacy).toBeGreaterThan(0);
  });

  it("link only with topicHref(...), taskHref(...), a checked outsideHref(...) or a string literal", () => {
    let hrefs = 0;
    for (const f of scripts) {
      for (const m of code(f.text).matchAll(/\bhref=\{([^{}]*)\}/g)) {
        hrefs += 1;
        const expr = (m[1] ?? "").trim();
        expect(/^(?:topicHref|taskHref)\([^()]*\)$/.test(expr) || /^outsideHref\([a-z]+\) \?\? undefined$/.test(expr) || /^"[^"\\]*"$/.test(expr), `${f.name}: href={${expr}}`).toBe(true);
      }
      // A template literal or a concatenation inside the braces would hide a built address.
      for (const m of code(f.text).matchAll(/\bhref=\{[^}]*[`+][^}]*\}/g)) expect.fail(`${f.name}: ${m[0]}`);
    }
    expect(hrefs).toBeGreaterThan(0);
  });

  it("start every source file with the SPDX header", () => {
    for (const f of sources) {
      expect(f.text.slice(0, 300), f.name).toContain("SPDX-FileCopyrightText: 2026 Curtis Galloway");
      expect(f.text.slice(0, 300), f.name).toContain("SPDX-License-Identifier: Apache-2.0");
    }
  });
});

describe("index.html", () => {
  it("has one module script from this origin, no inline script or style, and no event-handler attributes", () => {
    const text = html?.text ?? "";
    expect(text).not.toBe("");
    expect(text).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(text).not.toMatch(/<style|style=|\bon[a-z]+=/i);
    expect(text.match(/<script\b/g)).toHaveLength(1);
    expect(text).toContain('<script type="module" src="/src/main.tsx"></script>');
    expect(text).toContain('<link rel="stylesheet" href="/tokens.css">');
    expect(text).not.toMatch(/https?:\/\//);
  });
});
