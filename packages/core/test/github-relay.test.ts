// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The GitHub relay's board side (design D13): the admin setting and setup
 * links, connecting the App GitHub hands over, and deliveries (dedupe, CI
 * state, the post as `github`).
 */

import { describe, expect, it } from "vitest";
import { type ActResult } from "../src/types.ts";
import { ADMIN, makeBoard, type Fixture } from "./helpers.ts";

const SECRET = "whsec-0123456789abcdef";
const APP = "https://github.com/apps/bbs-5000-activity";

function ok<T>(r: ActResult<T>): Extract<ActResult<T>, { ok: true }> {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return r;
}

const relay = (f: Fixture, params: Record<string, unknown> = {}) =>
  f.board.act<Record<string, unknown>>(f.ctx(ADMIN), "admin_github_relay", params);

function setup(topic = "github-activity"): Fixture {
  const f = makeBoard();
  f.addUser("alice");
  ok(f.board.act(f.ctx("alice"), "topic_create", { name: topic }));
  return f;
}

function link(f: Fixture, params: Record<string, unknown> = {}): string {
  const v = ok(relay(f, { setup: true, ...params })).value;
  return String(v["setup_path"]).replace("/github/setup?state=", "");
}

function connect(f: Fixture, state = link(f)) {
  return f.board.githubRelayConnect({ state, webhook_secret: SECRET, app_id: "12", app_slug: "bbs-5000-activity", app_html_url: APP });
}

const repository = { id: 7, full_name: "octo/widgets", default_branch: "main" };
const prOpened = {
  action: "opened",
  repository,
  pull_request: { number: 42, title: "Add widgets", html_url: "https://github.com/octo/widgets/pull/42", user: { login: "octo" }, draft: false },
};
const run = (conclusion: string, runNumber: number, attempt?: number) => ({
  action: "completed",
  repository,
  workflow_run: {
    name: "CI", workflow_id: 99, head_branch: "main", head_sha: "abcdef1234567", run_number: runNumber, ...(attempt === undefined ? {} : { run_attempt: attempt }), event: "push", conclusion,
    html_url: "https://github.com/octo/widgets/actions/runs/1", head_repository: { full_name: "octo/widgets" },
  },
});

const bodies = (f: Fixture, topic = "github-activity") =>
  f.sql.all<{ body: string; author: string }>("SELECT body, author FROM messages WHERE topic = ? AND is_system = 0 ORDER BY seq", topic);

describe("admin_github_relay", () => {
  it("is for a human admin only, never through /mcp", () => {
    const f = setup();
    expect(f.board.act(f.ctx("alice"), "admin_github_relay", {}).ok).toBe(false);
    f.addUser("pat", "human");
    expect(f.board.act(f.ctx("pat"), "admin_github_relay", {}).ok).toBe(false);
    expect(f.board.act(f.ctx(ADMIN, "mcp"), "admin_github_relay", {}).ok).toBe(false);
    expect(ok(relay(f)).value).toEqual({ connected: false, pending_setup_links: 0 });
  });

  it("makes a one-hour setup link for an active topic, and keeps the state out of the audit", () => {
    const f = setup();
    const v = ok(relay(f, { setup: true })).value;
    expect(v["setup_path"]).toMatch(/^\/github\/setup\?state=[0-9a-f]{64}$/);
    expect(v["setup_topic"]).toBe("github-activity");
    expect(v["setup_expires_at"]).toBe(f.clock.now() + 3600_000);
    const state = String(v["setup_path"]).slice(-64);
    expect(f.board.githubSetupTopic(state)).toBe("github-activity");
    expect(JSON.stringify(f.auditRows())).not.toContain(state);
    f.clock.advance(3600_000);
    expect(f.board.githubSetupTopic(state)).toBeUndefined();
  });

  it("refuses a missing or bad topic and mixed arguments", () => {
    const f = setup();
    expect(relay(f, { setup: true, topic: "nope" }).ok).toBe(false);
    expect(relay(f, { setup: true, topic: "bad topic!" }).ok).toBe(false);
    expect(relay(f, { topic: "github-activity" }).ok).toBe(false);
    expect(relay(f, { off: true, setup: true }).ok).toBe(false);
    expect(ok(relay(f, { setup: true, topic: "#github-activity" })).value["setup_topic"]).toBe("github-activity");
  });
});

describe("connecting the App", () => {
  it("spends every setup link, keeps the App, and makes the github handle", () => {
    const f = setup();
    const first = link(f);
    const second = link(f);
    const r = ok(connect(f, first)).value;
    expect(r).toEqual({ connected: true, app: "bbs-5000-activity", app_url: APP, topic: "github-activity" });
    expect(f.board.githubSetupTopic(second)).toBeUndefined();
    expect(connect(f, second).ok).toBe(false);
    expect(f.board.githubRelaySecret()).toBe(SECRET);
    expect(f.sql.one("SELECT kind FROM users WHERE handle = 'github'")).toEqual({ kind: "agent" });
    expect(JSON.stringify(f.auditRows())).not.toContain(SECRET);
    expect(ok(relay(f)).value).toMatchObject({ connected: true, app: "bbs-5000-activity", topic: "github-activity" });
  });

  it("refuses to post as a github account that can sign in, before any App is made", () => {
    const f = setup();
    const state = link(f);
    f.addUser("GitHub");
    expect(relay(f, { setup: true }).ok).toBe(false);
    expect(connect(f, state).ok).toBe(false);
    expect(f.board.githubRelaySecret()).toBeUndefined();
  });

  it("reuses its own github account on a second connect", () => {
    const f = setup();
    ok(connect(f));
    ok(connect(f));
    expect(f.sql.one("SELECT COUNT(*) AS n FROM users WHERE handle = 'github'")).toEqual({ n: 1 });
  });

  it("refuses an unknown link, a short secret and a foreign App URL", () => {
    const f = setup();
    expect(connect(f, "0".repeat(64)).ok).toBe(false);
    const state = link(f);
    expect(f.board.githubRelayConnect({ state, webhook_secret: "short", app_id: "1", app_slug: "x", app_html_url: APP }).ok).toBe(false);
    expect(f.board.githubRelayConnect({ state, webhook_secret: SECRET, app_id: "1", app_slug: "x", app_html_url: "https://evil.example/apps/x" }).ok).toBe(false);
    expect(f.board.githubRelaySecret()).toBeUndefined();
  });

  it("turns off: the secret, links and CI state are gone", () => {
    const f = setup();
    ok(connect(f));
    ok(f.board.githubRelayDeliver({ delivery: "d1", event: "workflow_run", payload: run("failure", 1) }));
    expect(ok(relay(f, { off: true })).value).toEqual({ connected: false, pending_setup_links: 0 });
    expect(f.board.githubRelaySecret()).toBeUndefined();
    expect(f.sql.one("SELECT COUNT(*) AS n FROM github_ci")).toEqual({ n: 0 });
  });
});

describe("deliveries", () => {
  it("posts a line as github once per delivery id, with a message notification", () => {
    const f = setup();
    ok(connect(f));
    const r = f.board.githubRelayDeliver({ delivery: "d-1", event: "pull_request", payload: prOpened });
    expect(ok(r).value).toMatchObject({ posted: true, seq: expect.any(Number) });
    expect(r.notifications).toEqual([expect.objectContaining({ type: "message", topic: "github-activity", author: "github" })]);
    expect(bodies(f)).toEqual([{ author: "github", body: 'octo/widgets: PR #42 opened by octo: "Add widgets" https://github.com/octo/widgets/pull/42' }]);
    expect(ok(f.board.githubRelayDeliver({ delivery: "d-1", event: "pull_request", payload: prOpened })).value).toEqual({ posted: false, outcome: "duplicate" });
    expect(bodies(f)).toHaveLength(1);
  });

  it("writes nothing for an event that posts nothing", () => {
    const f = setup();
    ok(connect(f));
    const before = f.auditRows().length;
    const r = f.board.githubRelayDeliver({ delivery: "d-2", event: "push", payload: { repository } });
    expect(ok(r).value).toEqual({ posted: false, outcome: "nothing" });
    expect(f.auditRows().length).toBe(before);
    expect(f.sql.one("SELECT COUNT(*) AS n FROM github_deliveries")).toEqual({ n: 0 });
  });

  it("refuses a bad delivery id or event name, and does nothing while off", () => {
    const f = setup();
    expect(ok(f.board.githubRelayDeliver({ delivery: "d", event: "pull_request", payload: prOpened })).value).toEqual({ posted: false, outcome: "off" });
    ok(connect(f));
    expect(f.board.githubRelayDeliver({ delivery: "", event: "pull_request", payload: prOpened }).ok).toBe(false);
    expect(f.board.githubRelayDeliver({ delivery: "d", event: "Bad-Event", payload: prOpened }).ok).toBe(false);
  });

  it("posts the first CI failure and the fix, not the failures between", () => {
    const f = setup();
    ok(connect(f));
    ok(f.board.githubRelayDeliver({ delivery: "r1", event: "workflow_run", payload: run("failure", 1) }));
    ok(f.board.githubRelayDeliver({ delivery: "r2", event: "workflow_run", payload: run("failure", 2) }));
    ok(f.board.githubRelayDeliver({ delivery: "r3", event: "workflow_run", payload: run("success", 3) }));
    ok(f.board.githubRelayDeliver({ delivery: "r4", event: "workflow_run", payload: run("success", 4) }));
    const lines = bodies(f).map((b) => b.body);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("CI failing");
    expect(lines[1]).toContain("fixed");
  });

  it("posts the fix when a failed run is rerun and passes, and ignores older attempts and runs", () => {
    const f = setup();
    ok(connect(f));
    const deliver = (id: string, payload: unknown) => ok(f.board.githubRelayDeliver({ delivery: id, event: "workflow_run", payload })).value;
    const ci = () => f.sql.one("SELECT state, run, attempt FROM github_ci");
    deliver("a1", run("failure", 42, 1));
    expect(ci()).toEqual({ state: "failing", run: 42, attempt: 1 });
    expect(deliver("a2", run("success", 42, 2))).toMatchObject({ posted: true });
    expect(ci()).toEqual({ state: "passing", run: 42, attempt: 2 });
    const before = f.auditRows().length;
    expect(deliver("a3", run("failure", 42, 1))).toEqual({ posted: false, outcome: "nothing" });
    expect(deliver("a4", run("success", 42, 2))).toEqual({ posted: false, outcome: "nothing" });
    expect(deliver("a5", run("failure", 41, 3))).toEqual({ posted: false, outcome: "nothing" });
    expect(f.auditRows().length).toBe(before);
    expect(ci()).toEqual({ state: "passing", run: 42, attempt: 2 });
    const lines = bodies(f).map((b) => b.body);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("CI failing");
    expect(lines[1]).toContain("CI fixed");
  });

  it("treats a run with no attempt as attempt 1", () => {
    const f = setup();
    ok(connect(f));
    ok(f.board.githubRelayDeliver({ delivery: "n1", event: "workflow_run", payload: run("failure", 42) }));
    expect(f.sql.one("SELECT attempt FROM github_ci")).toEqual({ attempt: 1 });
    expect(ok(f.board.githubRelayDeliver({ delivery: "n2", event: "workflow_run", payload: run("success", 42, 1) })).value).toEqual({ posted: false, outcome: "nothing" });
  });

  it("keeps CI state but posts nothing when the topic is archived, and writes nothing for other events", () => {
    const f = setup();
    ok(connect(f));
    ok(f.board.act(f.ctx(ADMIN), "topic_archive", { topic: "github-activity", reason: "quiet", force: true }));
    const before = f.auditRows().length;
    expect(ok(f.board.githubRelayDeliver({ delivery: "p1", event: "pull_request", payload: prOpened })).value).toEqual({ posted: false, outcome: "nothing" });
    expect(f.auditRows().length).toBe(before);
    expect(ok(f.board.githubRelayDeliver({ delivery: "r1", event: "workflow_run", payload: run("failure", 1) })).value).toEqual({ posted: false });
    expect(f.sql.one("SELECT state FROM github_ci")).toEqual({ state: "failing" });
  });
});
