// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * `bbs`: the board's command-line client (spec §1, §4.1). It calls `/api`
 * with the same verbs as the MCP tools. People use it with the human
 * credential (recorded as `via = cli`); an agent may use it with its own
 * token (recorded as `via = api`).
 *
 * Config: a JSON file `{ "url": "...", "token": "..." }`, by default
 * `~/.config/bbs/config.json`, or the path in `BBS_CONFIG`. `BBS_URL` and
 * `BBS_TOKEN` override its fields. Tokens are never read from argv.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { formatAdminStatus, span, type AdminStatus } from "./admin-status.ts";
import { changesBoard, matchTool, toolArgs, usageLines, UsageError } from "./args.ts";
import { REAL_HOST, withHostLabels, type HostFacts } from "./host.ts";
import { SKILL_DOC, VERSION } from "./skill.ts";

/** Exit codes (cli-conventions bands). */
export const EXIT = {
  ok: 0,
  usage: 2,
  precondition: 3,
  unreachable: 4,
  auth: 10,
  declined: 11,
  denied: 12,
  nothingDone: 20,
  unknownOutcome: 22,
  void: 30,
} as const;

/** Exit code for a board error code. */
export function exitFor(code: string | undefined): number {
  switch (code) {
    case "bad_request":
    case "unknown_action":
      return EXIT.usage;
    case "unauthorized":
      return EXIT.auth;
    case "forbidden":
    case "rate_limited":
      return EXIT.denied;
    case "not_found":
    case "exists":
    case "topic_archived":
    case "conflict":
      return EXIT.void;
    case "internal":
      return EXIT.nothingDone;
    default:
      return EXIT.unknownOutcome;
  }
}

export interface Config {
  url: string;
  token: string;
}

export function configPath(env: NodeJS.ProcessEnv): string {
  return env.BBS_CONFIG || join(homedir(), ".config", "bbs", "config.json");
}

/** Read the config file (if any) and apply env overrides. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const path = configPath(env);
  let file: Partial<Config> = {};
  let text: string | undefined;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw new PreconditionError(`cannot read config ${path} (${code ?? "error"})`);
    if (!env.BBS_URL || !env.BBS_TOKEN) {
      throw new PreconditionError(
        `no config at ${path}; create it with {"url": "...", "token": "..."} or set BBS_URL and BBS_TOKEN`,
      );
    }
  }
  if (text !== undefined) {
    // Never echo the parser's message: it can quote part of the token.
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new PreconditionError(`config file is not valid JSON: ${path}`);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new PreconditionError(`config file is not a JSON object: ${path}`);
    }
    file = parsed as Partial<Config>;
  }
  const url = env.BBS_URL || file.url;
  const token = env.BBS_TOKEN || file.token;
  if (typeof url !== "string" || url === "") throw new PreconditionError(`config ${path} has no url`);
  if (typeof token !== "string" || token === "") {
    throw new PreconditionError(`config ${path} has no token`);
  }
  return { url: url.replace(/\/+$/, ""), token };
}

export class PreconditionError extends Error {
  override readonly name = "PreconditionError";
}

/** Time the approval wait loop uses; tests pass their own so nothing really sleeps. */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const REAL_CLOCK: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

/** How often the wait loop asks the board whether the approval arrived. */
export const APPROVAL_POLL_MS = 2_000;
/** Past an approval's own expiry the loop gives up after this much more, whatever the board says. */
const APPROVAL_GRACE_MS = 30_000;

export interface Io {
  out(text: string): void;
  err(text: string): void;
  /**
   * Ask a question and return the answer line, or undefined at end of input.
   * Present only when stdin is a terminal; its absence is how commands that
   * ask (`web-login`) know they may not.
   */
  ask?(prompt: string): Promise<string | undefined>;
  /**
   * Run `shoephone` with these arguments and this text on stdin, its stderr
   * going straight to the person (it prints the match code). `"missing"` when
   * the program is not installed. Absent in tests that do not need it: then
   * approvals go to the passkey page only.
   */
  shoephone?(args: string[], stdin: string): Promise<{ code: number | null; stdout: string } | "missing">;
}

/** The real `shoephone` runner for `Io.shoephone`: `$SHOEPHONE_BIN` or `shoephone` on the PATH. */
export function spawnShoephone(env: NodeJS.ProcessEnv): NonNullable<Io["shoephone"]> {
  return (args, stdin) =>
    new Promise((resolve) => {
      const child = spawn(env.SHOEPHONE_BIN || "shoephone", args, { stdio: ["pipe", "pipe", "inherit"] });
      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        if (stdout.length < 1_000_000) stdout += d;
      });
      child.on("error", (err: NodeJS.ErrnoException) => resolve(err.code === "ENOENT" ? "missing" : { code: null, stdout: "" }));
      child.on("close", (code) => resolve({ code, stdout }));
      child.stdin.on("error", () => undefined);
      child.stdin.end(stdin);
    });
}

const HELP = () =>
  [
    `bbs ${VERSION}: BBS-5000 board client`,
    "",
    "Usage:",
    ...usageLines().map((l) => `  ${l}`),
    "  bbs web-login <code> [--yes] [--dry-run]",
    "  bbs post <topic> <body> --attach <file> [--attach <file> ...] [--reply-to ...] [--dry-run]",
    "  bbs attachment upload <file> [--dry-run]",
    "  bbs attachment save <id> [--out <path>] [--force] [--sha256 <hex>]",
    "  bbs doctor",
    "",
    "Options: --session <id> sends your board session from `bbs join` and overrides BBS_SESSION.",
    "         Set the session for each chat. The CLI does not save or reuse it across chats.",
    "         --dry-run previews a change as JSON without contacting the board.",
    "         `bbs join` sends this machine's short host name and operating system as --machine",
    "         and --os unless you give them; --machine \"\" or --os \"\" sends none.",
    "         --help, --version, --skill (print the agent usage document).",
    `Config: BBS_CONFIG (default ~/.config/bbs/config.json) with url and token; BBS_URL and BBS_TOKEN override.`,
    "web-login approves the sign-in code a browser shows (the web view), asking first on a",
    "        terminal; --yes skips the question and is required when stdin is not a terminal.",
    "passkeys lists your web view passkeys; passkey remove <id> removes one (the last one",
    "        only from this CLI).",
    "When the board requires a passkey's approval (deployed with --require-approval), web-login,",
    "        passkey remove, the access-changing admin commands (admin user add, reinstate,",
    "        coordinator grant and remove, session-handle retire, topic purge) and the setup forms",
    "        of admin github (--setup) and admin discord and zulip (any change; --off and the",
    "        state are not gated) print a match code and a link, then wait for you to approve with",
    "        your security key in the browser. The ones that print a token (user add, reinstate),",
    "        make a setup link or carry a webhook or key (github, discord, zulip) make the change",
    "        after the approval, from a repeated call with the approval id, and print its result",
    "        once; the purge deletes after it. approval status <id> shows where a request stands;",
    "        approvals lists your requests that are still waiting.",
    "post --attach uploads each file, then posts with them; a retry of the same post makes one message.",
    "attachment save writes a posted file (to its own name in this directory unless --out is given),",
    "        checking its size and SHA-256 first (against --sha256 too, the digest the message lists);",
    "        it never overwrites a file unless --force is given.",
    "oauth grants lists the connector approvals (remote clients that sign in with OAuth);",
    "        oauth revoke <id> ends one.",
    "Output: the result as JSON on stdout; errors on stderr. `bbs admin status` prints a",
    "        summary for people instead; add --json for its JSON.",
    "",
    "Exit status: 0 ok (including empty inbox and read results); 2 usage or bad request;",
    "3 config missing; 4 board unreachable;",
    "10 token refused; 12 denied; 20 internal error, nothing done; 22 outcome unknown;",
    "30 not found, already exists, or archived (change the request). A passkey approval that",
    "expired or was replaced exits 20: nothing was done; one declined with the request's",
    "link exits 11: nothing was done, ask the person before trying again.",
  ].join("\n");

async function call(
  config: Config,
  tool: string,
  args: unknown,
  session: string | undefined,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${config.token}`,
    "content-type": "application/json",
    "x-bbs-client": "cli",
  };
  if (session) headers["x-bbs-session"] = session;
  const res = await fetch(`${config.url}/api/${tool}`, {
    method: "POST",
    headers,
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { ok: false, error: { code: "internal", message: `non-JSON response (${res.status})` } };
  }
  return { status: res.status, body };
}

function networkExit(err: unknown, io: Io): number {
  const e = err as Error & { cause?: { code?: string } };
  if (e.name === "TimeoutError") {
    io.err("bbs: no response from the board within 30 s; check state before retrying");
    return EXIT.unknownOutcome;
  }
  io.err(`bbs: board unreachable: ${e.cause?.code ?? e.message}`);
  return EXIT.unreachable;
}

interface PlannedCall {
  tool: string;
  args: Record<string, unknown>;
  when?: string;
}

const APPROVAL_INPUT = "[from board response]";

/**
 * The tools a board that requires a passkey's approval may answer with
 * `approval_required` (design §12). What the command does once the person has
 * approved: nothing more (`done`: the approved change was made by the
 * signature itself), repeat the call with the secret approval id as `approval`
 * (`redeem`: the new token is answered to that call only, never stored), or
 * repeat the same call (`again`: the purge's mark was made by the signature,
 * and the repeated call deletes the objects).
 */
const AFTER_APPROVAL: Readonly<Record<string, "done" | "redeem" | "again">> = {
  bbs_web_pairing_approve: "done",
  bbs_passkey_remove: "done",
  bbs_admin_coordinator_grant: "done",
  bbs_admin_coordinator_remove: "done",
  bbs_admin_session_handle_retire: "done",
  bbs_admin_topic_moderator: "done",
  bbs_admin_user_add: "redeem",
  bbs_admin_reinstate: "redeem",
  bbs_admin_github_relay: "redeem",
  bbs_admin_discord_mirror: "redeem",
  bbs_admin_zulip_mirror: "redeem",
  bbs_admin_topic_purge: "again",
};

/** The relay and the mirrors: only their setting forms are gated; off and show never are. */
const MIRROR_TOOLS: ReadonlySet<string> = new Set(["bbs_admin_github_relay", "bbs_admin_discord_mirror", "bbs_admin_zulip_mirror"]);

/** Whether a call to the relay or a mirror is the setting form: the one a board that requires approval asks about. */
function gatesRelayOrMirror(tool: string, args: Record<string, unknown>): boolean {
  if (args.off === true) return false;
  if (tool === "bbs_admin_github_relay") return args.setup === true;
  return Object.keys(args).some((k) => k !== "approval");
}

const APPROVAL_POLL: PlannedCall = {
  tool: "bbs_approval_status",
  args: { approval: APPROVAL_INPUT },
  when: "board requires passkey approval (poll until complete or expired)",
};

function showDryRun(io: Io, steps: PlannedCall[]): number {
  // Redact credentials even inside the arbitrary JSON payloads for inbox operations.
  const redact = (key: string, value: unknown): unknown => {
    if (key === "approval" && value === APPROVAL_INPUT) return value;
    return /(?:^|[_-])(?:approval|code|fence|password|secret|token)$/i.test(key) ? "[redacted]" : value;
  };
  io.out(JSON.stringify({ dry_run: true, actions: steps }, redact, 2));
  return EXIT.ok;
}

/** Run one command. Returns the exit code. */
export async function run(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  io: Io,
  host: HostFacts = REAL_HOST,
  clock: Clock = REAL_CLOCK,
): Promise<number> {
  const words: string[] = [];
  let session = env.BBS_SESSION || undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const w = argv[i] as string;
    if (w === "--") {
      // Everything after `--` is the tool's, including literal global flags.
      words.push(...argv.slice(i));
      break;
    }
    if (w === "--session") {
      session = argv[i + 1];
      i++;
      if (!session || session === "--dry-run" || session.startsWith("--dry-run=")) {
        io.err("bbs: --session needs a value");
        return EXIT.usage;
      }
    } else if (w.startsWith("--session=")) {
      session = w.slice("--session=".length);
    } else if (w === "--dry-run") {
      dryRun = true;
    } else if (w.startsWith("--dry-run=")) {
      io.err("bbs: --dry-run does not take a value");
      return EXIT.usage;
    } else {
      words.push(w);
    }
  }
  if (words.length === 0 || words[0] === "--help" || words[0] === "help") {
    io.out(HELP());
    return words.length === 0 ? EXIT.usage : EXIT.ok;
  }
  if (words[0] === "--version") {
    io.out(`bbs ${VERSION}`);
    return EXIT.ok;
  }
  if (words[0] === "--skill") {
    io.out(SKILL_DOC);
    return EXIT.ok;
  }

  let config: Config | undefined;
  if (!dryRun) {
    try {
      config = loadConfig(env);
    } catch (err) {
      io.err(`bbs: ${(err as Error).message}`);
      return EXIT.precondition;
    }
  }

  if (words[0] === "doctor") {
    if (!config) {
      io.err("bbs: --dry-run is only for commands that change the board");
      return EXIT.usage;
    }
    io.err(`config: ${configPath(env)} (url ${config.url})`);
    try {
      const r = await call(config, "bbs_topics", {}, session);
      if (r.status === 401) {
        io.err("token: refused by the board");
        return EXIT.auth;
      }
      io.err(`board: reachable; token accepted (HTTP ${r.status})`);
      return r.body.ok === true ? EXIT.ok : exitFor((r.body.error as { code?: string })?.code);
    } catch (err) {
      return networkExit(err, io);
    }
  }

  if (words[0] === "web-login") return webLogin(config, session, words.slice(1), io, clock);
  if (words[0] === "attachment" && (words[1] === "save" || words[1] === "upload")) {
    return words[1] === "save"
      ? attachmentSave(config, session, words.slice(2), io)
      : attachmentUploadCommand(config, session, words.slice(2), io);
  }
  // `post --attach <file>`: the files are uploaded first (raw, never through a tool's JSON), then named in `attachments`.
  const attach: string[] = [];
  if (words[0] === "post") {
    for (let i = 1; i < words.length; i++) {
      const w = words[i] as string;
      if (w === "--") break;
      if (w === "--attach" || w.startsWith("--attach=")) {
        const path = w === "--attach" ? words[i + 1] : w.slice("--attach=".length);
        if (path === undefined || path === "") {
          io.err("bbs: --attach needs a file");
          return EXIT.usage;
        }
        attach.push(path);
        words.splice(i, w === "--attach" ? 2 : 1);
        i--;
      }
    }
  }

  const matched = matchTool(words);
  if (!matched) {
    const input = dryRun ? "" : `: ${words.join(" ")}`;
    io.err(`bbs: unknown command${input}\n\n${HELP()}`);
    return EXIT.usage;
  }
  // `web-revoke <id>`: the id may be given positionally, though it is optional in the schema.
  if (matched.tool.name === "bbs_web_session_revoke" && matched.rest.length === 1 && !(matched.rest[0] as string).startsWith("--")) {
    matched.rest = ["--id", matched.rest[0] as string];
  }
  // `admin status` is printed for a person unless --json is given (G5).
  const summary = matched.tool.name === "bbs_admin_status";
  let json = !summary;
  if (summary) {
    const before = matched.rest.length;
    matched.rest = matched.rest.filter((w) => w !== "--json");
    json = matched.rest.length !== before;
  }
  let args: Record<string, unknown>;
  try {
    args = toolArgs(matched.tool, matched.rest, dryRun);
    // `bbs join` reports this machine and its operating system unless told
    // otherwise (--machine/--os; an empty value sends none).
    if (matched.tool.name === "bbs_join") args = withHostLabels(args, host);
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`bbs: ${err.message}`);
      return EXIT.usage;
    }
    throw err;
  }

  if (!config && !changesBoard(matched.tool)) {
    io.err("bbs: --dry-run is only for commands that change the board");
    return EXIT.usage;
  }
  const files: { path: string; data: Uint8Array }[] = [];
  for (const path of attach) {
    try {
      files.push({ path, data: readFileSync(path) });
    } catch (err) {
      io.err(`bbs: cannot read ${path} (${(err as NodeJS.ErrnoException).code ?? "error"})`);
      return EXIT.precondition;
    }
  }
  if (!config && files.length > 0) {
    return showDryRun(io, [
      ...files.map((f) => ({
        tool: "POST /api/attachment/upload",
        args: { filename: basename(f.path), bytes: f.data.length, sha256: createHash("sha256").update(f.data).digest("hex") },
      })),
      { tool: matched.tool.name, args: { ...args, attachments: ["[from the uploads]"] } },
    ]);
  }
  if (config && files.length > 0) {
    const ids: string[] = Array.isArray(args.attachments) ? [...(args.attachments as string[])] : [];
    for (const f of files) {
      const up = await uploadFile(config, session, f.path, f.data, io);
      if (!up.ok) return up.code;
      ids.push(up.id);
    }
    args = { ...args, attachments: ids };
  }
  if (!config) {
    const steps: PlannedCall[] = [{ tool: matched.tool.name, args }];
    // A mirror's or the relay's off and show forms are never gated, so a dry run of one has no approval steps.
    const ungatedForm =
      (MIRROR_TOOLS.has(matched.tool.name) && !gatesRelayOrMirror(matched.tool.name, args)) ||
      (matched.tool.name === "bbs_admin_topic_moderator" && args.off === true);
    const after = ungatedForm ? undefined : AFTER_APPROVAL[matched.tool.name];
    if (after !== undefined) steps.push(APPROVAL_POLL);
    if (after === "redeem") {
      steps.push({ tool: matched.tool.name, args: { ...args, approval: APPROVAL_INPUT }, when: MIRROR_TOOLS.has(matched.tool.name) ? "the approval is given: makes the change and prints the result" : "the approval is given: makes the change and prints the token once" });
    } else if (after === "again") {
      steps.push({ tool: matched.tool.name, args, when: "the approval is given: deletes the topic's objects and rows" });
    }
    return showDryRun(io, steps);
  }

  let r: { status: number; body: Record<string, unknown> };
  try {
    r = await call(config, matched.tool.name, args, session);
  } catch (err) {
    // A post with files is safe to send again: the board answers a repeat with the message it already made.
    if (files.length === 0) return networkExit(err, io);
    io.err("bbs: no answer to the post; sending it again (a repeat makes no second message)");
    try {
      r = await call(config, matched.tool.name, args, session);
    } catch (again) {
      return networkExit(again, io);
    }
  }
  if (r.body.ok !== true) {
    const error = (r.body.error ?? {}) as { code?: string; message?: string };
    io.err(`bbs: ${error.code ?? "error"}: ${error.message ?? `HTTP ${r.status}`}`);
    return exitFor(error.code);
  }
  if (typeof r.body.peer_content_notice === "string") io.err(r.body.peer_content_notice);
  if (isApprovalRequired(r.body.value)) {
    // The board wants a passkey's approval before it does this: wait for it, then finish as the tool needs.
    try {
      const pending = r.body.value;
      const waited = await waitForApproval(config, session, pending, io, clock, "in the browser, at the link");
      if (!waited.ok) return waited.code;
      const after = AFTER_APPROVAL[matched.tool.name] ?? "done";
      if (after === "done") {
        io.out(JSON.stringify(approvedResult(matched.tool.name, args, waited.action), null, 2));
        return EXIT.ok;
      }
      io.err("bbs: approved; making the change now.");
      r = await call(config, matched.tool.name, after === "redeem" ? { ...args, approval: pending.approval } : args, session);
      if (r.body.ok !== true) {
        const error = (r.body.error ?? {}) as { code?: string; message?: string };
        io.err(`bbs: ${error.code ?? "error"}: ${error.message ?? `HTTP ${r.status}`}`);
        return exitFor(error.code);
      }
      if (isApprovalRequired(r.body.value)) {
        io.err("bbs: the board asked for another approval after this one; nothing more done");
        return EXIT.nothingDone;
      }
    } catch (err) {
      return networkExit(err, io);
    }
  }
  if (matched.tool.name === "bbs_admin_user_add" || matched.tool.name === "bbs_admin_reinstate") {
    io.err("bbs: the token below is shown once; the board keeps only its hash.");
  }
  if (matched.tool.name === "bbs_join" && (r.body.value as { wake?: unknown } | null)?.wake === "none") {
    io.err("bbs: nothing will ring this session (no adapter is attached). Run `bbs inbox` at the start of every turn.");
  }
  const joined = matched.tool.name === "bbs_join" ? (r.body.value as { handle?: unknown; parent?: unknown } | null) : null;
  if (typeof joined?.parent === "string" && typeof joined.handle === "string") {
    // A session with a handle of its own (issue #98): the id must go on every call, or the call acts as the token's handle.
    io.err(
      `bbs: this session acts as ${joined.handle}, a handle of its own under ${joined.parent}. ` +
        "Pass the session id on every later call (--session or BBS_SESSION); without it a call acts as " +
        `${joined.parent}.`,
    );
  }
  io.out(json ? JSON.stringify(r.body.value, null, 2) : formatAdminStatus(r.body.value as AdminStatus));
  return EXIT.ok;
}

interface ApprovalRequired {
  status: "approval_required";
  approval: string;
  match_code: string;
  url?: string;
  expires_at?: string;
  /** The statement for the Shoephone app (design §12 item 18), when the board takes Shoephone approvals. */
  shoephone?: { service: string; fields: { key: string; value: string }[]; service_nonce: string };
}

/** `shoephone attest` exit status for "declined or timed out" (its band 12). */
const SHOEPHONE_DENIED = 12;

/**
 * Ask for the approval on the person's phone through `shoephone attest`, and
 * hand the phone's signed assertion to the board. `approved`: the board took
 * it. `declined`: the person said no on the phone, or let it time out.
 * `fallback`: Shoephone could not ask (not installed, daemon unreachable,
 * busy, cooling down) or the board refused the assertion; the passkey page
 * still works, so the caller offers it.
 */
async function approveWithShoephone(config: Config, pending: ApprovalRequired, io: Io): Promise<"approved" | "declined" | "fallback"> {
  const offer = pending.shoephone;
  if (!offer || !io.shoephone) return "fallback";
  const field = (k: string) => offer.fields.find((f) => f.key === k)?.value;
  const what = [field("action"), field("user") ?? field("topic") ?? field("agent")].filter((x) => x !== undefined).join(" ");
  const reason = `BBS-5000 asks you to approve ${what || "an admin action"}`.slice(0, 200);
  io.err("bbs: asking for approval on your phone (Shoephone)...");
  const ran = await io.shoephone(
    ["attest", offer.service, "--statement", "-", "--reason", reason, "--json"],
    JSON.stringify({ fields: offer.fields, service_nonce: offer.service_nonce }),
  );
  if (ran === "missing") {
    io.err("bbs: shoephone is not installed here");
    return "fallback";
  }
  if (ran.code === SHOEPHONE_DENIED) return "declined";
  let answer: { state?: unknown; nonce?: unknown; assertion?: unknown } = {};
  try {
    answer = JSON.parse(ran.stdout) as typeof answer;
  } catch {
    // Below: not approved.
  }
  if (ran.code !== 0 || answer.state !== "approved") {
    io.err(`bbs: Shoephone could not ask (exit ${ran.code ?? "signal"})`);
    return "fallback";
  }
  const res = await fetch(`${config.url}/api/approval/shoephone`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-bbs-client": "cli" },
    body: JSON.stringify({ approval: pending.approval, nonce: answer.nonce, assertion: answer.assertion }),
    signal: AbortSignal.timeout(30_000),
  });
  let body: { ok?: unknown; error?: { code?: string; message?: string } } = {};
  try {
    body = JSON.parse(await res.text()) as typeof body;
  } catch {
    // Below: refused.
  }
  if (body.ok === true) return "approved";
  io.err(`bbs: the board refused the phone's approval: ${body.error?.message ?? `HTTP ${res.status}`}`);
  return "fallback";
}

function isApprovalRequired(v: unknown): v is ApprovalRequired {
  return (
    v !== null &&
    typeof v === "object" &&
    (v as { status?: unknown }).status === "approval_required" &&
    typeof (v as { approval?: unknown }).approval === "string"
  );
}

/** What the person sees on stdout once an approved action is done: the normal result's shape where the CLI knows it. */
function approvedResult(tool: string, args: Record<string, unknown>, action: string): Record<string, unknown> {
  if (tool === "bbs_passkey_remove") return { removed: args.id, approved: true };
  if (typeof args.handle === "string") return { approved: true, action, handle: args.handle };
  return { approved: true, action };
}

/**
 * The board asked for a passkey's approval (`approval_required`): say how to
 * give it (the match code to compare, and where), then ask the board every
 * `APPROVAL_POLL_MS` until the approval is in or has ended. `where` finishes the
 * sentence "approve with your security key ...". Returns the approved action, or
 * the exit code: 20 (nothing done) when the request expired or was replaced, and
 * 11 (`EXIT.declined`, a person said no) when it was declined with the request's link.
 */
async function waitForApproval(
  config: Config,
  session: string | undefined,
  pending: ApprovalRequired,
  io: Io,
  clock: Clock,
  where: string,
): Promise<{ ok: true; action: string } | { ok: false; code: number }> {
  const viaPhone = await approveWithShoephone(config, pending, io);
  if (viaPhone === "declined") {
    io.err("bbs: not approved on the phone (declined or timed out); nothing done");
    return { ok: false, code: EXIT.declined };
  }
  if (viaPhone === "approved") io.err("bbs: approved on the phone.");
  else {
    if (pending.shoephone && io.shoephone) io.err("bbs: falling back to a passkey approval.");
    io.err(`bbs: this board needs a passkey's approval. Match code: ${pending.match_code} (the approving page shows the same code).`);
    io.err(`bbs: approve with your security key ${where}${pending.url ? `: ${pending.url}` : ""}`);
    io.err("bbs: waiting for approval...");
  }
  const until = (pending.expires_at !== undefined ? Date.parse(pending.expires_at) : clock.now() + 10 * 60_000) + APPROVAL_GRACE_MS;
  const fail = (message: string): { ok: false; code: number } => {
    io.err(`bbs: ${message}; nothing done`);
    return { ok: false, code: EXIT.nothingDone };
  };
  while (clock.now() <= until) {
    await clock.sleep(APPROVAL_POLL_MS);
    const r = await call(config, "bbs_approval_status", { approval: pending.approval }, session);
    if (r.body.ok !== true) {
      const error = (r.body.error ?? {}) as { code?: string; message?: string };
      // Gone before it was approved: it expired and was cleaned up, or a newer request replaced it.
      if (error.code === "not_found") return fail("the approval request ended (it expired or was replaced)");
      io.err(`bbs: ${error.code ?? "error"}: ${error.message ?? `HTTP ${r.status}`}`);
      return { ok: false, code: exitFor(error.code) };
    }
    const v = r.body.value as { status?: string; action?: string };
    if (v.status === "approved") return { ok: true, action: v.action ?? "" };
    if (v.status === "expired") return fail("the approval request expired");
    if (v.status === "declined") {
      io.err("bbs: the approval request was declined from its link; nothing done");
      return { ok: false, code: EXIT.declined };
    }
  }
  return fail("the approval request expired");
}

/**
 * `bbs web-login <code> [--yes]` (issue #47): approve the sign-in code a
 * browser's web view shows. Looks the code up (who asked, how long ago), says
 * so on stderr, asks `Approve? [y/N]` when stdin is a terminal, then approves.
 * `--yes` skips the question; without a terminal and without `--yes` it
 * refuses, so a script cannot approve by accident. On a board that requires a
 * passkey's approval the call answers `approval_required` instead: the command
 * prints the match code and link, waits for the security key, and exits 20
 * (nothing done) if the request expires. The result is JSON on stdout like
 * every other verb.
 */
async function webLogin(config: Config | undefined, session: string | undefined, rest: readonly string[], io: Io, clock: Clock): Promise<number> {
  let yes = false;
  const codes: string[] = [];
  for (const w of rest) {
    if (w === "--yes" || w === "-y") yes = true;
    else if (w.startsWith("-")) {
      io.err(config ? `bbs: web-login has no option ${w}` : "bbs: web-login received an unrecognized option");
      return EXIT.usage;
    } else codes.push(w);
  }
  if (codes.length !== 1) {
    io.err("bbs: usage: bbs web-login <code> [--yes] [--dry-run]");
    return EXIT.usage;
  }
  const code = codes[0] as string;
  if (!config) {
    return showDryRun(io, [
      { tool: "bbs_web_pairing_show", args: { code } },
      { tool: "bbs_web_pairing_approve", args: { code }, when: yes ? "lookup succeeds" : "lookup succeeds and you confirm" },
      APPROVAL_POLL,
    ]);
  }
  if (!yes && !io.ask) {
    io.err("bbs: web-login asks before approving, and stdin is not a terminal; pass --yes to approve without asking");
    return EXIT.usage;
  }
  const refused = (r: { status: number; body: Record<string, unknown> }): number => {
    const error = (r.body.error ?? {}) as { code?: string; message?: string };
    io.err(`bbs: ${error.code ?? "error"}: ${error.message ?? `HTTP ${r.status}`}`);
    return exitFor(error.code);
  };
  try {
    const shown = await call(config, "bbs_web_pairing_show", { code }, session);
    if (shown.body.ok !== true) return refused(shown);
    const v = shown.body.value as { label: string; age_ms: number; expires_in_ms: number };
    io.err(`Sign-in request from ${v.label}, made ${span(v.age_ms)} ago; the code has ${span(v.expires_in_ms)} left.`);
    if (!yes && io.ask) {
      const answer = await io.ask("Approve? [y/N] ");
      if (!/^y(es)?$/i.test((answer ?? "").trim())) {
        io.err("bbs: not approved; nothing done");
        return EXIT.nothingDone;
      }
    }
    const approved = await call(config, "bbs_web_pairing_approve", { code }, session);
    if (approved.body.ok !== true) return refused(approved);
    if (isApprovalRequired(approved.body.value)) {
      const waited = await waitForApproval(config, session, approved.body.value, io, clock, "in the browser that shows the sign-in code, or at the link");
      if (!waited.ok) return waited.code;
      io.out(JSON.stringify({ approved: true, label: v.label }, null, 2));
      return EXIT.ok;
    }
    io.out(JSON.stringify(approved.body.value, null, 2));
    return EXIT.ok;
  } catch (err) {
    return networkExit(err, io);
  }
}

/** The raw attachment routes take longer than a tool call: a file can be megabytes. */
const ATTACHMENT_TIMEOUT_MS = 120_000;

function rawHeaders(config: Config, session: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { authorization: `Bearer ${config.token}`, "x-bbs-client": "cli" };
  if (session) headers["x-bbs-session"] = session;
  return headers;
}

async function errorOf(res: Response): Promise<{ code?: string; message?: string }> {
  try {
    const body = JSON.parse(await res.text()) as { error?: { code?: string; message?: string } };
    return body.error ?? {};
  } catch {
    return { code: "internal", message: `non-JSON response (${res.status})` };
  }
}

/** Upload one file's bytes to `/api/attachment/upload`; returns its attachment id. */
async function uploadFile(
  config: Config,
  session: string | undefined,
  path: string,
  data: Uint8Array,
  io: Io,
): Promise<{ ok: true; id: string; value: unknown } | { ok: false; code: number }> {
  let res: Response;
  try {
    res = await fetch(`${config.url}/api/attachment/upload`, {
      method: "POST",
      headers: {
        ...rawHeaders(config, session),
        "content-type": "application/octet-stream",
        "x-bbs-filename": encodeURIComponent(basename(path)),
      },
      body: data,
      signal: AbortSignal.timeout(ATTACHMENT_TIMEOUT_MS),
    });
  } catch (err) {
    // An upload that got no answer is safe to repeat: an unposted copy expires on its own.
    return { ok: false, code: networkExit(err, io) };
  }
  if (!res.ok) {
    const error = await errorOf(res);
    io.err(`bbs: ${error.code ?? "error"}: ${error.message ?? `HTTP ${res.status}`} (${path})`);
    return { ok: false, code: exitFor(error.code) };
  }
  let body: { value?: { attachment?: { id?: string; sha256?: string } } };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    io.err(`bbs: the board's answer to the upload of ${path} was not JSON; nothing posted`);
    return { ok: false, code: EXIT.unknownOutcome };
  }
  const id = body.value?.attachment?.id;
  const sent = createHash("sha256").update(data).digest("hex");
  if (typeof id !== "string" || body.value?.attachment?.sha256 !== sent) {
    io.err(`bbs: the board's digest for ${path} does not match the file; nothing posted`);
    return { ok: false, code: EXIT.nothingDone };
  }
  return { ok: true, id, value: body.value };
}

/** `bbs attachment upload <file>`: stage one file and print its id, for a later `bbs post --attachments <id>`. */
async function attachmentUploadCommand(config: Config | undefined, session: string | undefined, rest: readonly string[], io: Io): Promise<number> {
  if (rest.length !== 1 || (rest[0] as string).startsWith("--")) {
    io.err("bbs: usage: bbs attachment upload <file> [--dry-run]");
    return EXIT.usage;
  }
  const path = rest[0] as string;
  let data: Uint8Array;
  try {
    data = readFileSync(path);
  } catch (err) {
    io.err(`bbs: cannot read ${path} (${(err as NodeJS.ErrnoException).code ?? "error"})`);
    return EXIT.precondition;
  }
  if (!config) {
    return showDryRun(io, [{
      tool: "POST /api/attachment/upload",
      args: { filename: basename(path), bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") },
    }]);
  }
  const up = await uploadFile(config, session, path, data, io);
  if (!up.ok) return up.code;
  io.out(JSON.stringify(up.value, null, 2));
  return EXIT.ok;
}

/**
 * A downloaded name made safe to write here on any system: no path, no
 * control characters, nothing Windows reads specially (`<>:"|?*`, a reserved
 * device name, a trailing dot or space), not hidden.
 */
export function safeFilename(name: string, fallback: string): string {
  let base = name.replace(/[\u0000-\u001f\u007f/\\<>:"|?*]/g, "_").replace(/^\.+/, "_").trim().replace(/[. ]+$/, "");
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(base)) base = `_${base}`;
  return base === "" ? fallback : base.slice(0, 255);
}

/**
 * `bbs attachment save <id> [--out <path>] [--force]`: download a posted file
 * through `/api/attachment/download`, check its size and SHA-256 against the
 * board's, and only then write it. The bytes go from the board to the file;
 * nothing prints them.
 */
async function attachmentSave(config: Config | undefined, session: string | undefined, rest: readonly string[], io: Io): Promise<number> {
  let out: string | undefined;
  let force = false;
  let expected: string | undefined;
  const ids: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i] as string;
    if (w === "--force") force = true;
    else if (w === "--sha256" || w.startsWith("--sha256=")) {
      expected = (w === "--sha256" ? rest[++i] : w.slice("--sha256=".length))?.toLowerCase();
      if (expected === undefined || !/^[0-9a-f]{64}$/.test(expected)) {
        io.err("bbs: --sha256 needs the 64 hex digits the message lists");
        return EXIT.usage;
      }
    }
    else if (w === "--out") {
      out = rest[i + 1];
      i++;
      if (out === undefined || out === "") {
        io.err("bbs: --out needs a path");
        return EXIT.usage;
      }
    } else if (w.startsWith("--out=")) out = w.slice("--out=".length);
    else if (w.startsWith("-")) {
      io.err(`bbs: attachment save has no option ${w}`);
      return EXIT.usage;
    } else ids.push(w);
  }
  if (ids.length !== 1) {
    io.err("bbs: usage: bbs attachment save <id> [--out <path>] [--force] [--sha256 <hex>]");
    return EXIT.usage;
  }
  if (!config) {
    io.err("bbs: --dry-run is only for commands that change the board");
    return EXIT.usage;
  }
  const id = ids[0] as string;
  let res: Response;
  let data: Uint8Array;
  try {
    res = await fetch(`${config.url}/api/attachment/download`, {
      method: "POST",
      headers: { ...rawHeaders(config, session), "content-type": "application/json" },
      body: JSON.stringify({ attachment: id }),
      signal: AbortSignal.timeout(ATTACHMENT_TIMEOUT_MS),
    });
    if (!res.ok) {
      const error = await errorOf(res);
      io.err(`bbs: ${error.code ?? "error"}: ${error.message ?? `HTTP ${res.status}`}`);
      return exitFor(error.code);
    }
    data = new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    return networkExit(err, io);
  }
  const want = res.headers.get("x-bbs-sha256") ?? "";
  const size = Number(res.headers.get("x-bbs-bytes"));
  const got = createHash("sha256").update(data).digest("hex");
  if (expected !== undefined && got !== expected) {
    io.err(`bbs: the download of ${id} does not match the SHA-256 you gave; nothing written`);
    return EXIT.nothingDone;
  }
  if (got !== want || data.length !== size) {
    io.err(`bbs: the download of ${id} does not match its SHA-256 or size; nothing written`);
    return EXIT.nothingDone;
  }
  let name = id;
  try {
    name = decodeURIComponent(res.headers.get("x-bbs-filename") ?? id);
  } catch {
    name = id;
  }
  const path = out ?? safeFilename(name, id);
  try {
    writeFileSync(path, data, { flag: force ? "w" : "wx" });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      io.err(`bbs: ${path} already exists; give --out <path> or --force`);
      return EXIT.void;
    }
    io.err(`bbs: cannot write ${path} (${code ?? "error"})`);
    return EXIT.precondition;
  }
  io.out(JSON.stringify({ saved: path, attachment: id, filename: name, bytes: data.length, sha256: got, verified: true }, null, 2));
  return EXIT.ok;
}
