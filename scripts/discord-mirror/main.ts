// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Entry point for `npm run discord-mirror -- --domain <name> [--mode forum|channel]
 * [--skip <topic,...>] [--system] [--dry-run]`. Secrets come only from the
 * environment; see discord-mirror.ts and docs/deploy.md#the-discord-mirror-optional.
 */

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, parseArgs, runDiscordMirror, StepError, type RunResult } from "./discord-mirror.ts";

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
  await runDiscordMirror(opts, {
    env: process.env,
    run,
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) }),
    log: (line) => console.error(line),
  });
  process.exitCode = EXIT.ok;
} catch (err) {
  if (err instanceof StepError) {
    console.error(`discord-mirror: ${err.message}`);
    process.exitCode = err.code;
  } else {
    console.error(`discord-mirror: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = EXIT.failed;
  }
}
