// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { parseArgs, runDiscordMirror, StepError, type Deps, type RunResult } from "../discord-mirror.ts";

const HOOK = "https://discord.com/api/webhooks/123/secret-part";
const ENV = { BBS_DISCORD_TOKEN: "tok", BBS_DISCORD_WEBHOOK: HOOK, CLOUDFLARE_API_TOKEN: "cf", CLOUDFLARE_ACCOUNT_ID: "acct" };

function deps(over: { env?: Deps["env"]; whoami?: number; hook?: number } = {}) {
  const runs: { args: readonly string[]; stdin?: string | undefined }[] = [];
  const logs: string[] = [];
  const fetched: string[] = [];
  const d: Deps = {
    env: over.env ?? ENV,
    run: async (_cmd, args, stdin): Promise<RunResult> => {
      runs.push({ args, stdin });
      return { code: 0, stdout: "", stderr: "" };
    },
    fetch: async (url) => {
      fetched.push(url);
      if (url.endsWith("/api/bbs_whoami")) {
        const status = over.whoami ?? 200;
        return { status, text: async () => JSON.stringify(status === 200 ? { ok: true, value: { handle: "discord" } } : { ok: false }) };
      }
      return { status: over.hook ?? 200, text: async () => "{}" };
    },
    log: (l) => void logs.push(l),
  };
  return { d, runs, logs, fetched };
}

describe("parseArgs", () => {
  it("needs a domain and fills in the defaults", () => {
    expect(() => parseArgs([])).toThrow(StepError);
    expect(parseArgs(["--domain", "example.com"])).toEqual({ domain: "example.com", mode: "forum", skip: [], system: false, dryRun: false });
    expect(parseArgs(["--domain", "example.com", "--mode", "channel", "--skip", "#admin-log,Lobby", "--system"])).toMatchObject({
      mode: "channel",
      skip: ["admin-log", "Lobby"],
      system: true,
    });
    expect(() => parseArgs(["--domain", "example.com", "--mode", "thread"])).toThrow(/--mode/);
    expect(() => parseArgs(["--domain", "example.com", "--skip", "bad topic"])).toThrow(/--skip/);
  });
});

describe("runDiscordMirror", () => {
  it("checks the inputs, deploys, and sets secrets on stdin only", async () => {
    const { d, runs, fetched } = deps();
    await runDiscordMirror(parseArgs(["--domain", "example.com", "--skip", "admin-log"]), d);
    expect(fetched).toEqual(["https://api.example.com/api/bbs_whoami", HOOK]);
    expect(runs[0]?.args).toEqual(["--no-install", "wrangler", "deploy", "-c", "packages/discord-mirror/wrangler.jsonc"]);
    expect(runs[1]?.args.slice(2, 4)).toEqual(["secret", "bulk"]);
    for (const r of runs) expect(r.args.join(" ")).not.toContain("secret-part");
    expect(JSON.parse(runs[1]?.stdin ?? "{}")).toEqual({
      BBS_API_URL: "https://api.example.com",
      BBS_DISCORD_TOKEN: "tok",
      BBS_DISCORD_WEBHOOK: HOOK,
      BBS_DISCORD_MODE: "forum",
      BBS_DISCORD_SKIP: "admin-log",
      BBS_DISCORD_SYSTEM: "0",
    });
  });

  it("stops before deploying when the token or the webhook is wrong", async () => {
    const bad = deps({ whoami: 401 });
    await expect(runDiscordMirror(parseArgs(["--domain", "example.com"]), bad.d)).rejects.toThrow(/BBS_DISCORD_TOKEN/);
    expect(bad.runs).toEqual([]);
    const gone = deps({ hook: 404 });
    await expect(runDiscordMirror(parseArgs(["--domain", "example.com"]), gone.d)).rejects.toThrow(/BBS_DISCORD_WEBHOOK/);
    expect(gone.runs).toEqual([]);
  });

  it("names what is missing, and refuses a webhook that is not Discord's", async () => {
    const { d } = deps({ env: { ...ENV, BBS_DISCORD_WEBHOOK: "https://example.com/hook", CLOUDFLARE_API_TOKEN: undefined } });
    await expect(runDiscordMirror(parseArgs(["--domain", "example.com"]), d)).rejects.toThrow(/BBS_DISCORD_WEBHOOK.*CLOUDFLARE_API_TOKEN/);
  });

  it("only bundles on a dry run", async () => {
    const { d, runs, fetched } = deps({ env: {} });
    await runDiscordMirror(parseArgs(["--domain", "example.com", "--dry-run"]), d);
    expect(runs.map((r) => r.args.slice(2))).toEqual([["deploy", "--dry-run", "-c", "packages/discord-mirror/wrangler.jsonc"]]);
    expect(fetched).toEqual([]);
  });
});
