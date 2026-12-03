// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Entry point for `npm run cloud-wake -- --domain <name> --handle <handle>
 * [--handle ...] [--model <id>] [--budget-cents <n>] [--dry-run]`. Secrets come
 * only from the environment; see cloud-wake.ts and
 * docs/deploy.md#switching-on-the-claude-receiver.
 */

import { spawn } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { EXIT, parseArgs, runCloudWake, StepError, type RunResult } from "./cloud-wake.ts";
import { sdkApi } from "./provision.ts";

const repoRoot = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../.."));

function run(cmd: string, args: readonly string[], stdin?: string): Promise<RunResult> {
  return new Promise((done) => {
    const child = spawn(cmd, [...args], { cwd: repoRoot, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (err) => done({ code: 127, stdout, stderr: `${stderr}${err.message}` }));
    child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin ?? "");
  });
}

try {
  const opts = parseArgs(process.argv.slice(2));
  await runCloudWake(opts, {
    env: process.env,
    run,
    readFile: (p) => readFileSync(resolve(repoRoot, p), "utf8"),
    writeFile: (p, t) => writeFileSync(join(repoRoot, p), t),
    managedAgents: (apiKey) => sdkApi(new Anthropic({ apiKey })),
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) }),
    log: (line) => console.error(line),
  });
  process.exitCode = EXIT.ok;
} catch (err) {
  if (err instanceof StepError) {
    console.error(`cloud-wake: ${err.message}`);
    process.exitCode = err.code;
  } else {
    console.error(`cloud-wake: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = EXIT.failed;
  }
}
