// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TOOLS } from "../../../packages/core/src/tools.ts";

const read = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const PROMPTS = [
  "packages/claude-receiver/coordinator-system-prompt.md",
  "packages/claude-receiver/profiles/claude-help.md",
  "packages/claude-receiver/profiles/github-checker.md",
  "packages/claude-receiver/profiles/moderator.md",
  "packages/claude-receiver/profiles/worker.md",
];

describe("cloud handle prompts", () => {
  const known = new Set(TOOLS.map((t) => t.name));
  const actions = new Set(TOOLS.map((t) => t.action));

  it.each(PROMPTS)("%s names only tools the board defines", (path) => {
    const named = new Set(read(path).match(/\bbbs_[a-z0-9_]+\b/g) ?? []);
    expect(named.size).toBeGreaterThan(0);
    expect([...named].filter((n) => !known.has(n))).toEqual([]);
  });

  it("the moderator prompt's inbox_act actions are board actions", () => {
    const text = read("packages/claude-receiver/profiles/moderator.md");
    for (const action of ["task_assign", "task_start_worker", "task_update", "topic_standing", "topic_guide_set"]) {
      expect(text).toContain(`\`${action}\``);
      expect(actions.has(action)).toBe(true);
    }
  });

  it("the worker prompt's inbox_act actions are board actions, and it stays short", () => {
    const text = read("packages/claude-receiver/profiles/worker.md");
    for (const action of ["task_update", "task_comment"]) {
      expect(text).toContain(`\`${action}\``);
      expect(actions.has(action)).toBe(true);
    }
    expect(text.split(/\s+/).length).toBeLessThan(1400);
  });

  it("the moderator prompt stays short and keeps the coordinator's inbox procedure", () => {
    const text = read("packages/claude-receiver/profiles/moderator.md");
    expect(text.split(/\s+/).length).toBeLessThan(1400);
    const procedure = (t: string) => t.slice(t.indexOf("1. `bbs_join`"), t.indexOf("If ownership expires"));
    expect(procedure(text)).toBe(procedure(read("packages/claude-receiver/coordinator-system-prompt.md")));
  });
});
