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
 * arguments.
 *
 * Every run replaces the receiver's and the board's handle lists with the
 * handles given, so name every cloud handle each time, not only a new one.
 *
 * A handle is the coordinator unless `--profile <handle>=<file>` gives it a
 * profile: a JSON file naming its system prompt and any further MCP servers
 * it may use, each with the environment variable that holds its bearer token:
 *
 *   { "system_prompt_file": "prompt.md",
 *     "mcp_servers": [{ "name": "app", "url": "https://app.example.com/mcp",
 *                       "token_env": "APP_AGENT_TOKEN" }] }
 *
 * The prompt path is relative to the profile file. Tokens never go in the file.
 * A profile may also set "model" and "budget_cents" for its handle (the
 * per-handle environment variables still win, and a profile's values win over
 * --model and --budget-cents). A handle other than coordinator with no --profile uses
 * packages/claude-receiver/profiles/<handle>.json when that file exists, so a
 * deploy launcher that passes only handles still gives each its own profile. A
 * worker handle (worker-<name>) with no file of its own uses
 * profiles/worker.json (issue #83). BBS_CLOUD_PROFILE_<HANDLE>, when set, names
 * the profile file in that folder instead (worker-gitlab for a topic whose
 * repositories are on GitLab); --profile still wins. A server's token is read from
 * <token_env>_<HANDLE> when that is set, else from <token_env>, so handles that
 * share a profile can each have their own token (a worker's GitHub token is
 * limited to its topic's repositories).
 * What stays for a human admin: `bbs admin cloud enable <handle>`
 * and registering the receiver (printed at the end).
 */

import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { domainError, handleError } from "../setup/config.ts";
import { checkExtraMcp, provision, type ExtraMcpServer, type ManagedAgentsApi, type Provisioned } from "./provision.ts";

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
  /** Handle to profile file path (see the header comment). */
  profiles: Record<string, string>;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Deps {
  env: Record<string, string | undefined>;
  run(cmd: string, args: readonly string[], stdin?: string): Promise<RunResult>;
  /** Relative paths are from the repository root; absolute ones are used as given. */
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
  const o: Options = { domain: "", handles: [], model: DEFAULT_MODEL, budgetCents: DEFAULT_BUDGET_CENTS, dryRun: false, profiles: {} };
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
    else if (a === "--profile") {
      const v = value();
      const eq = v.indexOf("=");
      if (eq < 1 || eq === v.length - 1) throw new StepError(EXIT.usage, "--profile takes <handle>=<file>");
      const handle = v.slice(0, eq);
      if (Object.hasOwn(o.profiles, handle)) throw new StepError(EXIT.usage, `two profiles for ${handle}`);
      o.profiles[handle] = v.slice(eq + 1);
    }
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
  for (const h of Object.keys(o.profiles)) {
    if (!o.handles.includes(h)) throw new StepError(EXIT.usage, `--profile for ${h}, which is not a --handle`);
  }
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

/** A handle's profile as read from its file, before tokens are filled in. */
export interface Profile {
  system: string;
  servers: { name: string; url: string; tokenEnv: string }[];
  model?: string;
  budgetCents?: number;
}

/** A worker pool handle, which uses PROFILE_DIR/worker.json when it has no file of its own. */
export const WORKER_HANDLE = /^worker-[a-z0-9][a-z0-9-]*$/;

/** A profile's name in PROFILE_DIR, as BBS_CLOUD_PROFILE_<HANDLE> may give it. */
const PROFILE_NAME = /^[a-z0-9][a-z0-9-]*$/;

/** Optional per-handle profile name: BBS_CLOUD_PROFILE_<HANDLE>, read from PROFILE_DIR. */
export function profileVar(handle: string): string {
  return handleVar("BBS_CLOUD_PROFILE", handle);
}

/** Where a handle's profile is found when no --profile names one. */
export const PROFILE_DIR = "packages/claude-receiver/profiles";

/**
 * The profile file for each handle: its --profile, else PROFILE_DIR/<handle>.json
 * when that file can be read. Handles are checked names, so the path stays in PROFILE_DIR.
 */
export function profilePaths(o: Options, readFile: Deps["readFile"], env: Deps["env"] = {}): Record<string, string> {
  const out: Record<string, string> = { ...o.profiles };
  for (const h of o.handles) {
    // The coordinator's prompt is its own file; a stray profile never replaces it unasked.
    if (Object.hasOwn(out, h) || h === "coordinator") continue;
    // BBS_CLOUD_PROFILE_<HANDLE> names a profile in PROFILE_DIR, so a launcher that
    // passes only handles can still pick one (a GitLab worker uses worker-gitlab).
    const named = env[profileVar(h)];
    if (named) {
      if (!PROFILE_NAME.test(named)) {
        throw new StepError(EXIT.usage, `${profileVar(h)} must be a profile name such as worker-gitlab`);
      }
      const path = `${PROFILE_DIR}/${named}.json`;
      try {
        readFile(path);
      } catch {
        throw new StepError(EXIT.usage, `${profileVar(h)}: no profile ${path}`);
      }
      out[h] = path;
      continue;
    }
    // The worker pool (worker-1, worker-2, ...) shares one profile (issue #83).
    const candidates = [`${PROFILE_DIR}/${h}.json`, ...(WORKER_HANDLE.test(h) ? [`${PROFILE_DIR}/worker.json`] : [])];
    for (const path of candidates) {
      try {
        readFile(path);
      } catch {
        continue;
      }
      out[h] = path;
      break;
    }
  }
  return out;
}

const COORDINATOR_PROMPT = "packages/claude-receiver/coordinator-system-prompt.md";
const stripLicense = (text: string) => text.replace(/^<!--[\s\S]*?-->\s*/, "");

/** Reads a profile file and its prompt. Throws StepError(usage) naming what is wrong. */
export function loadProfile(path: string, readFile: Deps["readFile"]): Profile {
  const bad = (why: string) => new StepError(EXIT.usage, `profile ${path}: ${why}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFile(path));
  } catch (err) {
    throw bad(err instanceof SyntaxError ? "not JSON" : "cannot read it");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw bad("must be a JSON object");
  const p = raw as Record<string, unknown>;
  for (const k of Object.keys(p)) {
    if (!["system_prompt_file", "mcp_servers", "model", "budget_cents"].includes(k)) throw bad(`unknown key "${k}"`);
  }
  if (typeof p.system_prompt_file !== "string" || p.system_prompt_file === "") throw bad("system_prompt_file is required");
  // Kept inside the profile's folder, so a profile cannot upload another file as a prompt.
  if (isAbsolute(p.system_prompt_file) || p.system_prompt_file.split(/[\\/]/).includes("..")) {
    throw bad("system_prompt_file must be a path inside the profile's folder");
  }
  let system: string;
  try {
    // Relative to the profile file, which readFile resolves like any path.
    const promptPath = join(dirname(path), p.system_prompt_file);
    system = stripLicense(readFile(promptPath));
  } catch {
    throw bad(`cannot read ${p.system_prompt_file}`);
  }
  if (system.trim() === "") throw bad("the system prompt is empty");
  const list = p.mcp_servers ?? [];
  if (!Array.isArray(list)) throw bad("mcp_servers must be a list");
  const servers = list.map((m: unknown) => {
    const e = (typeof m === "object" && m !== null ? m : {}) as Record<string, unknown>;
    if (typeof e.name !== "string" || typeof e.url !== "string" || typeof e.token_env !== "string") {
      throw bad("each MCP server needs name, url and token_env");
    }
    // Only a variable meant for this: never one of this script's own inputs,
    // whose values would then be sent to the profile's server.
    if (!/^[A-Z][A-Z0-9_]*_TOKEN$/.test(e.token_env) || /^(ANTHROPIC|CLOUDFLARE|BBS)_/.test(e.token_env)) {
      throw bad(`token_env "${e.token_env}" must be an upper-case name ending in _TOKEN, not starting with ANTHROPIC_, CLOUDFLARE_ or BBS_`);
    }
    return { name: e.name, url: e.url, tokenEnv: e.token_env };
  });
  try {
    checkExtraMcp("https://board.invalid", servers.map((m) => ({ ...m, token: "x" })));
  } catch (err) {
    throw bad((err as Error).message);
  }
  const out: Profile = { system, servers };
  if (p.model !== undefined) {
    if (typeof p.model !== "string" || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(p.model)) throw bad("model must be a model id such as claude-sonnet-5-5");
    out.model = p.model;
  }
  if (p.budget_cents !== undefined) {
    if (typeof p.budget_cents !== "number" || !Number.isInteger(p.budget_cents) || p.budget_cents < 1 || p.budget_cents > 1000) {
      throw bad("budget_cents must be a whole number from 1 to 1000");
    }
    out.budgetCents = p.budget_cents;
  }
  return out;
}

interface Inputs {
  apiKey: string;
  startSecret: string;
  statusSecret: string;
  tokens: Record<string, string>;
  /** Per handle, its profile's MCP servers with their tokens. */
  extraMcp: Record<string, ExtraMcpServer[]>;
  models: Record<string, string>;
  budgets: Record<string, number>;
}

export function readInputs(o: Options, env: Deps["env"], profiles: Record<string, Profile> = {}): Inputs {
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
    const profile = Object.hasOwn(profiles, h) ? profiles[h] : undefined;
    models[h] = env[modelVar(h)] || profile?.model || o.model;
    const b = env[budgetVar(h)];
    if (b === undefined || b === "") budgets[h] = profile?.budgetCents ?? o.budgetCents;
    else {
      const n = Number(b);
      if (!Number.isInteger(n) || n < 1 || n > 1000) throw new StepError(EXIT.usage, `${budgetVar(h)} must be a whole number from 1 to 1000`);
      budgets[h] = n;
    }
  }
  const extraMcp: Record<string, ExtraMcpServer[]> = {};
  for (const [h, profile] of Object.entries(profiles)) {
    extraMcp[h] = profile.servers.map((m) => {
      const own = handleVar(m.tokenEnv, h);
      const token = env[own] || env[m.tokenEnv] || "";
      if (!token) missing.push(`${own} (or ${m.tokenEnv})`);
      return { name: m.name, url: m.url, token };
    });
  }
  if (!o.dryRun) {
    if (!env["CLOUDFLARE_API_TOKEN"]) missing.push("CLOUDFLARE_API_TOKEN");
    if (!env["CLOUDFLARE_ACCOUNT_ID"]) missing.push("CLOUDFLARE_ACCOUNT_ID");
  }
  if (missing.length && !o.dryRun) {
    throw new StepError(EXIT.missing, `missing from the environment: ${missing.join(", ")}`);
  }
  return { apiKey, startSecret: startSecret ?? "", statusSecret: statusSecret ?? "", tokens, models, budgets, extraMcp };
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
  const profiles: Record<string, Profile> = {};
  const paths = profilePaths(o, deps.readFile, deps.env);
  for (const [handle, path] of Object.entries(paths)) profiles[handle] = loadProfile(path, deps.readFile);
  const input = readInputs(o, deps.env, profiles);
  const own = <T>(r: Record<string, T>, k: string): T | undefined => (Object.hasOwn(r, k) ? r[k] : undefined);
  // Every profile against the real board URL, before anything changes.
  for (const handle of o.handles) {
    try {
      checkExtraMcp(h.api, own(input.extraMcp, handle) ?? []);
    } catch (err) {
      throw new StepError(EXIT.usage, `${handle}: ${(err as Error).message}`);
    }
  }
  const coordinator = stripLicense(deps.readFile(COORDINATOR_PROMPT));
  const systemFor = (handle: string) => own(profiles, handle)?.system ?? coordinator;

  deps.log(`Board: ${h.api}. Receiver: ${h.startUrl}. Handles: ${o.handles.map((x) => `${x} (${input.models[x]}, ${input.budgets[x]}c)`).join(", ")}.`);
  for (const handle of o.handles) {
    const p = own(profiles, handle);
    deps.log(
      p === undefined
        ? `  ${handle}: coordinator prompt, board tools only`
        : `  ${handle}: profile ${paths[handle]}, board tools${p.servers.map((m) => ` + ${m.name} (${m.url})`).join("")}`,
    );
  }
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
  const handleConfig: Record<string, Omit<Provisioned, "created" | "updated" | "stale"> & { budget_cents: number }> = {};
  for (const handle of o.handles) {
    const p = await provision(api, {
      boardApi: h.api,
      handle,
      boardToken: input.tokens[handle] as string,
      model: input.models[handle] as string,
      system: systemFor(handle),
      extraMcp: own(input.extraMcp, handle) ?? [],
    });
    for (const c of p.created) deps.log(`${handle}: created ${c}`);
    for (const u of p.updated) deps.log(`${handle}: updated ${u}`);
    for (const x of p.stale) deps.log(`${handle}: left ${x}, which this handle no longer uses; delete it in the Console if its token should go`);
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
