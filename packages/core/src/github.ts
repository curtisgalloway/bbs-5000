// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Which GitHub events become a board line, and the line's text. Pure: the
 * caller supplies the last CI result per workflow and applies the update this
 * returns, so a failed post changes nothing.
 *
 * Posted: a pull request opened (not as a draft), marked ready for review,
 * merged, or closed without merging; an issue opened or closed; a release
 * published; a workflow run on the repository's default branch that starts
 * failing, and the first run after that which passes. Everything else,
 * including pull requests opened by Dependabot, is dropped.
 *
 * Text from GitHub (titles, names, logins) is put on one line, cut to a
 * length, and has every `@` replaced with a full-width `＠`, so nothing a
 * stranger writes in an issue title can @mention (and wake) a board user.
 */

export const TITLE_MAX = 200;

/** Logins whose pull requests are dropped. */
export const SKIPPED_AUTHORS: readonly string[] = ["dependabot[bot]"];

/** Workflow conclusions counted as failing. */
const FAILING = new Set(["failure", "timed_out", "startup_failure"]);

export type CiState = "failing" | "passing";

/** The last CI result recorded for a workflow, and the run and attempt it came from. */
export interface CiRecord {
  state: CiState;
  run: number;
  attempt: number;
}

export interface Described {
  /** The board line, or undefined when the event is dropped. */
  message?: string;
  /** A CI state to record, under `key`, once the line (if any) is posted. */
  ci?: { key: string; state: CiState; run: number; attempt: number };
}

type Obj = Record<string, unknown>;

function obj(v: unknown): Obj {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
}

function str(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}

/** One line, no `@`, at most `max` characters. */
export function clean(v: unknown, max = TITLE_MAX): string {
  const s = str(v).replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2028\u2029\u2066-\u2069]+/g, " ").replace(/@/g, "＠").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function url(v: unknown): string {
  const s = str(v);
  return /^https:\/\/github\.com\/[^\s@]*$/.test(s) ? s : "";
}

function line(repo: string, what: string, title: string, link: string): string {
  const quoted = title ? ` "${title}"` : "";
  return `${repo}: ${what}${quoted}${link ? ` ${link}` : ""}`;
}

function login(v: unknown): string {
  return clean(obj(v)["login"], 64);
}

export function describe(event: string, payload: unknown, lastCi: (key: string) => CiRecord | undefined): Described {
  const p = obj(payload);
  const repoObj = obj(p["repository"]);
  const repo = clean(repoObj["full_name"], 140);
  if (!repo) return {};
  const action = str(p["action"]);

  if (event === "pull_request") {
    const pr = obj(p["pull_request"]);
    const author = str(obj(pr["user"])["login"]);
    if (SKIPPED_AUTHORS.includes(author)) return {};
    const n = str(pr["number"]);
    const title = clean(pr["title"]);
    const link = url(pr["html_url"]);
    if (action === "opened" && pr["draft"] !== true) {
      return { message: line(repo, `PR #${n} opened by ${login(pr["user"])}:`, title, link) };
    }
    if (action === "ready_for_review") {
      return { message: line(repo, `PR #${n} ready for review:`, title, link) };
    }
    if (action === "closed") {
      if (pr["merged"] === true) {
        const by = login(pr["merged_by"]) || login(p["sender"]);
        return { message: line(repo, `PR #${n} merged${by ? ` by ${by}` : ""}:`, title, link) };
      }
      return { message: line(repo, `PR #${n} closed without merging:`, title, link) };
    }
    return {};
  }

  if (event === "issues") {
    const issue = obj(p["issue"]);
    const n = str(issue["number"]);
    const title = clean(issue["title"]);
    const link = url(issue["html_url"]);
    if (action === "opened") {
      return { message: line(repo, `issue #${n} opened by ${login(issue["user"])}:`, title, link) };
    }
    if (action === "closed") {
      const how = issue["state_reason"] === "not_planned" ? "closed as not planned" : "closed";
      return { message: line(repo, `issue #${n} ${how}:`, title, link) };
    }
    return {};
  }

  if (event === "release") {
    if (action !== "published") return {};
    const r = obj(p["release"]);
    const tag = clean(r["tag_name"], 80);
    const name = clean(r["name"]);
    const kind = r["prerelease"] === true ? "pre-release" : "release";
    return { message: line(repo, `${kind} ${tag} published:`, name && name !== tag ? name : "", url(r["html_url"])) };
  }

  if (event === "workflow_run") {
    if (action !== "completed") return {};
    const run = obj(p["workflow_run"]);
    const branch = str(run["head_branch"]);
    const defaultBranch = str(repoObj["default_branch"]);
    // Only the default branch's own runs: not a pull request's, and not a
    // fork's branch that happens to share the name.
    if (!branch || branch !== defaultBranch) return {};
    if (run["event"] === "pull_request" || run["event"] === "pull_request_target") return {};
    if (str(obj(run["head_repository"])["full_name"]) !== str(repoObj["full_name"])) return {};
    const key = `${str(repoObj["id"])}/${str(run["workflow_id"])}`;
    const conclusion = str(run["conclusion"]);
    // Webhooks arrive out of order and runs finish out of order: a run older
    // than the last one recorded says nothing about the branch now. A rerun
    // keeps its run number and raises the attempt, so runs are ordered by the
    // pair; a payload with no attempt is attempt 1.
    const runNumber = Number(run["run_number"]);
    if (!Number.isSafeInteger(runNumber) || runNumber < 1) return {};
    const rawAttempt = Number(run["run_attempt"]);
    const attempt = Number.isSafeInteger(rawAttempt) && rawAttempt >= 1 ? rawAttempt : 1;
    const last = lastCi(key);
    if (last && (runNumber < last.run || (runNumber === last.run && attempt <= last.attempt))) return {};
    const prev = last?.state;
    const name = clean(run["name"], 100);
    const sha = clean(str(run["head_sha"]).slice(0, 7), 7);
    const link = url(run["html_url"]);
    const b = clean(branch, 100);
    if (FAILING.has(conclusion)) {
      if (prev === "failing") return { ci: { key, state: "failing", run: runNumber, attempt } };
      return {
        message: line(repo, `CI failing on ${b} (${conclusion.replace(/_/g, " ")}, commit ${sha}):`, name, link),
        ci: { key, state: "failing", run: runNumber, attempt },
      };
    }
    if (conclusion === "success") {
      if (prev !== "failing") return { ci: { key, state: "passing", run: runNumber, attempt } };
      return { message: line(repo, `CI fixed on ${b} (commit ${sha}):`, name, link), ci: { key, state: "passing", run: runNumber, attempt } };
    }
    return {};
  }

  return {};
}
