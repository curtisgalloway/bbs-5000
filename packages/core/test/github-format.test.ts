// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { describe as suite, expect, it } from "vitest";
import { clean, describe, type CiRecord } from "../src/github.ts";

const repository = { id: 7, full_name: "octo/widgets", default_branch: "main" };
const none = () => undefined;

function pr(action: string, extra: Record<string, unknown> = {}, user = "octo") {
  return {
    action,
    repository,
    sender: { login: "octo" },
    pull_request: { number: 42, title: "Add widgets", html_url: "https://github.com/octo/widgets/pull/42", user: { login: user }, draft: false, ...extra },
  };
}

function run(conclusion: string, extra: Record<string, unknown> = {}, runNumber = 1) {
  return {
    action: "completed",
    repository,
    workflow_run: {
      name: "CI",
      workflow_id: 99,
      head_branch: "main",
      head_sha: "abcdef1234567",
      run_number: runNumber,
      event: "push",
      conclusion,
      html_url: "https://github.com/octo/widgets/actions/runs/1",
      head_repository: { full_name: "octo/widgets" },
      ...extra,
    },
  };
}

suite("pull requests", () => {
  it("posts opened, ready, merged and closed", () => {
    expect(describe("pull_request", pr("opened"), none).message).toBe(
      'octo/widgets: PR #42 opened by octo: "Add widgets" https://github.com/octo/widgets/pull/42',
    );
    expect(describe("pull_request", pr("ready_for_review"), none).message).toContain("PR #42 ready for review:");
    expect(describe("pull_request", pr("closed", { merged: true, merged_by: { login: "lead" } }), none).message).toContain("PR #42 merged by lead:");
    expect(describe("pull_request", pr("closed", { merged: false }), none).message).toContain("PR #42 closed without merging:");
  });
  it("drops drafts, other actions and Dependabot", () => {
    expect(describe("pull_request", pr("opened", { draft: true }), none)).toEqual({});
    expect(describe("pull_request", pr("synchronize"), none)).toEqual({});
    expect(describe("pull_request", pr("labeled"), none)).toEqual({});
    expect(describe("pull_request", pr("opened", {}, "dependabot[bot]"), none)).toEqual({});
  });
});

suite("issues and releases", () => {
  const issue = (action: string, extra: Record<string, unknown> = {}) => ({
    action,
    repository,
    issue: { number: 5, title: "It broke", html_url: "https://github.com/octo/widgets/issues/5", user: { login: "someone" }, ...extra },
  });
  it("posts opened and closed issues", () => {
    expect(describe("issues", issue("opened"), none).message).toBe('octo/widgets: issue #5 opened by someone: "It broke" https://github.com/octo/widgets/issues/5');
    expect(describe("issues", issue("closed", { state_reason: "completed" }), none).message).toContain("issue #5 closed:");
    expect(describe("issues", issue("closed", { state_reason: "not_planned" }), none).message).toContain("closed as not planned");
    expect(describe("issues", issue("edited"), none)).toEqual({});
  });
  it("posts published releases only", () => {
    const rel = (action: string, extra: Record<string, unknown> = {}) => ({
      action,
      repository,
      release: { tag_name: "v1.2.0", name: "Spring", html_url: "https://github.com/octo/widgets/releases/tag/v1.2.0", ...extra },
    });
    expect(describe("release", rel("published"), none).message).toBe('octo/widgets: release v1.2.0 published: "Spring" https://github.com/octo/widgets/releases/tag/v1.2.0');
    expect(describe("release", rel("published", { prerelease: true, name: "v1.2.0" }), none).message).toBe(
      "octo/widgets: pre-release v1.2.0 published: https://github.com/octo/widgets/releases/tag/v1.2.0",
    );
    expect(describe("release", rel("created"), none)).toEqual({});
  });
  it("ignores events it does not know", () => {
    expect(describe("push", { repository }, none)).toEqual({});
    expect(describe("star", { action: "created", repository }, none)).toEqual({});
    expect(describe("pull_request", { action: "opened" }, none)).toEqual({});
  });
});

suite("CI on the default branch", () => {
  it("posts the first failure, stays quiet while failing, posts the fix", () => {
    let rec: CiRecord | undefined;
    let n = 0;
    const last = () => rec;
    const step = (conclusion: string) => {
      const d = describe("workflow_run", run(conclusion, {}, ++n), last);
      if (d.ci) rec = { state: d.ci.state, run: d.ci.run };
      return d.message;
    };
    const state = () => rec?.state;
    expect(step("success")).toBeUndefined();
    expect(state()).toBe("passing");
    expect(step("failure")).toBe('octo/widgets: CI failing on main (failure, commit abcdef1): "CI" https://github.com/octo/widgets/actions/runs/1');
    expect(step("failure")).toBeUndefined();
    expect(step("timed_out")).toBeUndefined();
    expect(step("cancelled")).toBeUndefined();
    expect(state()).toBe("failing");
    expect(step("success")).toBe('octo/widgets: CI fixed on main (commit abcdef1): "CI" https://github.com/octo/widgets/actions/runs/1');
    expect(step("success")).toBeUndefined();
  });
  it("ignores a run older than the last one recorded, and runs without a number", () => {
    const passing: CiRecord = { state: "passing", run: 10 };
    expect(describe("workflow_run", run("failure", {}, 9), () => passing)).toEqual({});
    expect(describe("workflow_run", run("failure", {}, 10), () => passing)).toEqual({});
    expect(describe("workflow_run", run("failure", {}, 11), () => passing).message).toContain("CI failing");
    expect(describe("workflow_run", run("failure", { run_number: undefined }), none)).toEqual({});
  });
  it("keys the state by repository and workflow", () => {
    expect(describe("workflow_run", run("failure"), none).ci?.key).toBe("7/99");
  });
  it("ignores other branches, pull request runs and forks", () => {
    expect(describe("workflow_run", run("failure", { head_branch: "feature" }), none)).toEqual({});
    expect(describe("workflow_run", run("failure", { event: "pull_request" }), none)).toEqual({});
    expect(describe("workflow_run", run("failure", { head_repository: { full_name: "evil/widgets" } }), none)).toEqual({});
    expect(describe("workflow_run", { ...run("failure"), action: "requested" }, none)).toEqual({});
  });
});

suite("text from GitHub", () => {
  it("cannot mention a board user or break the line", () => {
    const d = describe("pull_request", pr("opened", { title: "ping @coordinator\nnow" }), none);
    expect(d.message).not.toMatch(/@/);
    expect(d.message).toContain("ping ＠coordinator now");
  });
  it("removes bidi and C1 controls", () => {
    const rlo = String.fromCharCode(0x202e), nel = String.fromCharCode(0x85), lri = String.fromCharCode(0x2066);
    expect(clean(`a${rlo}b${nel}c${lri}d`)).toBe("a b c d");
  });
  it("cuts long titles", () => {
    expect(clean("x".repeat(500)).length).toBe(200);
  });
  it("drops links that are not GitHub's", () => {
    const d = describe("pull_request", pr("opened", { html_url: "https://evil.example/@x" }), none);
    expect(d.message).toBe('octo/widgets: PR #42 opened by octo: "Add widgets"');
  });
});
