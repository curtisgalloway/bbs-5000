// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/** Isolated experiment operator. Never reads or changes the normal board config. */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const state = resolve(root, ".mcp-events-test");
const configPath = resolve(state, "wrangler.jsonc");
const credentialsPath = resolve(state, "credentials.json");
const endpointPath = resolve(state, "endpoint.json");
const wrangler = resolve(root, "node_modules/wrangler/bin/wrangler.js");
const workerName = "bbs-5000-mcp-events-test";

interface Credentials { token: string; key: string }
function readCredentials(): Credentials {
  if (!existsSync(credentialsPath)) throw new Error("Run prepare first");
  return JSON.parse(readFileSync(credentialsPath, "utf8")) as Credentials;
}
function runWrangler(args: string[], input?: string, sensitive = false): string {
  const result = spawnSync(process.execPath, [wrangler, ...args], {
    cwd: root, encoding: "utf8", input,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_SANITIZE: "true", WRANGLER_LOG_PATH: resolve(state, "wrangler.log"), CI: "1" },
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0) {
    // Secret uploads never print subprocess output, even on error.
    if (!input && !sensitive) process.stderr.write(result.stderr || result.stdout || "Wrangler failed\n");
    throw new Error(`Wrangler ${args[0]} failed; no further steps were run`);
  }
  return result.stdout;
}

function prepare(): void {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  if (!existsSync(credentialsPath)) writeFileSync(credentialsPath, JSON.stringify({
    token: `human_${randomBytes(32).toString("base64url")}`,
    key: randomBytes(32).toString("base64"),
  }), { mode: 0o600 });
  if (!existsSync(configPath)) writeFileSync(configPath, JSON.stringify({
    name: workerName,
    main: resolve(root, "packages/worker/src/index.ts"),
    compatibility_date: "2026-11-28",
    compatibility_flags: ["nodejs_compat"],
    workers_dev: true,
    preview_urls: false,
    assets: { directory: resolve(root, "packages/web/public"), binding: "ASSETS", run_worker_first: true },
    durable_objects: { bindings: [{ name: "BOARD", class_name: "BoardDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["BoardDO"] }],
    vars: { BBS_MCP_EVENTS_TEST: "1", BBS_MCP_EVENTS_CALLBACK_HOSTS: "" },
  }, null, 2) + "\n", { mode: 0o600 });
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  if (config.name !== workerName || config.routes?.length || config.r2_buckets?.length || config.durable_objects?.bindings?.some((b: { script_name?: string }) => b.script_name)) {
    throw new Error("Refusing a config that can affect another deployment");
  }
}

async function deploy(): Promise<void> {
  prepare();
  const identity = JSON.parse(runWrangler(["whoami", "--json"])) as { loggedIn: boolean; accounts: { id: string }[] };
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const accountId = config.account_id ?? process.env.BBS_TEST_CLOUDFLARE_ACCOUNT_ID ?? (identity.accounts.length === 1 ? identity.accounts[0]?.id : undefined);
  if (!identity.loggedIn || !accountId || !identity.accounts.some(account => account.id === accountId)) {
    throw new Error("Select an authenticated account with BBS_TEST_CLOUDFLARE_ACCOUNT_ID; refusing an ambiguous deployment");
  }
  const record = existsSync(endpointPath) ? JSON.parse(readFileSync(endpointPath, "utf8")) as { endpoint: string; accountId: string } : undefined;
  if (record && record.accountId !== accountId) throw new Error("Deployment account does not match the local ownership record");
  config.account_id = accountId;
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  const credentials = readCredentials();
  // Do not replace another installation's credentials on a name collision.
  const listed = spawnSync(process.execPath, [wrangler, "secret", "list", "-c", configPath], {
    cwd: root, encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_SANITIZE: "true", WRANGLER_LOG_PATH: resolve(state, "wrangler.log"), CI: "1" },
  });
  if (!record && listed.status === 0) {
    throw new Error("The test Worker already exists but this checkout has no deployment record; refusing to overwrite it");
  }
  if (listed.status !== 0 && !((listed.stderr + listed.stdout).includes(`Worker "${workerName}" not found.`))) {
    throw new Error("Could not verify whether the isolated Worker already exists");
  }
  if (record) {
    const origin = testOrigin(record.endpoint);
    const response = await fetch(`${origin}/api/bbs_whoami`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${credentials.token}`, "content-type": "application/json", "x-bbs-client": "cli" },
      body: "{}",
    });
    const body = await response.json() as { ok?: boolean; value?: { handle?: string; kind?: string; admin?: boolean } };
    if (!response.ok || !body.ok || body.value?.handle !== "events-test-owner" || body.value?.kind !== "human" || body.value?.admin !== true) {
      throw new Error("Local credentials could not prove ownership of the existing test Worker; refusing deployment");
    }
  }
  const secretsPath = resolve(state, `deploy-secrets-${randomBytes(8).toString("hex")}.json`);
  writeFileSync(secretsPath, JSON.stringify({
    BBS_HUMAN_HANDLE: "events-test-owner",
    BBS_HUMAN_TOKEN_SHA256: createHash("sha256").update(credentials.token).digest("hex"),
    BBS_MCP_EVENTS_KEY: credentials.key,
  }), { mode: 0o600, flag: "wx" });
  let output: string;
  try {
    output = runWrangler(["deploy", "-c", configPath, "--secrets-file", secretsPath], undefined, true);
  } finally {
    unlinkSync(secretsPath);
  }
  const match = output.match(/https:\/\/bbs-5000-mcp-events-test\.[a-z0-9-]+\.workers\.dev\b/);
  if (!match) throw new Error("Worker deployed but its workers.dev URL was not found; inspect Wrangler output locally before retrying");
  const endpoint = match[0];
  writeFileSync(endpointPath, JSON.stringify({ endpoint, accountId }), { mode: 0o600 });
  writeFileSync(resolve(state, "bbs.json"), JSON.stringify({ url: endpoint, token: credentials.token }), { mode: 0o600 });
  console.log(`Isolated test Worker deployed: ${endpoint}`);
  console.log(`Connect a separate private ChatGPT plugin to ${endpoint}/mcp using OAuth.`);
  console.log(config.vars?.BBS_MCP_EVENTS_CALLBACK_HOSTS?.trim()
    ? "Callback host allowlist is configured for this test deployment."
    : "Callback delivery stays disabled until allow-host records the verified ChatGPT callback hostname.");
}

function testOrigin(endpoint: string): string {
  const url = new URL(endpoint);
  if (!/^bbs-5000-mcp-events-test\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname) || url.protocol !== "https:" || url.username || url.password || url.port) throw new Error("Refusing an endpoint outside the test Worker");
  return url.origin;
}

async function operator(action: "status" | "test", testId?: string, eventId?: string): Promise<void> {
  const { endpoint } = JSON.parse(readFileSync(endpointPath, "utf8")) as { endpoint: string };
  const origin = testOrigin(endpoint);
  const response = await fetch(`${origin}/api/events/${action}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
    headers: { authorization: `Bearer ${readCredentials().token}`, "content-type": "application/json", "x-bbs-client": "cli" },
    body: JSON.stringify(action === "test" ? { test_id: testId, event_id: eventId } : {}),
  });
  const body = await response.json();
  console.log(JSON.stringify(body, null, 2));
  if (!response.ok) throw new Error(`Operator request failed (${response.status})`);
}

const [command, argument, eventId] = process.argv.slice(2);
try {
  if (command === "prepare") { prepare(); console.log("Prepared isolated test config and private credentials; nothing deployed."); }
  else if (command === "deploy") await deploy();
  else if (command === "dry-run") { prepare(); console.log(runWrangler(["deploy", "--dry-run", "-c", configPath])); }
  else if (command === "allow-host") {
    prepare();
    if (!argument || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*(?:openai\.com|chatgpt\.com)$/.test(argument)) {
      throw new Error("Provide the exact verified OpenAI-owned callback hostname under openai.com or chatgpt.com");
    }
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.vars.BBS_MCP_EVENTS_CALLBACK_HOSTS = argument;
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
    console.log("Saved callback host locally. Run deploy to apply it.");
  }
  else if (command === "status") await operator("status");
  else if (command === "trigger" && argument && eventId) await operator("test", argument, eventId);
  else if (command === "bbs") {
    const config = resolve(state, "bbs.json");
    if (!existsSync(config)) throw new Error("Deploy the isolated test board first");
    const env: NodeJS.ProcessEnv = { ...process.env, BBS_CONFIG: config };
    delete env.BBS_URL;
    delete env.BBS_TOKEN;
    const result = spawnSync(process.execPath, [resolve(root, "packages/cli/bin/bbs.js"), ...process.argv.slice(3)], { cwd: root, stdio: "inherit", env });
    process.exitCode = result.status ?? 1;
  }
  else throw new Error("Usage: node scripts/mcp-events-test.ts prepare|dry-run|deploy|allow-host HOST|status|trigger TEST_ID EVENT_ID|bbs ARGS...");
} catch (error) {
  console.error(error instanceof Error ? error.message : "MCP Events test operation failed");
  process.exitCode = 1;
}
