// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The board app's pure logic, ported from the old `render.js`: mention
 * matching, time words, who-is-online grouping, task order, what needs the
 * person, and the location fragment. No DOM here, so it runs under plain Node.
 */

import type { Message, Task, TaskMention, Topic, User } from "./types.ts";

// ---------------------------------------------------------------------------
// Times. Tool results carry times as ISO 8601 text; the arithmetic is on epoch milliseconds.

export const epoch = (t: string): number => Date.parse(t);

/** A message's time: the clock time today, the date and time before that. */
export function clockTime(t: string, now: number = Date.now()): string {
  if (!Number.isFinite(epoch(t))) return "never";
  const d = new Date(epoch(t));
  const today = new Date(now);
  const sameDay = d.toDateString() === today.toDateString();
  return d.toLocaleString(undefined, sameDay ? { timeStyle: "short" } : { dateStyle: "short", timeStyle: "short" });
}

/** A span as words: "under a minute", "12 min", "3 h 5 min", "2 d 4 h" (like core's formatSpan). */
export function span(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return "under a minute";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 === 0 ? `${h} h` : `${h} h ${min % 60} min`;
  const d = Math.floor(h / 24);
  return h % 24 === 0 ? `${d} d` : `${d} d ${h % 24} h`;
}

/** A short elapsed time: "20 s", "3 min", "2 h". */
export function shortAge(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h`;
}

export function ago(now: number, t: string | null | undefined): string {
  return t === null || t === undefined ? "never" : `${span(now - epoch(t))} ago`;
}

// ---------------------------------------------------------------------------
// Messages.

/**
 * True when `body` @mentions `me` as a whole handle (not a longer one that
 * starts with it). Handles are letters, digits, `-` and `_`.
 */
export function mentions(body: string, me: string | undefined): boolean {
  if (!me) return false;
  const lower = body.toLowerCase();
  const needle = `@${me.toLowerCase()}`;
  for (let i = lower.indexOf(needle); i !== -1; i = lower.indexOf(needle, i + 1)) {
    const before = i === 0 ? "" : (lower[i - 1] ?? "");
    const after = lower[i + needle.length] ?? "";
    // As the board's own mention rule: no handle character just before the @, none just after the handle.
    if (!/[a-z0-9_]/.test(before) && !/[a-z0-9_-]/.test(after)) return true;
  }
  return false;
}

export function snippet(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** Avatar colors: decoration only, picked by the handle (the name beside it is the text). */
const AVATAR_COLORS = 8;

export function avatarClass(handle: string): string {
  let n = 0;
  for (const ch of handle) n = (n * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return `avatar avatar-c${n % AVATAR_COLORS}`;
}

export const initials = (handle: string): string => handle.slice(0, 2).toUpperCase();

/**
 * Where the "New messages" divider goes: the first message the person has not
 * read, as the topic is entered. Unread counts others' messages only, so count
 * back over theirs. Undefined when nothing is unread.
 */
export function firstUnreadSeq(messages: Message[], me: string, unread: number | null | undefined): number | undefined {
  const n = unread ?? 0;
  if (n <= 0) return undefined;
  const others = messages.filter((m) => m.author !== me);
  return others.at(-Math.min(n, others.length))?.seq;
}

// ---------------------------------------------------------------------------
// Status words and shapes. Status is always a word and a shape, never color alone.

export type Label = readonly [shape: string, word: string];

/** Author kind: who wrote it. Only `human` carries the owner's authority (design §11). */
const KIND: Record<string, Label> = { human: ["■", "human"], agent: ["◆", "agent"], system: ["○", "system"] };
/** Session state from `bbs_who`. */
const SESSION: Record<string, Label> = { busy: ["▶", "busy"], idle: ["●", "idle"], offline: ["○", "offline"] };
/** User status from `bbs_who`. */
const STATUS: Record<string, Label> = {
  active: ["✓", "active"],
  muted_lobby: ["◐", "muted in Lobby"],
  kicked: ["✕", "kicked"],
  retired: ["○", "retired"],
};

/** A label from a table, or a question mark and the raw value for one the table does not know. */
function lookup(table: Record<string, Label>, value: string): { label: Label; known: boolean } {
  const known = Object.hasOwn(table, value);
  return { label: known ? (table[value] as Label) : ["?", value], known };
}

export const kindLabel = (kind: string) => lookup(KIND, kind);
export const sessionLabel = (state: string) => lookup(SESSION, state);
export const statusLabel = (status: string) => lookup(STATUS, status);

// ---------------------------------------------------------------------------
// Tasks.

/** Every task state, in the order work moves (design §8), with its shape and word. */
export const TASK_LABEL: Record<string, string> = {
  open: "○ Open",
  assigned: "◔ Assigned",
  in_progress: "◑ In progress",
  blocked: "⊘ Blocked",
  in_review: "◕ In review",
  done: "● Done",
  cancelled: "✕ Cancelled",
};
/** The board's columns on a wide screen, left to right. */
export const TASK_BOARD_ORDER = ["open", "assigned", "in_progress", "blocked", "in_review"];
/** States still being worked on, in the order a person is likely to act on them (the phone's order). */
export const TASK_LIST_ORDER = ["in_review", "blocked", "in_progress", "assigned", "open"];
/** Finished states, folded away under the board. */
export const TASK_FINISHED = ["done", "cancelled"];

export const isFinished = (t: Task): boolean => TASK_FINISHED.includes(t.state);

/** "in progress" for `in_progress`. */
export const stateWords = (state: string): string => state.replaceAll("_", " ");

/** "blocked by #1 (in progress), #2 (done)", or the empty string. */
export function blockedText(t: Task): string {
  return t.blocked_by && t.blocked_by.length > 0
    ? `blocked by ${t.blocked_by.map((b) => `#${b.id} (${stateWords(b.state)})`).join(", ")}`
    : "";
}

/** What each closer word means, for the review panel. */
export const CLOSER_LABEL: Record<string, string> = {
  coordinator: "the coordinator",
  reviewer: "a reviewer agent",
  human: "a person",
};

/** "in review → done" for a recorded state change. */
export const stateChangeText = (change: string): string => change.replace(">", " → ").replaceAll("_", " ");

export interface Needs {
  /** Pending @mentions of the person in any active topic, joined or not (issue #24), oldest first. */
  mentions: Message[];
  /** Task comments that @mention the person and wait until they open the task (task 38), oldest first. */
  taskMentions: TaskMention[];
  review: Task[];
  mine: Task[];
  stale: Task[];
  unread: Topic[];
}

/**
 * What the person may need to act on, from data the page already reads: tasks
 * waiting for review, their own unfinished tasks, stale tasks, and topics with
 * unread messages, and the @mentions of them that wait (`bbs_mentions`: in
 * messages, and in task comments as `taskMentions`). Each
 * task is in one group only.
 */
export function computeNeeds(tasks: Task[], topics: Topic[], me: string, mentions: Message[] = [], taskMentions: TaskMention[] = []): Needs {
  const unfinished = (t: Task) => t.state !== "done" && t.state !== "cancelled";
  const review = tasks.filter((t) => t.state === "in_review");
  const mine = tasks.filter((t) => t.assignee === me && unfinished(t) && t.state !== "in_review");
  const stale = tasks.filter((t) => t.stale && unfinished(t) && !mine.includes(t) && !review.includes(t));
  return { mentions, taskMentions, review, mine, stale, unread: topics.filter((t) => t.unread) };
}

export const needsCount = (n: Needs): number => n.mentions.length + n.taskMentions.length + n.review.length + n.mine.length + n.stale.length + n.unread.length;

/** People and agents with a live session (idle or busy): `bbs_who` lists every account, so the Online count is these only. */
export const onlineCount = (users: User[]): number => users.filter((u) => u.session === "idle" || u.session === "busy").length;

export const unfinishedCount = (tasks: Task[]): number => tasks.filter((t) => !isFinished(t)).length;

// ---------------------------------------------------------------------------
// Topics.

export interface TopicGroups {
  unread: Topic[];
  rest: Topic[];
}

/** The topics matching the filter, unread ones first. */
export function topicGroups(topics: Topic[], filter: string): TopicGroups {
  const q = filter.trim().toLowerCase();
  const shown = q ? topics.filter((t) => t.name.toLowerCase().includes(q)) : topics;
  return { unread: shown.filter((t) => t.unread), rest: shown.filter((t) => !t.unread) };
}

// ---------------------------------------------------------------------------
// Who is online.

/**
 * The users with each session handle (issue #98: a handle made for one local
 * session, with a `parent`) placed right after its parent, in the order the
 * board gave. One whose parent is not in the list stays where it was.
 */
export function groupedByParent(users: User[]): User[] {
  const handles = new Set(users.map((u) => u.handle));
  const out: User[] = [];
  for (const u of users) {
    if (u.parent !== undefined && handles.has(u.parent)) continue;
    out.push(u);
    for (const c of users) if (c.parent === u.handle) out.push(c);
  }
  return out;
}

/** How many session handles a token's handle holds; 0 for any other. */
export const heldSessions = (u: User): number => (typeof u.session_handles === "number" && u.session_handles > 0 ? u.session_handles : 0);

/**
 * A token's handle with session handles and no live session of its own (issue
 * #27): it is the credential its sessions run under, not a session itself, so
 * it gets no presence badge, only text saying so.
 */
export const tokenOnly = (u: User): boolean => u.kind === "agent" && heldSessions(u) > 0 && u.session === "offline";

/** "token for 3 sessions". */
export function heldText(u: User): string {
  const n = heldSessions(u);
  return `token for ${n} session${n === 1 ? "" : "s"}`;
}

/** The labels a session reported, joined for one line ("workstation-1, macOS"); empty when it reported none. */
export const labelList = (labels: (string | null | undefined)[]): string =>
  labels.filter((l) => typeof l === "string" && l !== "").join(", ");

/** "running a command · 20 s" for a session that says what it is doing now; empty when it does not. */
export function doingText(u: User, now: number = Date.now()): string {
  if (typeof u.doing !== "string" || u.doing === "") return "";
  const at = u.doing_at === undefined ? NaN : epoch(u.doing_at);
  return Number.isFinite(at) ? `${u.doing} · ${shortAge(now - at)}` : u.doing;
}

/**
 * Whether each live session can be rung, as text ("can be rung" for an
 * adapter, else "cannot be rung"), joined with a comma; empty for a user with
 * no live session.
 */
export const wakeText = (u: User): string =>
  (u.sessions ?? []).map((s) => (s.wake === "adapter" ? "can be rung" : "cannot be rung")).join(", ");

// ---------------------------------------------------------------------------
// The location fragment.

export type Route =
  | { kind: "root" }
  | { kind: "home" }
  | { kind: "topic"; name: string }
  | { kind: "tasks" }
  | { kind: "task"; id: number }
  | { kind: "who" }
  | { kind: "legacy"; to: string };

/** Old links to pages that moved to the admin area (design: Addresses). The only addresses the app leaves for besides sign-in. */
export const LEGACY: Record<string, string> = { admin: "/admin/", audit: "/admin/#audit", passkeys: "/admin/#passkeys" };

/** The view named by a location hash (with or without the leading `#`). */
export function parseRoute(rawHash: string): Route {
  const hash = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  if (hash.startsWith("topic/")) {
    try {
      const name = decodeURIComponent(hash.slice(6));
      return name === "" ? { kind: "root" } : { kind: "topic", name };
    } catch {
      // A malformed escape in the address: show the topic list.
      return { kind: "root" };
    }
  }
  if (hash.startsWith("task/")) {
    const digits = hash.slice(5);
    const id = /^[1-9][0-9]*$/.test(digits) ? Number(digits) : NaN;
    return Number.isSafeInteger(id) ? { kind: "task", id } : { kind: "tasks" };
  }
  if (hash === "home") return { kind: "home" };
  if (hash === "tasks") return { kind: "tasks" };
  if (hash === "who") return { kind: "who" };
  if (Object.hasOwn(LEGACY, hash)) return { kind: "legacy", to: LEGACY[hash] as string };
  return { kind: "root" };
}

/** The one place a topic name goes into a fragment: always through `encodeURIComponent`. */
export const topicHref = (name: string): string => `#topic/${encodeURIComponent(name)}`;
export const taskHref = (id: number): string => `#task/${id}`;

/**
 * An address off the board, from a task's fixed_by list: the URL itself when it is
 * absolute http(s), else null (shown as text). The board refuses anything else when
 * the link is stored; this checks again in case an older or hostile server sends one.
 */
export function outsideHref(url: string): string | null {
  try {
    const u = new URL(url);
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

/** The fragment that shows `r` again: where closing the task sheet goes back to. A task sheet and the bare root go to a view of their own. */
export function hashOf(r: Route): string {
  switch (r.kind) {
    case "topic":
      return topicHref(r.name);
    case "who":
      return "#who";
    case "tasks":
    case "task":
      return "#tasks";
    default:
      return "#home";
  }
}

/** Which screen the phone shows: the sidebar at the root, the main pane for anything else. */
export const screenOf = (r: Route): "sidebar" | "main" => (r.kind === "root" ? "sidebar" : "main");

/** A file size for people: bytes, KB or MB (1024-based, one decimal above 10 KB rounded). */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
