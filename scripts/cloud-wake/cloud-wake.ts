// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * `npm run cloud-wake`: switch on the Claude receiver for cloud wake (issue
 * #20) on a board that `npm run setup` already deployed. In order:
 *
 *   1. Provision the Managed Agents environment, vault and agent per handle.
 *   2. Deploy the receiver Worker at wake.<domain>.
 *   3. Set the receiver's secrets (API key, both signing secrets, handle config).
 *   4. Set the board's receiver secrets (enabled, URL, handles, both signing
 *      secrets, and BBS_MCP_EVENTS_KEY when the board has none).
 *   5. Check that the receiver answers an unsigned start with 401.
 *
 * Every value is a secret, including the plain settings, because the board's
 * deploy (`npm run setup`) replaces the Worker's plain vars on each run while
 * secrets persist. Secrets go to wrangler on standard input, never as
 * arguments. What stays for a human admin: `bbs admin cloud enable <handle>`
 * and registering the receiver (printed at the end).
 */

import { randomBytes } from "node:crypto";
import { domainError, handleError } from "../setup/config.ts";
import { provision, type ManagedAgentsApi, type Provisioned } from "./provision.ts";

export const EXIT = { ok: 0, usage: 2, missing: 3, failed: 20 } as const;

export const BOARD_WORKER = "bbs-5000";
export const RECEIVER_CONFIG = "packages/claude-receiver/wrangler.jsonc";
export const RECEIVER_DEPLOY_CONFIG = "packages/claude-receiver/wrangler.deploy.jsonc";
export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const DEFAULT_BUDGET_CENTS = 50;

export interface Options {
  domain: string;
  handles: string[];
  model: string;
  budgetCents: number;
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
  managedAgents(apiKey: string): ManagedAgentsApi;
  fetch(url: string, init: RequestInit): Promise<{ status: number }>;
  log(line: string): void;
}

export class StepError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export function parseArgs(argv: readonly string[]): Options {
  const o: Options = { domain: "", handles: [], model: DEFAULT_MODEL, budgetCents: DEFAULT_BUDGET_CENTS, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new StepError(EXIT.usage, `${a} needs a value`);
      return v;
    };
    if (a === "--domain") o.domain = value();
    else if (a === "--handle") o.handles.push(value());
    else if (a === "--model") o.model = value();
    else if (a === "--budget-cents") o.budgetCents = Number(value());
    else if (a === "--dry-run") o.dryRun = true;
    else throw new StepError(EXIT.usage, `unknown argument: ${a}`);
  }
  if (!o.domain) throw new StepError(EXIT.usage, "--domain is required (the board's domain, as given to setup)");
  const de = domainError(o.domain);
  if (de) throw new StepError(EXIT.usage, de);
  if (o.handles.length === 0) throw new StepError(EXIT.usage, "--handle is required (repeat it for more than one)");
  for (const h of o.handles) {
    const he = handleError(h);
    if (he) throw new StepError(EXIT.usage, `${h}: ${he}`);
  }
  if (new Set(o.handles).size !== o.handles.length) throw new StepError(EXIT.usage, "a --handle is repeated");
  if (!Number.isInteger(o.budgetCents) || o.budgetCents < 1 || o.budgetCents > 1000) {
    throw new StepError(EXIT.usage, "--budget-cents must be a whole number from 1 to 1000");
  }
  return o;
}

export function hosts(domain: string) {
  const api = `https://api.${domain}`;
  const wake = `wake.${domain}`;
  return {
    api,
    wakeHost: wake,
    startUrl: `https://${wake}/v1/start`,
    statusUrl: `${api}/api/cloud/receiver/status`,
  };
}

/** Env var holding each handle's board token: BBS_CLOUD_TOKEN_<HANDLE>, upper-cased, '-' as '_'. */
export function tokenVar(handle: string): string {
  return handleVar("BBS_CLOUD_TOKEN", handle);
}

function handleVar(prefix: string, handle: string): string {
  return `${prefix}_${handle.toUpperCase().replace(/-/g, "_")}`;
}

/** Optional per-handle model: BBS_CLOUD_MODEL_<HANDLE>, else --model. */
export function modelVar(handle: string): string {
  return handleVar("BBS_CLOUD_MODEL", handle);
}

/** Optional per-handle budget in cents: BBS_CLOUD_BUDGET_CENTS_<HANDLE>, else --budget-cents. */
export function budgetVar(handle: string): string {
  return handleVar("BBS_CLOUD_BUDGET_CENTS", handle);
}

const SECRET_MIN = 32;
const SECRET_MAX = 256;

function strong(v: string | undefined): v is string {
  if (v === undefined) return false;
  const n = new TextEncoder().encode(v).byteLength;
  return n >= SECRET_MIN && n <= SECRET_MAX;
}

interface Inputs {
  apiKey: string;
  startSecret: string;
  statusSecret: string;
  tokens: Record<string, string>;
  models: Record<string, string>;
  budgets: Record<string, number>;
}

export function readInputs(o: Options, env: Deps["env"]): Inputs {
  const missing: string[] = [];
  const apiKey = env["ANTHROPIC_API_KEY"] ?? "";
  if (!apiKey) missing.push("ANTHROPIC_API_KEY");
  const startSecret = env["BBS_CLOUD_RECEIVER_START_SECRET"];
  const statusSecret = env["BBS_CLOUD_RECEIVER_STATUS_SECRET"];
  if (!strong(startSecret)) missing.push(`BBS_CLOUD_RECEIVER_START_SECRET (${SECRET_MIN}-${SECRET_MAX} bytes)`);
  if (!strong(statusSecret)) missing.push(`BBS_CLOUD_RECEIVER_STATUS_SECRET (${SECRET_MIN}-${SECRET_MAX} bytes)`);
  if (strong(startSecret) && startSecret === statusSecret) missing.push("distinct start and status secrets");
  const tokens: Record<string, string> = {};
  const models: Record<string, string> = {};
  const budgets: Record<string, number> = {};
  for (const h of o.handles) {
    const t = env[tokenVar(h)];
    if (!t) missing.push(tokenVar(h));
    else tokens[h] = t;
    models[h] = env[modelVar(h)] || o.model;
    const b = env[budgetVar(h)];
    if (b === undefined || b === "") budgets[h] = o.budgetCents;
    else {
      const n = Number(b);
      if (!Number.isInteger(n) || n < 1 || n > 1000) throw new StepError(EXIT.usage, `${budgetVar(h)} must be a whole number from 1 to 1000`);
      budgets[h] = n;
    }
  }
  if (!o.dryRun) {
    if (!env["CLOUDFLARE_API_TOKEN"]) missing.push("CLOUDFLARE_API_TOKEN");
    if (!env["CLOUDFLARE_ACCOUNT_ID"]) missing.push("CLOUDFLARE_ACCOUNT_ID");
  }
  if (missing.length && !o.dryRun) {
    throw new StepError(EXIT.missing, `missing from the environment: ${missing.join(", ")}`);
  }
  return { apiKey, startSecret: startSecret ?? "", statusSecret: statusSecret ?? "", tokens, models, budgets };
}

export function receiverDeployConfig(checkedIn: string, wakeHost: string): string {
  // The checked-in file is JSONC with only line comments outside strings.
  const base = JSON.parse(checkedIn.replace(/^\s*\/\/.*$/gm, "")) as Record<string, unknown>;
  const config = { ...base, main: "src/worker.ts", routes: [{ pattern: wakeHost, custom_domain: true }], workers_dev: false, preview_urls: false };
  return [
    "// SPDX-FileCopyrightText: 2026 Curtis Galloway",
    "// SPDX-License-Identifier: Apache-2.0",
    "//",
    "// Generated by `npm run cloud-wake` from wrangler.jsonc; gitignored.",
    JSON.stringify(config, null, 2),
    "",
  ].join("\n");
}

function names(stdout: string): Set<string> {
  try {
    const v = JSON.parse(stdout) as { name?: unknown }[];
    return new Set(v.map((s) => String(s.name)));
  } catch {
    throw new StepError(EXIT.failed, "could not read `wrangler secret list` output");
  }
}

function firstLine(s: string): string {
  return s.trim().split("\n").filter(Boolean).slice(-1)[0] ?? "";
}

const wrangler = (...args: string[]) => ["--no-install", "wrangler", ...args];

export async function runCloudWake(o: Options, deps: Deps): Promise<void> {
  const h = hosts(o.domain);
  const input = readInputs(o, deps.env);
  const system = deps.readFile("packages/claude-receiver/coordinator-system-prompt.md").replace(/^<!--[\s\S]*?-->\s*/, "");

  deps.log(`Board: ${h.api}. Receiver: ${h.startUrl}. Handles: ${o.handles.map((x) => `${x} (${input.models[x]}, ${input.budgets[x]}c)`).join(", ")}.`);
  if (o.dryRun) {
    deps.log("Dry run: nothing is created, deployed or set. Would:");
    deps.log(`  1. provision Managed Agents environment, vault (token for ${h.api}/mcp) and agent per handle`);
    deps.log(`  2. npx wrangler deploy -c ${RECEIVER_DEPLOY_CONFIG} (custom domain ${h.wakeHost})`);
    deps.log("  3. wrangler secret bulk on bbs-5000-receiver: ANTHROPIC_API_KEY, BBS_RECEIVER_START_SECRET, BBS_RECEIVER_STATUS_SECRET, BBS_RECEIVER_STATUS_URL, BBS_RECEIVER_HANDLES");
    deps.log(`  4. wrangler secret bulk on ${BOARD_WORKER}: BBS_CLOUD_RECEIVER_ENABLED, _URL, _HANDLES, _START_SECRET, _STATUS_SECRET (+ BBS_MCP_EVENTS_KEY if absent)`);
    deps.log(`  5. POST ${h.startUrl} unsigned, expect 401`);
    deps.writeFile(RECEIVER_DEPLOY_CONFIG, receiverDeployConfig(deps.readFile(RECEIVER_CONFIG), h.wakeHost));
    const bundle = await deps.run("npx", wrangler("deploy", "--dry-run", "-c", RECEIVER_DEPLOY_CONFIG));
    if (bundle.code !== 0) throw new StepError(EXIT.failed, `receiver bundle failed: ${firstLine(bundle.stderr || bundle.stdout)}`);
    deps.log("Receiver bundles. Dry run done.");
    return;
  }

  // 1. Managed Agents.
  const api = deps.managedAgents(input.apiKey);
  const handleConfig: Record<string, Omit<Provisioned, "created" | "updated"> & { budget_cents: number }> = {};
  for (const handle of o.handles) {
    const p = await provision(api, { boardApi: h.api, handle, boardToken: input.tokens[handle] as string, model: input.models[handle] as string, system });
    for (const c of p.created) deps.log(`${handle}: created ${c}`);
    for (const u of p.updated) deps.log(`${handle}: updated ${u}`);
    handleConfig[handle] = { agent: p.agent, environment_id: p.environment_id, vault_ids: p.vault_ids, budget_cents: input.budgets[handle] as number };
  }

  // 2. Receiver Worker.
  deps.writeFile(RECEIVER_DEPLOY_CONFIG, receiverDeployConfig(deps.readFile(RECEIVER_CONFIG), h.wakeHost));
  const deployed = await deps.run("npx", wrangler("deploy", "-c", RECEIVER_DEPLOY_CONFIG));
  if (deployed.code !== 0) throw new StepError(EXIT.failed, `receiver deploy failed: ${firstLine(deployed.stderr || deployed.stdout)}`);
  deps.log(`Deployed the receiver at ${h.wakeHost}.`);

  // 3. Receiver secrets.
  const receiverSecrets = {
    ANTHROPIC_API_KEY: input.apiKey,
    BBS_RECEIVER_START_SECRET: input.startSecret,
    BBS_RECEIVER_STATUS_SECRET: input.statusSecret,
    BBS_RECEIVER_STATUS_URL: h.statusUrl,
    BBS_RECEIVER_HANDLES: JSON.stringify(handleConfig),
  };
  const r = await deps.run("npx", wrangler("secret", "bulk", "-c", RECEIVER_DEPLOY_CONFIG), JSON.stringify(receiverSecrets));
  if (r.code !== 0) throw new StepError(EXIT.failed, `could not set the receiver's secrets: ${firstLine(r.stderr || r.stdout)}`);
  deps.log(`Set the receiver's secrets: ${Object.keys(receiverSecrets).join(", ")}.`);

  // 4. Board secrets.
  const listed = await deps.run("npx", wrangler("secret", "list", "--name", BOARD_WORKER, "--format", "json"));
  if (listed.code !== 0) throw new StepError(EXIT.failed, `could not list the board's secrets: ${firstLine(listed.stderr || listed.stdout)}`);
  const boardSecrets: Record<string, string> = {
    BBS_CLOUD_RECEIVER_ENABLED: "1",
    BBS_CLOUD_RECEIVER_URL: h.startUrl,
    BBS_CLOUD_RECEIVER_HANDLES: o.handles.join(","),
    BBS_CLOUD_RECEIVER_START_SECRET: input.startSecret,
    BBS_CLOUD_RECEIVER_STATUS_SECRET: input.statusSecret,
  };
  // The key encrypts stored delivery settings; replacing one already set would
  // make those unreadable, so only a board without it gets a new one.
  if (!names(listed.stdout).has("BBS_MCP_EVENTS_KEY")) boardSecrets["BBS_MCP_EVENTS_KEY"] = randomBytes(32).toString("base64");
  const b = await deps.run("npx", wrangler("secret", "bulk", "--name", BOARD_WORKER), JSON.stringify(boardSecrets));
  if (b.code !== 0) throw new StepError(EXIT.failed, `could not set the board's secrets: ${firstLine(b.stderr || b.stdout)}`);
  deps.log(`Set the board's secrets: ${Object.keys(boardSecrets).join(", ")}.`);

  // 5. The receiver answers (a configured handle, no signature: 401).
  let status = 0;
  for (let i = 0; i < 6 && status !== 401; i++) {
    try {
      status = (await deps.fetch(h.startUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "bbs-handle": o.handles[0] as string },
        body: "{}",
      })).status;
    } catch {
      status = 0;
    }
  }
  if (status !== 401) throw new StepError(EXIT.failed, `the receiver did not answer an unsigned start with 401 (got ${status || "no answer"}); the custom domain may still be starting, run again in a minute`);
  deps.log("The receiver answers and refuses an unsigned start (401).");

  deps.log("");
  deps.log("Left for the human admin, once per handle (switches it to explicit acknowledgment; there is no switch back):");
  for (const handle of o.handles) {
    deps.log(`  bbs admin cloud enable ${handle}`);
    deps.log(`  curl -fsS -X POST ${h.api}/api/cloud/receiver/register -H "authorization: Bearer $BBS_TOKEN" -H "x-bbs-client: cli" -H "content-type: application/json" -d '{"handle":"${handle}"}'`);
  }
}
