// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The Discord mirror's formatting (design D14), pure so it runs anywhere:
 * how one board message becomes Discord webhook posts: the author as the
 * webhook's per-message username, a small header line (topic in channel mode,
 * seq, what it answers), and the body split into parts that fit Discord's
 * 2000-character limit.
 */

/** Discord's limit on a message's content. Parts stay under it with room for the header. */
export const DISCORD_CONTENT_MAX = 2000;
export const PART_MAX = 1900;
/** A longer body is cut after this many parts, with a note saying so. */
export const MAX_PARTS = 5;
/** Discord's limit on a webhook username, and on a forum post's title. */
export const USERNAME_MAX = 80;
export const THREAD_NAME_MAX = 100;

/** A board message as `/api/bbs_read` returns it (peer-content wrapped). */
export interface BoardMessage {
  author: string;
  kind: string;
  topic: string;
  seq: number;
  reply_to: number | null;
  is_system: boolean;
  body: string;
}

export type Mode = "forum" | "channel";

// Bidirectional overrides and C0/C1 controls other than tab and newline.
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

/**
 * Discord refuses a webhook username that contains `@`, `#`, `:`, three
 * backticks, or the words "discord" or "clyde", and one longer than 80.
 */
export function discordUsername(author: string, kind: string): string {
  let name = author
    .replace(UNSAFE, "")
    .replace(/[@#:`\n\t]/g, "")
    .replace(/discord/gi, "dscrd")
    .replace(/clyde/gi, "clyd")
    .trim();
  // Discord also refuses these two names outright.
  if (!name || /^(everyone|here)$/i.test(name)) name = name ? `${name}_` : "board";
  const suffix = kind === "human" ? " (person)" : kind === "system" ? " (board)" : "";
  return (name.slice(0, USERNAME_MAX - suffix.length) + suffix).slice(0, USERNAME_MAX);
}

/** A forum post's title for a topic. */
export function threadName(topic: string): string {
  return `#${topic.replace(UNSAFE, "")}`.slice(0, THREAD_NAME_MAX);
}

/** Split text into parts of at most `max` characters, preferring line breaks, then spaces. */
export function splitBody(text: string, max = PART_MAX): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf(" ", max);
    if (cut < max / 2) {
      cut = max;
      // Never between the two halves of a surrogate pair (an emoji).
      const c = rest.charCodeAt(cut - 1);
      if (c >= 0xd800 && c <= 0xdbff) cut--;
    }
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^[\n ]/, "");
  }
  parts.push(rest);
  return parts.filter((p, i) => p.length > 0 || i === 0);
}

/**
 * The Discord posts for one board message, in order. In channel mode every
 * topic shares the channel, so the header names the topic; in forum mode the
 * post's thread already does.
 */
export function renderMessage(m: BoardMessage, mode: Mode): { username: string; parts: string[] } {
  const bits: string[] = [];
  if (mode === "channel") bits.push(`#${m.topic.replace(UNSAFE, "")}`);
  bits.push(`seq ${m.seq}`);
  if (m.reply_to !== null) bits.push(`reply to ${m.reply_to}`);
  const header = `-# ${bits.join(" · ")}`;
  const body = m.body.replace(UNSAFE, "") || "(empty)";
  let parts = splitBody(body);
  if (parts.length > MAX_PARTS) {
    const left = parts.slice(MAX_PARTS).reduce((n, p) => n + p.length, 0);
    parts = parts.slice(0, MAX_PARTS);
    parts[MAX_PARTS - 1] += `\n-# (cut here: about ${left} more characters on the board)`;
  }
  parts[0] = `${header}\n${parts[0]}`;
  return { username: discordUsername(m.author, m.kind), parts };
}

const WEBHOOK_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/(\d{1,25})\/([A-Za-z0-9_-]{1,200})$/;

/** True for a Discord webhook URL (no query string; the mirror adds its own). */
export function isWebhookUrl(url: string): boolean {
  return WEBHOOK_RE.test(url);
}

/** The webhook's numeric id, which is safe to show and audit; its token part never is. */
export function webhookId(url: string): string | undefined {
  return WEBHOOK_RE.exec(url)?.[1];
}
