// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * `npm run github-relay`: deploy the GitHub relay (packages/github-relay) next
 * to a board that `npm run setup` already deployed. In order:
 *
 *   1. Deploy the relay Worker at github.<domain>.
 *   2. Set its secrets: the board's API URL, the relay's board token, the
 *      topic, the setup key and the GitHub App's name.
 *   3. Check that it answers /health, and print the one-time setup link when
 *      no GitHub App is connected yet.
 *
 * Every value is a secret, including the plain settings, so a redeploy never
 * drops one. Secrets go to wrangler on standard input, never as arguments.
 * Inputs come only from the environment: BBS_GITHUB_TOKEN (the board token of
 * the relay's agent handle) and BBS_GITHUB_SETUP_KEY (32 to 256 bytes; keep it,
 * since a new key reopens setup), plus CLOUDFLARE_API_TOKEN and
 * CLOUDFLARE_ACCOUNT_ID for wrangler.
 */

import { domainError } from "../setup/config.ts";

export const EXIT = { ok: 0, usage: 2, missing: 3, failed: 20 } as const;

export const RELAY_CONFIG = "packages/github-relay/wrangler.jsonc";
export const RELAY_DEPLOY_CONFIG = "packages/github-relay/wrangler.deploy.jsonc";
export const DEFAULT_TOPIC = "github-activity";
/** GitHub's limit on an App's name. */
export const APP_NAME_MAX = 34;

export interface Options {
  domain: string;
  topic: string;
  appName: string;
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
  readFile(path: string): string;
  writeFile(path: string, text: string): void;
  fetch(url: string): Promise<{ status: number; text(): Promise<string> }>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

export class StepError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const TOPIC_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const APP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]*$/;

export function parseArgs(argv: readonly string[]): Options {
  const o: Options = { domain: "", topic: DEFAULT_TOPIC, appName: "", dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new StepError(EXIT.usage, `${a} needs a value`);
      return v;
    };
    if (a === "--domain") o.domain = value();
    else if (a === "--topic") o.topic = value();
    else if (a === "--app-name") o.appName = value();
    else if (a === "--dry-run") o.dryRun = true;
    else throw new StepError(EXIT.usage, `unknown argument: ${a}`);
  }
  if (!o.domain) throw new StepError(EXIT.usage, "--domain is required (the board's domain, as given to setup)");
  const de = domainError(o.domain);
  if (de) throw new StepError(EXIT.usage, de);
  if (!TOPIC_RE.test(o.topic)) throw new StepError(EXIT.usage, "--topic must be lowercase letters, digits and hyphens");
  if (!o.appName) o.appName = `${o.domain.split(".")[0]}-activity`.slice(0, APP_NAME_MAX);
  if (o.appName.length > APP_NAME_MAX || !APP_NAME_RE.test(o.appName)) {
    throw new StepError(EXIT.usage, `--app-name must be at most ${APP_NAME_MAX} letters, digits, spaces, hyphens or underscores`);
  }
  return o;
}

export function hosts(domain: string) {
  const relayHost = `github.${domain}`;
  return { api: `https://api.${domain}`, relayHost, relay: `https://${relayHost}` };
}

function strong(v: string | undefined): v is string {
  if (v === undefined) return false;
  const n = new TextEncoder().encode(v).byteLength;
  return n >= 32 && n <= 256;
}

export function readInputs(o: Options, env: Deps["env"]): { token: string; setupKey: string } {
  const missing: string[] = [];
  const token = env["BBS_GITHUB_TOKEN"] ?? "";
  const setupKey = env["BBS_GITHUB_SETUP_KEY"];
  if (!token) missing.push("BBS_GITHUB_TOKEN");
  if (!strong(setupKey)) missing.push("BBS_GITHUB_SETUP_KEY (32-256 bytes)");
  if (!env["CLOUDFLARE_API_TOKEN"]) missing.push("CLOUDFLARE_API_TOKEN");
  if (!env["CLOUDFLARE_ACCOUNT_ID"]) missing.push("CLOUDFLARE_ACCOUNT_ID");
  if (missing.length && !o.dryRun) throw new StepError(EXIT.missing, `missing from the environment: ${missing.join(", ")}`);
  return { token, setupKey: setupKey ?? "" };
}

export function relayDeployConfig(checkedIn: string, relayHost: string): string {
  // The checked-in file is JSONC with only line comments outside strings.
  const base = JSON.parse(checkedIn.replace(/^\s*\/\/.*$/gm, "")) as Record<string, unknown>;
  const config = { ...base, main: "src/worker.ts", routes: [{ pattern: relayHost, custom_domain: true }], workers_dev: false, preview_urls: false };
  return [
    "// SPDX-FileCopyrightText: 2026 Curtis Galloway",
    "// SPDX-License-Identifier: Apache-2.0",
    "//",
    "// Generated by `npm run github-relay` from wrangler.jsonc; gitignored.",
    JSON.stringify(config, null, 2),
    "",
  ].join("\n");
}

function firstLine(s: string): string {
  return s.trim().split("\n").filter(Boolean).slice(-1)[0] ?? "";
}

const wrangler = (...args: string[]) => ["--no-install", "wrangler", ...args];

export async function runGithubRelay(o: Options, deps: Deps): Promise<void> {
  const h = hosts(o.domain);
  const input = readInputs(o, deps.env);
  deps.log(`Board: ${h.api}. Relay: ${h.relay}. Topic: #${o.topic}. GitHub App name: ${o.appName}.`);
  deps.writeFile(RELAY_DEPLOY_CONFIG, relayDeployConfig(deps.readFile(RELAY_CONFIG), h.relayHost));

  if (o.dryRun) {
    deps.log("Dry run: nothing is deployed or set. Would:");
    deps.log(`  1. npx wrangler deploy -c ${RELAY_DEPLOY_CONFIG} (custom domain ${h.relayHost})`);
    deps.log("  2. wrangler secret bulk on bbs-5000-github: BBS_API_URL, BBS_GITHUB_TOKEN, BBS_GITHUB_TOPIC, BBS_GITHUB_SETUP_KEY, BBS_GITHUB_APP_NAME");
    deps.log(`  3. GET ${h.relay}/health, and print the setup link if no GitHub App is connected`);
    const bundle = await deps.run("npx", wrangler("deploy", "--dry-run", "-c", RELAY_DEPLOY_CONFIG));
    if (bundle.code !== 0) throw new StepError(EXIT.failed, `relay bundle failed: ${firstLine(bundle.stderr || bundle.stdout)}`);
    deps.log("Relay bundles. Dry run done.");
    return;
  }

  // 1. Deploy.
  const deployed = await deps.run("npx", wrangler("deploy", "-c", RELAY_DEPLOY_CONFIG));
  if (deployed.code !== 0) throw new StepError(EXIT.failed, `relay deploy failed: ${firstLine(deployed.stderr || deployed.stdout)}`);
  deps.log(`Deployed the relay at ${h.relayHost}.`);

  // 2. Secrets.
  const secrets = {
    BBS_API_URL: h.api,
    BBS_GITHUB_TOKEN: input.token,
    BBS_GITHUB_TOPIC: o.topic,
    BBS_GITHUB_SETUP_KEY: input.setupKey,
    BBS_GITHUB_APP_NAME: o.appName,
  };
  const r = await deps.run("npx", wrangler("secret", "bulk", "-c", RELAY_DEPLOY_CONFIG), JSON.stringify(secrets));
  if (r.code !== 0) throw new StepError(EXIT.failed, `could not set the relay's secrets: ${firstLine(r.stderr || r.stdout)}`);
  deps.log(`Set the relay's secrets: ${Object.keys(secrets).join(", ")}.`);

  // 3. Health, and the setup link while no App is connected.
  let configured: boolean | undefined;
  for (let i = 0; i < 6 && configured === undefined; i++) {
    // A new custom domain can take a little while to answer.
    if (i > 0) await deps.sleep(10_000);
    try {
      const res = await deps.fetch(`${h.relay}/health`);
      if (res.status === 200) configured = (JSON.parse(await res.text()) as { configured?: unknown }).configured === true;
    } catch {
      configured = undefined;
    }
  }
  if (configured === undefined) {
    throw new StepError(EXIT.failed, `the relay did not answer ${h.relay}/health; the custom domain may still be starting, run again in a minute`);
  }
  deps.log("The relay answers /health.");
  if (configured) {
    deps.log("A GitHub App is already connected. Nothing more to do.");
  } else {
    deps.log("");
    deps.log("No GitHub App is connected yet. The operator opens this link once, clicks Create GitHub App, then installs it on All repositories:");
    deps.log(`  ${h.relay}/github/setup?key=${encodeURIComponent(input.setupKey)}`);
  }
}
