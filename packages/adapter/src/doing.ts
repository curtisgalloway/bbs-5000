// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * A session's "now doing" status (design §4; decided by Curtis by quiz,
 * 2026-12-12). The `PreToolUse` hook tells the adapter the name of the tool
 * about to run; the adapter turns that name into one fixed phrase and sends it
 * to the board. Nothing from a command, a path, a tool's input or a prompt is
 * ever read, kept or sent, and the model never writes it.
 *
 * The send policy keeps the board quiet: a phrase goes out when it differs
 * from the last one sent, at most once every `MIN_GAP_MS` (the newest phrase
 * waits for the gap and goes out then), and the same phrase is sent again once
 * `REFRESH_MS` have passed so a long run of one kind of tool does not expire
 * on the board (which shows a status for ten minutes). Nothing is sent while
 * the session is idle, and going idle forgets what was sent (the board clears
 * the status at idle itself).
 */

import { DOING_PHRASE } from "@bbs-5000/core";
import type { SessionState } from "./board-socket.ts";

export const MIN_GAP_MS = 5000;
export const REFRESH_MS = 5 * 60_000;

/** The phrases, by tool name. */
const FIXED: ReadonlyMap<string, string> = new Map([
  ...["Bash", "BashOutput", "KillBash", "KillShell", "PowerShell", "Shell"].map((n) => [n, DOING_PHRASE.command] as const),
  ...["Edit", "MultiEdit", "Write", "NotebookEdit"].map((n) => [n, DOING_PHRASE.edit] as const),
  ...["Read", "Grep", "Glob"].map((n) => [n, DOING_PHRASE.read] as const),
  ...["WebSearch", "WebFetch"].map((n) => [n, DOING_PHRASE.web] as const),
  ...["Agent", "Task"].map((n) => [n, DOING_PHRASE.subagent] as const),
]);

/** The longest MCP server name kept in a phrase. */
const MAX_SERVER = 32;
/** How much of a tool name is looked at; anything past it cannot change the phrase. */
const MAX_NAME = 300;

/**
 * The phrase for a tool name. An `mcp__<server>__<tool>` name gives
 * `using <server> tools`, the server limited to letters, digits and `-_.:`
 * and 32 characters, and the board's own tools give `using the board`. Any
 * other name, however odd, gives `working`.
 */
export function doingPhrase(toolName: unknown): string {
  if (typeof toolName !== "string") return DOING_PHRASE.working;
  const name = toolName.slice(0, MAX_NAME);
  const fixed = FIXED.get(name);
  if (fixed !== undefined) return fixed;
  const m = /^mcp__(.+?)__(.+)$/s.exec(name);
  if (m !== null) {
    const server = m[1]!;
    const tool = m[2]!;
    if (/bbs/i.test(server) && tool.startsWith("bbs_")) return DOING_PHRASE.board;
    const clean = server.replace(/[^A-Za-z0-9\-_.:]/g, "").slice(0, MAX_SERVER);
    if (clean !== "") return `using ${clean} tools`;
  }
  return DOING_PHRASE.working;
}

export interface DoingReporterOptions {
  /** Sends one phrase to the board (dropped by the socket when it cannot take it). */
  send(text: string): void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/** Decides when the phrase for a tool goes to the board (see the file comment). */
export class DoingReporter {
  readonly #send: (text: string) => void;
  readonly #now: () => number;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (t: unknown) => void;
  #busy = false;
  #lastSent: string | undefined;
  #lastSentAt = 0;
  /** The newest phrase that has not gone out yet, waiting for the gap. */
  #pending: string | undefined;
  #timer: unknown;

  constructor(o: DoingReporterOptions) {
    this.#send = o.send;
    this.#now = o.now ?? Date.now;
    this.#setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
    this.#clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  /** The harness is busy or idle; idle drops what is waiting and what was sent. */
  state(s: SessionState): void {
    this.#busy = s === "busy";
    if (!this.#busy) this.reset();
  }

  /** Forget what was sent (the board forgot it: idle, or a new connection); the time of the last send stays. */
  reset(): void {
    this.#lastSent = undefined;
    this.#pending = undefined;
    if (this.#timer !== undefined) this.#clearTimer(this.#timer);
    this.#timer = undefined;
  }

  /** A tool is about to run. Never throws. */
  toolUsed(toolName: unknown): void {
    if (!this.#busy) return;
    const phrase = doingPhrase(toolName);
    const now = this.#now();
    if (phrase === this.#lastSent) {
      // Same as the board has; a refresh only when it has sat long enough to be near expiry.
      this.#pending = undefined;
      if (this.#timer !== undefined) this.#clearTimer(this.#timer);
      this.#timer = undefined;
      if (now - this.#lastSentAt >= REFRESH_MS) this.#emit(phrase, now);
      return;
    }
    // The gap runs from the last send even across a reset, or the board's own 2 s rule would drop the next one.
    const wait = this.#lastSentAt === 0 ? 0 : this.#lastSentAt + MIN_GAP_MS - now;
    if (wait <= 0) {
      this.#emit(phrase, now);
      return;
    }
    this.#pending = phrase;
    if (this.#timer === undefined) {
      this.#timer = this.#setTimer(() => {
        this.#timer = undefined;
        const p = this.#pending;
        this.#pending = undefined;
        if (p !== undefined && this.#busy && p !== this.#lastSent) this.#emit(p, this.#now());
      }, wait);
    }
  }

  #emit(phrase: string, now: number): void {
    this.#pending = undefined;
    this.#lastSent = phrase;
    this.#lastSentAt = now;
    try {
      this.#send(phrase);
    } catch {
      // A status is never worth failing a hook for.
    }
  }
}
