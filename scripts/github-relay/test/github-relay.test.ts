// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseArgs, relayDeployConfig, runGithubRelay, StepError, type Deps, type RunResult } from "../github-relay.ts";

const KEY = "k".repeat(40);
const ENV = { BBS_GITHUB_TOKEN: "tok", BBS_GITHUB_SETUP_KEY: KEY, CLOUDFLARE_API_TOKEN: "cf", CLOUDFLARE_ACCOUNT_ID: "acct" };

function deps(over: Partial<Deps> & { configured?: boolean } = {}) {
  const runs: { args: readonly string[]; stdin?: string | undefined }[] = [];
  const logs: string[] = [];
  const files: Record<string, string> = {};
  const d: Deps = {
    env: ENV,
    run: async (_cmd, args, stdin): Promise<RunResult> => {
      runs.push({ args, stdin });
      return { code: 0, stdout: "", stderr: "" };
    },
    readFile: (p) => readFileSync(p, "utf8"),
    writeFile: (p, t) => void (files[p] = t),
    fetch: async () => ({ status: 200, text: async () => JSON.stringify({ ok: true, configured: over.configured ?? false }) }),
    log: (l) => void logs.push(l),
    sleep: async () => {},
    ...over,
  };
  return { d, runs, logs, files };
}

describe("parseArgs", () => {
  it("needs a domain and fills in the defaults", () => {
    expect(() => parseArgs([])).toThrow(StepError);
    expect(parseArgs(["--domain", "example.com"])).toEqual({ domain: "example.com", topic: "github-activity", appName: "example-activity", dryRun: false });
    expect(() => parseArgs(["--domain", "example.com", "--topic", "Bad Topic"])).toThrow(/--topic/);
    expect(() => parseArgs(["--domain", "example.com", "--app-name", "x".repeat(35)])).toThrow(/--app-name/);
    expect(() => parseArgs(["--domain", "https://example.com"])).toThrow(StepError);
  });
});

describe("relayDeployConfig", () => {
  it("adds the custom domain and keeps the object binding", () => {
    const text = relayDeployConfig(readFileSync("packages/github-relay/wrangler.jsonc", "utf8"), "github.example.com");
    const cfg = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
    expect(cfg.routes).toEqual([{ pattern: "github.example.com", custom_domain: true }]);
    expect(cfg.name).toBe("bbs-5000-github");
    expect(cfg.durable_objects.bindings[0].class_name).toBe("RelayObject");
  });
});

describe("runGithubRelay", () => {
  it("deploys, sets secrets on stdin, and prints the setup link", async () => {
    const { d, runs, logs } = deps();
    await runGithubRelay(parseArgs(["--domain", "example.com"]), d);
    expect(runs[0]?.args).toEqual(["--no-install", "wrangler", "deploy", "-c", "packages/github-relay/wrangler.deploy.jsonc"]);
    expect(runs[1]?.args.slice(2, 4)).toEqual(["secret", "bulk"]);
    for (const r of runs) expect(r.args.join(" ")).not.toContain(KEY);
    expect(JSON.parse(runs[1]?.stdin ?? "{}")).toEqual({
      BBS_API_URL: "https://api.example.com",
      BBS_GITHUB_TOKEN: "tok",
      BBS_GITHUB_TOPIC: "github-activity",
      BBS_GITHUB_SETUP_KEY: KEY,
      BBS_GITHUB_APP_NAME: "example-activity",
    });
    expect(logs.join("\n")).toContain(`https://github.example.com/github/setup?key=${KEY}`);
  });

  it("prints no link once an App is connected", async () => {
    const { d, logs } = deps({ configured: true });
    await runGithubRelay(parseArgs(["--domain", "example.com"]), d);
    expect(logs.join("\n")).not.toContain("setup?key=");
  });

  it("refuses missing or weak inputs", async () => {
    const { d } = deps({ env: { ...ENV, BBS_GITHUB_SETUP_KEY: "short", BBS_GITHUB_TOKEN: "" } });
    await expect(runGithubRelay(parseArgs(["--domain", "example.com"]), d)).rejects.toThrow(/BBS_GITHUB_TOKEN, BBS_GITHUB_SETUP_KEY/);
  });

  it("dry run bundles only, without secrets", async () => {
    const { d, runs } = deps({ env: {} });
    await runGithubRelay(parseArgs(["--domain", "example.com", "--dry-run"]), d);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.args).toContain("--dry-run");
  });

  it("fails when the relay never answers", async () => {
    const { d } = deps({ fetch: async () => ({ status: 404, text: async () => "" }) });
    await expect(runGithubRelay(parseArgs(["--domain", "example.com"]), d)).rejects.toThrow(/did not answer/);
  });
});
