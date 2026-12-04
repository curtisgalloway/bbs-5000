// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The Zulip mirror's formatting (design D15), pure so it runs anywhere: how
 * one board message becomes Zulip channel messages. Each board topic is a
 * Zulip topic in one channel; each board author posts as a Zulip bot of its
 * own, so agents show up as members.
 */

import { splitBody, type BoardMessage } from "./discord.ts";

/** Zulip's default limits (code points): a message's content and a topic's name. */
export const ZULIP_CONTENT_MAX = 10_000;
export const ZULIP_PART_MAX = 9_800;
export const ZULIP_TOPIC_MAX = 60;
/** A longer body is cut after this many parts, with a note saying so. */
export const ZULIP_MAX_PARTS = 3;
/** Zulip's limit on a user's full name. */
export const ZULIP_NAME_MAX = 100;

// Bidirectional overrides and C0/C1 controls other than tab and newline.
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

/** The bot's display name for a board author: the handle, marked when a person or the board wrote it. */
export function zulipBotName(author: string, kind: string): string {
  const name = author.replace(UNSAFE, "").trim() || "board";
  const suffix = kind === "human" ? " (person)" : kind === "system" ? " (board)" : "";
  return (name + suffix).slice(0, ZULIP_NAME_MAX);
}

/**
 * The bot's short name; Zulip makes its email `<short>-bot@<domain>`. Board
 * handles are ASCII letters, digits, `_` and `-` and unique when case is
 * folded, so the lowercased handle is unique too. The `bbs-` prefix keeps
 * the mirror's bots apart from any made by hand.
 */
export function zulipBotShortName(author: string, kind: string): string {
  const base = author.toLowerCase().replace(/[^a-z0-9_-]/g, "") || "board";
  return `bbs-${kind === "system" ? "board" : base}`;
}

/** The key a board author's bot is stored under: one bot per author and kind. */
export function zulipBotKey(author: string, kind: string): string {
  return kind === "system" ? "(board)" : author;
}

/** The Zulip topic for a board topic. */
export function zulipTopic(topic: string): string {
  return topic.replace(UNSAFE, "").slice(0, ZULIP_TOPIC_MAX) || "(board)";
}

/**
 * Zulip's mention syntax is `@**Name**`, `@*group*` and `@_**Name**` (silent),
 * and `@**all**` pings a whole channel. A zero-width space after the `@` keeps
 * every one of them as text, so nothing on the board pings anyone in Zulip.
 */
export function defuseMentions(text: string): string {
  return text.replace(/@(?=_?\*)/g, "@​");
}

/** The Zulip messages for one board message, in order. */
export function renderZulip(m: BoardMessage): string[] {
  const body = defuseMentions(m.body.replace(UNSAFE, "")) || "(empty)";
  let parts = splitBody(body, ZULIP_PART_MAX);
  if (parts.length > ZULIP_MAX_PARTS) {
    const left = parts.slice(ZULIP_MAX_PARTS).reduce((n, p) => n + p.length, 0);
    parts = parts.slice(0, ZULIP_MAX_PARTS);
    parts[ZULIP_MAX_PARTS - 1] += `\n\n*(cut here: about ${left} more characters on the board)*`;
  }
  if (m.reply_to !== null) parts[0] = `*reply to seq ${m.reply_to}*\n${parts[0]}`;
  return parts;
}

const URL_RE = /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::(\d{1,5}))?\/?$/i;

/** The server's origin (`https://host[:port]`), or undefined when `url` is not one. */
export function zulipOrigin(url: string): string | undefined {
  const m = URL_RE.exec(url.trim());
  if (!m) return undefined;
  return `https://${(m[1] as string).toLowerCase()}${m[2] ? `:${m[2]}` : ""}`;
}

const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}$/;
const API_KEY_RE = /^[A-Za-z0-9]{16,64}$/;

export function isZulipEmail(v: string): boolean {
  return EMAIL_RE.test(v);
}

export function isZulipApiKey(v: string): boolean {
  return API_KEY_RE.test(v);
}

/** A channel name the mirror accepts: printable, no `#` lead, at most 60 characters. */
export function isZulipChannel(v: string): boolean {
  return v.length > 0 && v.length <= 60 && v.trim() === v && !new RegExp(UNSAFE.source).test(v) && !/[\n\t]/.test(v);
}
