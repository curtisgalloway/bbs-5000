// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * `npm run discord-mirror`: deploy the Discord mirror (packages/discord-mirror)
 * next to a board that `npm run setup` already deployed. In order:
 *
 *   1. Check the inputs: the mirror's board token works (`/api/bbs_whoami`),
 *      and the Discord webhook exists (Discord answers a GET on it).
 *   2. Deploy the mirror Worker. It has no hostname; a cron trigger runs it
 *      once a minute.
 *   3. Set its secrets: the board's API URL, the mirror's board token, the
 *      webhook URL, the mode, the topics to skip and the system-message switch.
 *
 * Every value is a secret, including the plain settings, so a redeploy never
 * drops one. Secrets go to wrangler on standard input, never as arguments.
 * Inputs come only from the environment: BBS_DISCORD_TOKEN (the board token
 * of the mirror's agent handle) and BBS_DISCORD_WEBHOOK (the Discord webhook
 * URL), plus CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID for wrangler.
 */

import { isWebhookUrl } from "../../packages/discord-mirror/src/format.ts";
import { domainError } from "../setup/config.ts";

export const EXIT = { ok: 0, usage: 2, missing: 3, failed: 20 } as const;

export const MIRROR_CONFIG = "packages/discord-mirror/wrangler.jsonc";
export const WORKER_NAME = "bbs-5000-discord";

export interface Options {
  domain: string;
  mode: "forum" | "channel";
  skip: string[];
  system: boolean;
  dryRun: boolean;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Deps {
  env: Record<string, string | undefined>;
  run(cmd: string, args: readonly string[], stdin?: string): Promise<RunResult>;
  fetch(url: string, init?: { method: string; headers: Record<string, string>; body?: string }): Promise<{ status: number; text(): Promise<string> }>;
  log(line: string): void;
}

export class StepError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const TOPIC_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

export function parseArgs(argv: readonly string[]): Options {
  const o: Options = { domain: "", mode: "forum", skip: [], system: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new StepError(EXIT.usage, `${a} needs a value`);
      return v;
    };
    if (a === "--domain") o.domain = value();
    else if (a === "--mode") {
      const m = value();
      if (m !== "forum" && m !== "channel") throw new StepError(EXIT.usage, "--mode must be forum or channel");
      o.mode = m;
    } else if (a === "--skip") o.skip = value().split(",").map((s) => s.trim().replace(/^#/, "")).filter(Boolean);
    else if (a === "--system") o.system = true;
    else if (a === "--dry-run") o.dryRun = true;
    else throw new StepError(EXIT.usage, `unknown argument: ${a}`);
  }
  if (!o.domain) throw new StepError(EXIT.usage, "--domain is required (the board's domain, as given to setup)");
  const de = domainError(o.domain);
  if (de) throw new StepError(EXIT.usage, de);
  for (const t of o.skip) if (!TOPIC_RE.test(t)) throw new StepError(EXIT.usage, `--skip: not a topic name: ${t}`);
  return o;
}

export function readInputs(o: Options, env: Deps["env"]): { token: string; webhook: string } {
  const missing: string[] = [];
  const token = env["BBS_DISCORD_TOKEN"] ?? "";
  const webhook = (env["BBS_DISCORD_WEBHOOK"] ?? "").trim();
  if (!token) missing.push("BBS_DISCORD_TOKEN");
  if (!isWebhookUrl(webhook)) missing.push("BBS_DISCORD_WEBHOOK (a https://discord.com/api/webhooks/... URL)");
  if (!env["CLOUDFLARE_API_TOKEN"]) missing.push("CLOUDFLARE_API_TOKEN");
  if (!env["CLOUDFLARE_ACCOUNT_ID"]) missing.push("CLOUDFLARE_ACCOUNT_ID");
  if (missing.length && !o.dryRun) throw new StepError(EXIT.missing, `missing from the environment: ${missing.join(", ")}`);
  return { token, webhook };
}

function firstLine(s: string): string {
  return s.trim().split("\n").filter(Boolean).slice(-1)[0] ?? "";
}

const wrangler = (...args: string[]) => ["--no-install", "wrangler", ...args];

/** Check the board token and the webhook before deploying anything. */
async function checkInputs(api: string, input: { token: string; webhook: string }, deps: Deps): Promise<string> {
  let handle = "";
  try {
    const res = await deps.fetch(`${api}/api/bbs_whoami`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${input.token}` },
      body: "{}",
    });
    const body = JSON.parse(await res.text()) as { ok?: boolean; value?: { handle?: unknown } };
    if (res.status === 200 && body.ok === true && typeof body.value?.handle === "string") handle = body.value.handle;
  } catch {
    handle = "";
  }
  if (!handle) throw new StepError(EXIT.failed, `the board at ${api} did not accept BBS_DISCORD_TOKEN (bbs_whoami failed)`);
  let hook: number;
  try {
    hook = (await deps.fetch(input.webhook)).status;
  } catch {
    hook = 0;
  }
  if (hook !== 200) throw new StepError(EXIT.failed, `Discord did not find BBS_DISCORD_WEBHOOK (status ${hook}); copy the webhook URL again`);
  return handle;
}

export async function runDiscordMirror(o: Options, deps: Deps): Promise<void> {
  const api = `https://api.${o.domain}`;
  const input = readInputs(o, deps.env);
  deps.log(`Board: ${api}. Mode: ${o.mode}. Skipping: ${o.skip.length ? o.skip.map((t) => `#${t}`).join(", ") : "nothing"}. System messages: ${o.system ? "yes" : "no"}.`);

  if (o.dryRun) {
    deps.log("Dry run: nothing is deployed or set. Would:");
    deps.log("  1. check BBS_DISCORD_TOKEN with bbs_whoami and BBS_DISCORD_WEBHOOK with a GET");
    deps.log(`  2. npx wrangler deploy -c ${MIRROR_CONFIG} (no hostname; cron every minute)`);
    deps.log(`  3. wrangler secret bulk on ${WORKER_NAME}: BBS_API_URL, BBS_DISCORD_TOKEN, BBS_DISCORD_WEBHOOK, BBS_DISCORD_MODE, BBS_DISCORD_SKIP, BBS_DISCORD_SYSTEM`);
    const bundle = await deps.run("npx", wrangler("deploy", "--dry-run", "-c", MIRROR_CONFIG));
    if (bundle.code !== 0) throw new StepError(EXIT.failed, `mirror bundle failed: ${firstLine(bundle.stderr || bundle.stdout)}`);
    deps.log("Mirror bundles. Dry run done.");
    return;
  }

  // 1. Inputs.
  const handle = await checkInputs(api, input, deps);
  deps.log(`The board knows the token as @${handle}, and Discord knows the webhook.`);

  // 2. Deploy.
  const deployed = await deps.run("npx", wrangler("deploy", "-c", MIRROR_CONFIG));
  if (deployed.code !== 0) throw new StepError(EXIT.failed, `mirror deploy failed: ${firstLine(deployed.stderr || deployed.stdout)}`);
  deps.log(`Deployed ${WORKER_NAME}.`);

  // 3. Secrets.
  const secrets = {
    BBS_API_URL: api,
    BBS_DISCORD_TOKEN: input.token,
    BBS_DISCORD_WEBHOOK: input.webhook,
    BBS_DISCORD_MODE: o.mode,
    BBS_DISCORD_SKIP: o.skip.join(","),
    BBS_DISCORD_SYSTEM: o.system ? "1" : "0",
  };
  const r = await deps.run("npx", wrangler("secret", "bulk", "-c", MIRROR_CONFIG), JSON.stringify(secrets));
  if (r.code !== 0) throw new StepError(EXIT.failed, `could not set the mirror's secrets: ${firstLine(r.stderr || r.stdout)}`);
  deps.log(`Set the mirror's secrets: ${Object.keys(secrets).join(", ")}.`);
  deps.log("Its first run (within a minute) records where each topic ends; new messages appear in Discord from the run after.");
  deps.log(`Watch it with: npx wrangler tail ${WORKER_NAME}`);
}
