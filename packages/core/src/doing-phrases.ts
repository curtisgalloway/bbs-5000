// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The only texts a session's "now doing" status may have (design §4,
 * 2026-12-12). The adapter derives one from a tool's name; the board accepts
 * nothing else, so the status can never carry a sentence a caller made up.
 * Plain data and one check: no Node or Cloudflare imports.
 */

export const DOING_PHRASE = {
  command: "running a command",
  edit: "editing files",
  read: "reading files",
  web: "searching the web",
  subagent: "running a subagent",
  board: "using the board",
  working: "working",
} as const;

const FIXED: ReadonlySet<string> = new Set(Object.values(DOING_PHRASE));

/** `using <server> tools`: the server limited to letters, digits and `._:-`, at most 32 characters. */
const SERVER_PHRASE_RE = /^using [A-Za-z0-9._:-]{1,32} tools$/;

/** Whether `text` is exactly one of the fixed phrases or the `using <server> tools` form. */
export function isDoingPhrase(text: unknown): text is string {
  return typeof text === "string" && (FIXED.has(text) || SERVER_PHRASE_RE.test(text));
}
