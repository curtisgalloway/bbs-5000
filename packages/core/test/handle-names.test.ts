// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Names of new session handles (2026-12-08, design §4 Session handles item 2):
 * from the join's `name`, else its role's first words, else an adjective and an
 * animal; a taken name gets an animal added; a name is never changed later.
 */

import { describe, expect, it } from "vitest";
import { ADJECTIVES, ANIMALS, nameCandidates, slugOf, withWord } from "../src/actions/handle-names.ts";
import { HANDLE_RE } from "../src/params.ts";
import { mcpTools } from "../src/tools.ts";
import type { CallContext } from "../src/types.ts";
import { makeBoard, type Fixture } from "./helpers.ts";

const as = (handle: string, session?: string): CallContext => ({ handle, via: "api", ...(session ? { session } : {}) });

function join(f: Fixture, parent: string, args: Record<string, unknown>): { handle: string; session: string } {
  const r = f.board.act<{ handle: string; session: string }>(as(parent), "join", args);
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
}

function board(): Fixture {
  const f = makeBoard();
  f.addUser("claude-code");
  return f;
}

describe("the word lists", () => {
  it("have 64 distinct short lowercase words each, so a byte's low six bits pick one evenly", () => {
    for (const list of [ADJECTIVES, ANIMALS]) {
      expect(list).toHaveLength(64);
      expect(new Set(list).size).toBe(64);
      for (const w of list) expect(w).toMatch(/^[a-z]{3,6}$/);
    }
  });
});

describe("slugOf and withWord", () => {
  it("keeps the first two words of a role that say something", () => {
    expect(slugOf("fixing Safari export in web-app", 20, true)).toBe("safari-export");
    expect(slugOf("bbs-5000: (no task yet)", 20, true)).toBe("bbs-5000");
    expect(slugOf("Working on issue #61: file attachments", 20, true)).toBe("file-attachments");
    expect(slugOf("working on the task", 20, true)).toBe("");
    expect(slugOf("Naïve ünïcode — 🚀 rocket", 20, true)).toBe("na-ve");
  });

  it("takes a given name whole, made handle-safe, and cuts to the budget without a trailing hyphen", () => {
    expect(slugOf("Memorable Names!", 20, false)).toBe("memorable-names");
    expect(slugOf("--a--b--", 20, false)).toBe("a-b");
    expect(slugOf("attachments-upload", 12, false)).toBe("attachments");
    expect(slugOf("!!!", 20, false)).toBe("");
  });

  it("adds a word, cutting the base and never the word", () => {
    expect(withWord("safari-export", "heron", 20)).toBe("safari-export-heron");
    expect(withWord("attachments-upload", "heron", 14)).toBe("attachme-heron");
    expect(withWord("ab", "walrus", 6)).toBe("walrus");
  });

  it("gives nothing to try when the parent leaves fewer than 4 characters", () => {
    expect(nameCandidates({ role: "safari export" }, 3, 8, (n) => new Uint8Array(n))).toEqual([]);
  });
});

describe("a new session handle's name", () => {
  it("is the join's name when it gives one", () => {
    const f = board();
    expect(join(f, "claude-code", { harness_session: "a", name: "Attachments", role: "fixing Safari export" }).handle).toBe(
      "claude-code-attachments",
    );
  });

  it("comes from the role otherwise", () => {
    const f = board();
    expect(join(f, "claude-code", { harness_session: "a", role: "fixing Safari export in web-app" }).handle).toBe(
      "claude-code-safari-export",
    );
  });

  it("is an adjective and an animal with neither", () => {
    const f = board();
    const h = join(f, "claude-code", { harness_session: "a" }).handle;
    const [adj, animal] = h.slice("claude-code-".length).split("-");
    expect(ADJECTIVES).toContain(adj);
    expect(ANIMALS).toContain(animal);
  });

  it("gets an animal added when the name is taken, in any case", () => {
    const f = board();
    const one = join(f, "claude-code", { harness_session: "a", role: "bbs-5000: (no task yet)" }).handle;
    const two = join(f, "claude-code", { harness_session: "b", role: "bbs-5000: (no task yet)" }).handle;
    expect(one).toBe("claude-code-bbs-5000");
    expect(two).toMatch(/^claude-code-bbs-5000-[a-z]+$/);
    expect(ANIMALS).toContain(two.slice("claude-code-bbs-5000-".length));
    f.sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('CLAUDE-CODE-DOCS', 'agent', 0)");
    expect(join(f, "claude-code", { harness_session: "c", name: "docs" }).handle).toMatch(/^claude-code-docs-[a-z]+$/);
  });

  it("is kept on a later join with the same harness session, whatever name or role it carries", () => {
    const f = board();
    const first = join(f, "claude-code", { harness_session: "a", role: "fixing Safari export" });
    const again = join(f, "claude-code", { harness_session: "a", name: "other", role: "writing docs" });
    expect(again.handle).toBe(first.handle);
    expect(f.sql.one("SELECT role FROM users WHERE handle = ?", first.handle)).toEqual({ role: "writing docs" });
  });

  it("always fits in a handle, under a parent that leaves little room", () => {
    const f = makeBoard();
    const parent = "p".repeat(24);
    f.addUser(parent);
    const h = join(f, parent, { harness_session: "a", name: "a-very-long-name-for-this-work" }).handle;
    expect(h).toBe(`${parent}-a-very`);
    expect(HANDLE_RE.test(h)).toBe(true);
    const random = join(f, parent, { harness_session: "b" }).handle;
    expect(HANDLE_RE.test(random)).toBe(true);
    expect(random.length).toBeLessThanOrEqual(32);
  });

  it("never gets a cut animal word under a parent that leaves little room", () => {
    const f = makeBoard();
    const parent = "q".repeat(27);
    f.addUser(parent);
    f.sql.exec(`INSERT INTO users (handle, kind, created_at) VALUES ('${parent}-docs', 'agent', 0)`);
    const h = join(f, parent, { harness_session: "a", name: "docs" }).handle;
    expect(ANIMALS).toContain(h.slice(parent.length + 1));
  });

  it("is ignored, without refusing the join, when there is no session handle to name or the name is odd", () => {
    const f = board();
    expect(join(f, "claude-code", { name: "attachments" }).handle).toBe("claude-code");
    const long = join(f, "claude-code", { harness_session: "a", name: `${"x".repeat(80)}\u0000` }).handle;
    expect(HANDLE_RE.test(long)).toBe(true);
    expect(f.board.act(as("claude-code"), "join", { harness_session: "b", name: 7 }).ok).toBe(true);
  });

  it("is offered on /mcp and in the CLI's join, from the one tool definition", () => {
    expect(Object.keys(mcpTools().find((t) => t.name === "bbs_join")?.inputSchema.properties ?? {})).toContain("name");
  });

  it("can be mentioned", () => {
    const f = board();
    f.addUser("a");
    const s = join(f, "claude-code", { harness_session: "a", name: "attachments" });
    expect(f.board.act(as("a"), "topic_create", { name: "t" }).ok).toBe(true);
    const post = f.board.act<{ mentions: string[] }>(as("a"), "post", { topic: "t", body: `see @${s.handle}, please` });
    expect(post.ok && post.value.mentions).toEqual(["claude-code-attachments"]);
  });
});
