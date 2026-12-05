// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0
// @ts-check

/**
 * Rendering for the web view (design §12). Pure functions from board data to
 * DOM nodes, given the document to build with, so the unit tests can run
 * them against a small fake document.
 *
 * Every piece of user text (message bodies, handles, roles, topic names and
 * descriptions, task titles, audit details) goes into the page only as a
 * text node or an attribute value set with `setAttribute`. Nothing here, or
 * anywhere in the web view, parses HTML from a string: no `innerHTML`,
 * `outerHTML`, `insertAdjacentHTML` or `document.write` (a unit test scans
 * for them).
 *
 * Status is always a text label with a shape glyph; color is never the only
 * signal (red-green safe). Nothing makes a sound.
 */

/** @typedef {Pick<Document, "createElement" | "createTextNode">} Doc */
/** @typedef {string | number | Node | null | undefined | false} Child */

/**
 * Build an element. `attrs` values are set with `setAttribute` (never parsed
 * as HTML); children that are strings or numbers become text nodes.
 * @param {Doc} doc
 * @param {string} tag
 * @param {Record<string, string | undefined>} [attrs]
 * @param {Child[]} [children]
 * @returns {HTMLElement}
 */
export function h(doc, tag, attrs = {}, children = []) {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) el.setAttribute(k, v);
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(typeof c === "string" || typeof c === "number" ? doc.createTextNode(String(c)) : c);
  }
  return el;
}

/**
 * A status label: a shape glyph (hidden from screen readers) and the word.
 * @param {Doc} doc
 * @param {string} shape
 * @param {string} label
 * @param {string} cls
 */
function badge(doc, shape, label, cls) {
  return h(doc, "span", { class: `badge ${cls}` }, [
    h(doc, "span", { class: "shape", "aria-hidden": "true" }, [shape]),
    ` ${label}`,
  ]);
}

/** Author kind: who wrote it. Only `human` carries the owner's authority (design §11). */
const KIND = /** @type {const} */ ({
  human: ["■", "human"],
  agent: ["◆", "agent"],
  system: ["○", "system"],
});

/**
 * @param {Doc} doc
 * @param {string} kind
 */
export function kindBadge(doc, kind) {
  const [shape, label] = Object.hasOwn(KIND, kind) ? KIND[/** @type {keyof typeof KIND} */ (kind)] : ["?", kind];
  return badge(doc, shape, label, `kind-${Object.hasOwn(KIND, kind) ? kind : "other"}`);
}

/** Session state from `bbs_who`. */
const SESSION = { busy: ["▶", "busy"], idle: ["●", "idle"], offline: ["○", "offline"] };
/** User status from `bbs_who`. */
const STATUS = { active: ["✓", "active"], muted_lobby: ["◐", "muted in Lobby"], kicked: ["✕", "kicked"], retired: ["○", "retired"] };
/** Audit result. */
const RESULT = { ok: ["✓", "ok"], denied: ["✕", "denied"], error: ["!", "error"] };

/**
 * @param {Doc} doc
 * @param {Record<string, string[]>} table
 * @param {string} value
 * @param {string} prefix
 */
function lookupBadge(doc, table, value, prefix) {
  const known = Object.hasOwn(table, value);
  const [shape, label] = known ? /** @type {string[]} */ (table[value]) : ["?", value];
  return badge(doc, shape ?? "?", label ?? value, `${prefix}-${known ? value : "other"}`);
}

/** @param {Doc} doc @param {string} state */
export const sessionBadge = (doc, state) => lookupBadge(doc, SESSION, state, "session");
/** @param {Doc} doc @param {string} status */
export const statusBadge = (doc, status) => lookupBadge(doc, STATUS, status, "status");
/** @param {Doc} doc @param {string} result */
export const resultBadge = (doc, result) => lookupBadge(doc, RESULT, result, "result");

/** Tool results carry times as ISO 8601 text; the arithmetic is on epoch milliseconds. @param {string} t */
export const epoch = (t) => Date.parse(t);

/** @param {string | null | undefined} t */
export function formatTime(t) {
  if (t === null || t === undefined || !Number.isFinite(epoch(t))) return "never";
  const d = new Date(epoch(t));
  return d.toLocaleString(undefined, { dateStyle: "short", timeStyle: "medium" });
}

/**
 * @typedef {{ name: string, description: string, state: string, unread: number | null,
 *   messages: number, level: string }} Topic
 */

/**
 * The topic list, laid out like a chat app's channel list: one row per topic,
 * `# name`, grouped under collapsible headings (topics with unread messages
 * first, then the rest). An unread topic is bold, with a dot and its count in
 * words (never the dot alone); the open topic is highlighted and marked
 * `aria-current`. Each row links to `#topic/<name>`.
 * @param {Doc} doc
 * @param {Topic[]} topics
 * @param {string | undefined} current
 */
export function topicList(doc, topics, current) {
  /** @param {Topic} t */
  const row = (t) =>
    h(doc, "li", { class: t.unread ? "has-unread" : undefined }, [
      h(
        doc,
        "a",
        {
          class: "topic-row",
          href: `#topic/${encodeURIComponent(t.name)}`,
          "aria-current": t.name === current ? "page" : undefined,
          title: t.description || undefined,
        },
        [
          h(doc, "span", { class: "hash", "aria-hidden": "true" }, ["#"]),
          h(doc, "span", { class: "name" }, [t.name]),
          t.unread ? h(doc, "span", { class: "unread" }, [h(doc, "span", { class: "dot", "aria-hidden": "true" }, ["●"]), ` ${t.unread} unread`]) : null,
          t.state !== "active" ? h(doc, "span", { class: "state" }, [` (${t.state})`]) : null,
        ],
      ),
    ]);
  const unread = topics.filter((t) => t.unread);
  const rest = topics.filter((t) => !t.unread);
  /** @param {string} key @param {string} title @param {Topic[]} list */
  const group = (key, title, list) =>
    list.length === 0
      ? null
      : h(doc, "details", { class: "topic-group", "data-group": key, open: "" }, [
          h(doc, "summary", {}, [title]),
          h(doc, "ul", {}, list.map(row)),
        ]);
  if (topics.length === 0) return h(doc, "div", { class: "topic-list" }, [h(doc, "p", { class: "empty" }, ["No topics match."])]);
  return h(doc, "div", { class: "topic-list" }, [group("unread", "Unread", unread), group("all", unread.length > 0 ? "Other topics" : "Topics", rest)]);
}

/**
 * The Home view ("Needs you"): what a person may need to act on, from data the
 * page already reads. Tasks waiting for review, the person's own unfinished
 * tasks, stale tasks, and topics with unread messages, each a link to its page.
 * Empty groups are left out; with nothing at all it says so in words.
 * @param {Doc} doc
 * @param {{ tasks: Task[], topics: Topic[], me: string }} data
 */
export function homeView(doc, { tasks, topics, me }) {
  const unfinished = (/** @type {Task} */ t) => t.state !== "done" && t.state !== "cancelled";
  const review = tasks.filter((t) => t.state === "in_review");
  const mine = tasks.filter((t) => t.assignee === me && unfinished(t) && t.state !== "in_review");
  const stale = tasks.filter((t) => t.stale && unfinished(t) && !mine.includes(t) && !review.includes(t));
  const unread = topics.filter((t) => t.unread);
  /** @param {string} key @param {string} title @param {Node[]} items */
  const group = (key, title, items) =>
    items.length === 0
      ? null
      : h(doc, "section", { class: `home-group home-${key}`, "aria-label": title }, [
          h(doc, "h3", {}, [`${title} (${items.length})`]),
          h(doc, "ul", {}, items),
        ]);
  const groups = [
    group("review", "◕ Waiting for review", review.map((t) => taskCard(doc, t))),
    group("mine", "◑ Your tasks", mine.map((t) => taskCard(doc, t))),
    group("stale", "⚠ Stale tasks", stale.map((t) => taskCard(doc, t))),
    group(
      "unread",
      "● Unread topics",
      unread.map((t) =>
        h(doc, "li", { class: "task" }, [
          h(doc, "a", { href: `#topic/${encodeURIComponent(t.name)}` }, [`#${t.name}`]),
          h(doc, "span", { class: "unread" }, [` ${t.unread} unread`]),
        ]),
      ),
    ),
  ].filter((g) => g !== null);
  if (groups.length === 0) return h(doc, "p", { class: "empty all-clear" }, ["✓ Nothing needs you right now."]);
  return h(doc, "div", { class: "home" }, groups);
}

/**
 * @typedef {{ author: string, kind: string, via: string, topic: string, seq: number,
 *   created_at: string, reply_to: number | null, is_system: boolean, body: string }} Message
 */

/** Avatar colors: decoration only, picked by the handle (the name beside it is the text). */
const AVATAR_COLORS = 8;

/** @param {string} handle */
function avatarClass(handle) {
  let n = 0;
  for (const ch of handle) n = (n * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return `avatar avatar-c${n % AVATAR_COLORS}`;
}

/**
 * True when `body` @mentions `me` as a whole handle (not a longer one that
 * starts with it). Handles are letters, digits, `-` and `_`.
 * @param {string} body
 * @param {string | undefined} me
 */
export function mentions(body, me) {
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

/** @param {string} text @param {number} max */
function snippet(text, max) {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/**
 * One message, laid out like a chat app: an avatar with the author's
 * initials, the author in bold, the kind badge (only `human` carries the
 * owner's authority), how it arrived and when, then the body as text. A reply
 * shows a one-line quote of the message it answers when that message is
 * loaded, else "reply to #N". A message that @mentions the reader is marked
 * with a tint, an edge and the words "mentions you".
 * @param {Doc} doc
 * @param {Message} m
 * @param {{ me?: string | undefined, quoted?: Message | undefined, canReply?: boolean | undefined }} [opts]
 */
export function messageItem(doc, m, opts = {}) {
  const mine = !m.is_system && mentions(m.body, opts.me);
  const cls = ["message", m.is_system ? "system" : null, mine ? "mentions-me" : null].filter(Boolean).join(" ");
  const q = opts.quoted;
  return h(doc, "li", { class: cls, "data-seq": String(m.seq) }, [
    q
      ? h(doc, "div", { class: "reply-quote" }, [
          h(doc, "span", { class: "reply-mark", "aria-hidden": "true" }, ["↱ "]),
          h(doc, "strong", {}, [`@${q.author}`]),
          ` ${snippet(q.body, 90)}`,
        ])
      : null,
    m.is_system ? null : h(doc, "span", { class: avatarClass(m.author), "aria-hidden": "true" }, [m.author.slice(0, 2).toUpperCase()]),
    h(doc, "div", { class: "meta" }, [
      h(doc, "strong", { class: "author" }, [m.author]),
      " ",
      kindBadge(doc, m.kind),
      h(doc, "span", { class: "via" }, [` via ${m.via}`]),
      h(doc, "span", { class: "time" }, [` · ${formatTime(m.created_at)} · #${m.seq}`]),
      m.reply_to !== null && !q ? h(doc, "span", { class: "reply" }, [` · reply to #${m.reply_to}`]) : null,
      mine ? h(doc, "span", { class: "mention-flag" }, [" · @ mentions you"]) : null,
      opts.canReply && !m.is_system
        ? h(doc, "button", { type: "button", class: "reply-button", "data-reply-seq": String(m.seq), "aria-label": `Reply to message ${m.seq}` }, ["↩ Reply"])
        : null,
    ]),
    h(doc, "div", { class: "body" }, [m.body]),
  ]);
}

/**
 * The messages of a topic. With `firstUnread`, a "New messages" divider goes
 * before the first message at or after that sequence number.
 * @param {Doc} doc
 * @param {Message[]} messages
 * @param {{ me?: string | undefined, firstUnread?: number | undefined, canReply?: boolean | undefined }} [opts]
 */
export function messageList(doc, messages, opts = {}) {
  if (messages.length === 0) return h(doc, "p", { class: "empty" }, ["No messages yet."]);
  const bySeq = new Map(messages.map((m) => [m.seq, m]));
  /** @type {Node[]} */
  const items = [];
  let divided = false;
  for (const m of messages) {
    if (!divided && opts.firstUnread !== undefined && m.seq >= opts.firstUnread) {
      items.push(h(doc, "li", { class: "new-divider", role: "separator" }, [h(doc, "span", {}, ["New messages"])]));
      divided = true;
    }
    items.push(messageItem(doc, m, { me: opts.me, canReply: opts.canReply, quoted: m.reply_to !== null ? bySeq.get(m.reply_to) : undefined }));
  }
  return h(doc, "ol", { class: "messages" }, items);
}

/** Board columns, in the order work moves (design §8). */
export const TASK_COLUMNS = ["open", "assigned", "in_progress", "blocked", "in_review", "done", "cancelled"];
const COLUMN_LABEL = /** @type {Record<string, string>} */ ({
  open: "○ Open",
  assigned: "◔ Assigned",
  in_progress: "◑ In progress",
  blocked: "⊘ Blocked",
  in_review: "◕ In review",
  done: "● Done",
  cancelled: "✕ Cancelled",
});

/**
 * @typedef {{ id: number, topic: string, title: string, state: string, stale: boolean,
 *   assignee: string | null, blocked_by: { id: number, state: string }[] }} Task
 */

/**
 * @param {Doc} doc
 * @param {Task} t
 */
function taskCard(doc, t) {
  return h(doc, "li", { class: `task${t.stale ? " stale" : ""}`, "data-task": String(t.id) }, [
    h(doc, "div", { class: "title" }, [taskLink(doc, t)]),
    h(doc, "div", { class: "meta" }, [
      `#${t.topic}`,
      ` · ${t.assignee ? `assignee ${t.assignee}` : "unassigned"}`,
      t.blocked_by && t.blocked_by.length > 0
        ? ` · blocked by ${t.blocked_by.map((b) => `#${b.id} (${b.state.replace("_", " ")})`).join(", ")}`
        : null,
    ]),
    t.stale ? badge(doc, "⚠", "stale (lease ran out)", "stale-flag") : null,
  ]);
}

/**
 * The task board: one column per state, each headed by its shape and name
 * and a count.
 * @param {Doc} doc
 * @param {Task[]} tasks
 */
export function taskBoard(doc, tasks) {
  return h(
    doc,
    "div",
    { class: "task-board" },
    TASK_COLUMNS.map((state) => {
      const inCol = tasks.filter((t) => t.state === state);
      return h(doc, "section", { class: `column column-${state}`, "aria-label": state.replace("_", " ") }, [
        h(doc, "h3", {}, [`${COLUMN_LABEL[state] ?? state} (${inCol.length})`]),
        h(doc, "ul", {}, inCol.map((t) => taskCard(doc, t))),
      ]);
    }),
  );
}

/**
 * A link to a task's own page (`#task/<id>`), its text the id and title.
 * @param {Doc} doc
 * @param {{ id: number, title: string }} t
 */
function taskLink(doc, t) {
  return h(doc, "a", { href: `#task/${t.id}` }, [`#${t.id} `, t.title]);
}

/** States still being worked on, in the order a person is likely to act on them. */
export const TASK_LIST_ORDER = ["in_review", "blocked", "in_progress", "assigned", "open"];
/** Finished states, folded away under the list. */
const TASK_FINISHED = ["done", "cancelled"];

/**
 * The task list for a narrow screen: one section per state, the states that
 * may need a person first (in review, then blocked), finished ones folded
 * into a closed `details`. Empty states are left out. Each task links to its
 * page. Within a state the board's order (most recently changed first) holds.
 * @param {Doc} doc
 * @param {Task[]} tasks
 */
export function taskList(doc, tasks) {
  if (tasks.length === 0) return h(doc, "p", { class: "empty" }, ["No tasks yet."]);
  /** @param {string} state */
  const group = (state) => {
    const inState = tasks.filter((t) => t.state === state);
    if (inState.length === 0) return null;
    return h(doc, "section", { class: `task-group group-${state}`, "aria-label": state.replace("_", " ") }, [
      h(doc, "h3", {}, [`${COLUMN_LABEL[state] ?? state} (${inState.length})`]),
      h(doc, "ul", {}, inState.map((t) => taskCard(doc, t))),
    ]);
  };
  const finished = tasks.filter((t) => TASK_FINISHED.includes(t.state));
  return h(doc, "div", { class: "task-list" }, [
    ...TASK_LIST_ORDER.map(group),
    finished.length > 0
      ? h(doc, "details", { class: "task-finished" }, [
          h(doc, "summary", {}, [`Finished (${finished.length})`]),
          ...TASK_FINISHED.map(group),
        ])
      : null,
  ]);
}

/**
 * @typedef {Task & { description: string | null, created_by: string, created_at: string,
 *   updated_at: string, blocks?: number[],
 *   comments?: { id: number, author: string, kind: string, state_change: string | null,
 *     created_at: string, body: string }[],
 *   review?: { closers: string[], prompt: string } }} TaskDetail
 */

/** What each closer word means, for the review panel. */
const CLOSER_LABEL = /** @type {Record<string, string>} */ ({
  coordinator: "the coordinator",
  reviewer: "a reviewer agent",
  human: "a person",
});

/**
 * One task's page: its state, who holds it, what blocks it and what it
 * blocks, its description, the comment log (state changes included), and,
 * for a person, the actions a person may take on it. The buttons carry
 * `data-task-action` and the page wires them; the board still judges every
 * action (a refusal shows as an error).
 * @param {Doc} doc
 * @param {TaskDetail} t
 */
export function taskDetail(doc, t) {
  const stateLabel = COLUMN_LABEL[t.state] ?? t.state;
  const comments = t.comments ?? [];
  const blocks = t.blocks ?? [];
  /** @param {string} action @param {string} label */
  const button = (action, label) =>
    h(doc, "button", { type: "button", "data-task-action": action, "data-task": String(t.id) }, [label]);
  const actions = [];
  if (t.state === "in_review") {
    actions.push(button("done", "Approve: mark done"), button("in_progress", "Send back for rework"));
  }
  return h(doc, "article", { class: `task-detail${t.stale ? " stale" : ""}`, "data-task": String(t.id) }, [
    h(doc, "h2", { class: "task-title" }, [`#${t.id} `, t.title]),
    h(doc, "dl", { class: "task-facts" }, [
      h(doc, "dt", {}, ["State"]),
      h(doc, "dd", {}, [stateLabel, t.stale ? " " : null, t.stale ? badge(doc, "⚠", "stale (lease ran out)", "stale-flag") : null]),
      h(doc, "dt", {}, ["Topic"]),
      h(doc, "dd", {}, [h(doc, "a", { href: `#topic/${encodeURIComponent(t.topic)}` }, [`#${t.topic}`])]),
      h(doc, "dt", {}, ["Assignee"]),
      h(doc, "dd", {}, [t.assignee ?? "unassigned"]),
      h(doc, "dt", {}, ["Created"]),
      h(doc, "dd", {}, [`by ${t.created_by} · ${formatTime(t.created_at)}`]),
      t.blocked_by.length > 0 ? h(doc, "dt", {}, ["Blocked by"]) : null,
      t.blocked_by.length > 0
        ? h(doc, "dd", {}, t.blocked_by.flatMap((b, i) => [
            i > 0 ? ", " : null,
            h(doc, "a", { href: `#task/${b.id}` }, [`#${b.id}`]),
            ` (${b.state.replace("_", " ")})`,
          ]))
        : null,
      blocks.length > 0 ? h(doc, "dt", {}, ["Blocks"]) : null,
      blocks.length > 0
        ? h(doc, "dd", {}, blocks.flatMap((id, i) => [i > 0 ? ", " : null, h(doc, "a", { href: `#task/${id}` }, [`#${id}`])]))
        : null,
    ]),
    t.description ? h(doc, "div", { class: "body task-description" }, [t.description]) : null,
    t.review
      ? h(doc, "section", { class: "task-review", "aria-label": "Review" }, [
          h(doc, "h3", {}, ["Waiting for review"]),
          h(doc, "p", { class: "note" }, [
            `Who may close it: ${t.review.closers.map((c) => CLOSER_LABEL[c] ?? c).join(", ")}.`,
          ]),
        ])
      : null,
    actions.length > 0 ? h(doc, "div", { class: "task-actions" }, actions) : null,
    h(doc, "h3", {}, [`Comments (${comments.length})`]),
    comments.length === 0
      ? h(doc, "p", { class: "empty" }, ["No comments yet."])
      : h(
          doc,
          "ol",
          { class: "messages task-comments" },
          comments.map((c) =>
            h(doc, "li", { class: `message${c.state_change ? " state-change" : ""}`, "data-comment": String(c.id) }, [
              h(doc, "div", { class: "meta" }, [
                kindBadge(doc, c.kind),
                " ",
                h(doc, "strong", { class: "author" }, [c.author]),
                h(doc, "span", { class: "time" }, [` · ${formatTime(c.created_at)}`]),
                c.state_change ? h(doc, "span", { class: "state-change" }, [` · ${c.state_change.replace(">", " → ").replaceAll("_", " ")}`]) : null,
              ]),
              c.body ? h(doc, "div", { class: "body" }, [c.body]) : null,
            ]),
          ),
        ),
  ]);
}

/**
 * @typedef {{ handle: string, kind: string, role: string, status: string, session: string,
 *   coordinator: boolean, admin: boolean, last_seen: string | null, harness: string | null,
 *   machine?: string | null, os?: string | null, model?: string | null,
 *   parent?: string, session_handles?: number, sessions?: { wake: string }[] }} User
 */

/**
 * The labels a session reported, joined for one cell ("workstation-1, macOS");
 * the empty string when it reported none.
 * @param {(string | null | undefined)[]} labels
 */
function labelList(labels) {
  return labels.filter((l) => typeof l === "string" && l !== "").join(", ");
}

/**
 * Whether each live session can be rung, as text ("can be rung" for an adapter,
 * else "cannot be rung"), one entry per session joined with a comma; the empty
 * string for a user with no live session.
 * @param {User} u
 */
function wakeText(u) {
  return (u.sessions ?? []).map((s) => (s.wake === "adapter" ? "can be rung" : "cannot be rung")).join(", ");
}

/**
 * The users with each session handle (issue #98: a handle made for one local
 * session, with a `parent`) placed right after its parent, in the order the
 * board gave. One whose parent is not in the list stays where it was.
 * @param {User[]} users
 * @returns {User[]}
 */
export function groupedByParent(users) {
  const handles = new Set(users.map((u) => u.handle));
  const out = [];
  for (const u of users) {
    if (u.parent !== undefined && handles.has(u.parent)) continue;
    out.push(u);
    for (const c of users) if (c.parent === u.handle) out.push(c);
  }
  return out;
}

/**
 * The handle cell: the handle, and for a session handle the handle it belongs
 * to, as text ("alice-ab2c, a session of alice").
 * @param {User} u
 */
function handleText(u) {
  return u.parent === undefined ? u.handle : `${u.handle}, a session of ${u.parent}`;
}

/** How many session handles a token's handle holds; 0 for any other. @param {User} u */
const heldSessions = (u) => (typeof u.session_handles === "number" && u.session_handles > 0 ? u.session_handles : 0);

/**
 * A token's handle with session handles and no live session of its own (issue
 * #27): it is the credential its sessions run under, not a session itself, so
 * it gets no presence badge, only text saying so ("token for 3 sessions").
 * @param {User} u
 */
const tokenOnly = (u) => u.kind === "agent" && heldSessions(u) > 0 && u.session === "offline";

/**
 * The session cell for an agent: its own session state, and for a token's
 * handle how many sessions run under its token, as text.
 * @param {Doc} doc
 * @param {User} u
 */
function agentSessionCell(doc, u) {
  const n = heldSessions(u);
  const held = `token for ${n} session${n === 1 ? "" : "s"}`;
  if (tokenOnly(u)) return h(doc, "span", { class: "token-holder" }, [held]);
  if (n === 0) return sessionBadge(doc, u.session);
  return h(doc, "span", {}, [sessionBadge(doc, u.session), ` (own session); ${held}`]);
}

/**
 * Who is online: session state and account status, both as text and shape.
 * Session handles are listed under their parent, indented; a parent with no
 * live session of its own reads as the token they run under (issue #27).
 * @param {Doc} doc
 * @param {User[]} users
 */
export function whoTable(doc, users) {
  const head = ["Handle", "Kind", "Session or presence", "Wake", "Status", "Flags", "Role", "Harness and model", "Machine and OS", "Last seen"];
  return h(doc, "table", { class: "who" }, [
    h(doc, "thead", {}, [h(doc, "tr", {}, head.map((c) => h(doc, "th", { scope: "col" }, [c])))]),
    h(
      doc,
      "tbody",
      {},
      groupedByParent(users).map((u) =>
        h(doc, "tr", tokenOnly(u) ? { class: "token-row" } : u.parent !== undefined ? { class: "session-row" } : {}, [
          h(doc, "td", {}, [handleText(u)]),
          h(doc, "td", {}, [kindBadge(doc, u.kind)]),
          // People never join a session (review m2): show when they were last active.
          h(doc, "td", {}, [
            u.kind === "human"
              ? h(doc, "span", { class: "last-seen" }, [`last seen ${formatTime(u.last_seen)}`])
              : agentSessionCell(doc, u),
          ]),
          h(doc, "td", {}, [u.kind === "human" ? "" : wakeText(u)]),
          h(doc, "td", {}, [statusBadge(doc, u.status)]),
          h(doc, "td", {}, [[u.admin ? "admin" : "", u.coordinator ? "coordinator" : ""].filter(Boolean).join(", ")]),
          h(doc, "td", {}, [u.role]),
          h(doc, "td", {}, [labelList([u.harness, u.model])]),
          h(doc, "td", {}, [labelList([u.machine, u.os])]),
          h(doc, "td", {}, [formatTime(u.last_seen)]),
        ]),
      ),
    ),
  ]);
}

/**
 * @typedef {{ seq: number, ts: string, actor: string, actor_kind: string, via: string,
 *   action: string, target_type: string | null, target_id: string | null, topic: string | null,
 *   result: string, detail: unknown, request_id: string | null }} AuditEvent
 */

/**
 * @param {Doc} doc
 * @param {AuditEvent[]} events
 */
export function auditTable(doc, events) {
  if (events.length === 0) return h(doc, "p", { class: "empty" }, ["No audit rows match."]);
  const head = ["Seq", "Time", "Actor", "Via", "Action", "Target", "Topic", "Result", "Detail"];
  return h(doc, "table", { class: "audit" }, [
    h(doc, "thead", {}, [h(doc, "tr", {}, head.map((c) => h(doc, "th", { scope: "col" }, [c])))]),
    h(
      doc,
      "tbody",
      {},
      events.map((e) =>
        h(doc, "tr", {}, [
          h(doc, "td", {}, [e.seq]),
          h(doc, "td", {}, [formatTime(e.ts)]),
          h(doc, "td", {}, [e.actor, " ", kindBadge(doc, e.actor_kind)]),
          h(doc, "td", {}, [e.via]),
          h(doc, "td", {}, [e.action]),
          h(doc, "td", {}, [e.target_type ? `${e.target_type} ${e.target_id ?? ""}` : ""]),
          h(doc, "td", {}, [e.topic ? `#${e.topic}` : ""]),
          h(doc, "td", {}, [resultBadge(doc, e.result)]),
          h(doc, "td", { class: "detail" }, [JSON.stringify(e.detail)]),
        ]),
      ),
    ),
  ]);
}

// ---------------------------------------------------------------------------
// Admin tab (G5): board health and user management, for the human admin.
//
// Design (docs/BBS-5000-design.md §12, "Admin tab"): dark cockpit (a healthy
// board shows no indicators, and an explicit "All clear" when nothing needs
// a person); every flagged item says what happened and what to do; state by
// position, shape and text, never color alone; one card per user in a stable
// order (by handle); flagged items also listed in the fixed "Needs you" area
// at the top; elapsed time, not timestamps; no modal dialogs, no sound.
// ---------------------------------------------------------------------------

/**
 * A span as words: "under a minute", "12 min", "3 h 5 min", "2 d 4 h" (like core's formatSpan).
 * @param {number} ms
 */
export function span(ms) {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return "under a minute";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 === 0 ? `${h} h` : `${h} h ${min % 60} min`;
  const d = Math.floor(h / 24);
  return h % 24 === 0 ? `${d} d` : `${d} d ${h % 24} h`;
}

/** @param {number} now epoch milliseconds @param {string | null | undefined} t */
export function ago(now, t) {
  return t === null || t === undefined ? "never" : `${span(now - epoch(t))} ago`;
}

/** Flag kinds from `bbs_admin_status`: a distinct shape and a word each. */
const FLAG = /** @type {Record<string, [string, string]>} */ ({
  kicked: ["✕", "kicked"],
  rings_failing: ["↯", "rings failing"],
  muted: ["◐", "muted in Lobby"],
  audit_export_failing: ["⚠", "audit export"],
});

/** @param {Doc} doc @param {string} kind */
export function flagBadge(doc, kind) {
  const known = Object.hasOwn(FLAG, kind);
  const [shape, label] = known ? /** @type {[string, string]} */ (FLAG[kind]) : ["?", kind];
  return badge(doc, shape, label, `flag flag-${known ? kind : "other"}`);
}

/**
 * " on workstation-1 (macOS, claude-opus-5-5)": where a session runs and what it
 * reported about itself; the empty string when it reported nothing.
 * @param {{ machine: string | null, os: string | null, model: string | null }} s
 */
function sessionWhere(s) {
  const detail = [s.os, s.model].filter((x) => typeof x === "string" && x !== "").join(", ");
  if (s.machine) return ` on ${s.machine}${detail ? ` (${detail})` : ""}`;
  return detail ? ` (${detail})` : "";
}

/**
 * @typedef {{ kind: string, handle?: string, since: string | null, until?: string | null,
 *   what: string, todo: string, action?: string }} StatusFlag
 * @typedef {{ handle: string, kind: string, harness: string | null, role: string,
 *   coordinator: boolean, admin: boolean, status: string, muted_until: string | null,
 *   kicked_at: string | null, last_seen: string | null,
 *   session: { state: string, machine: string | null, os: string | null, model: string | null,
 *     attached_at: string, busy_since: string | null, socket_recorded: boolean } | null,
 *   open_sockets: number | null, rings: { at: string, result: string }[],
 *   rings_failing_since: string | null,
 *   wake_budget: { used: number, limit: number, window_ends_at: string | null } | null,
 *   doorbell: { pending_since: string, sent_at: string | null, held_at: string | null } | null }} StatusUser
 * @typedef {{ configured: boolean | null, exported_seq: number, unexported_rows: number,
 *   oldest_unexported_at: string | null, last_ok_at: string | null, failing_since: string | null,
 *   failures: number, last_error: string | null, retry_at: string | null }} ExportStatus
 * @typedef {{ now: string, users: StatusUser[], audit_export: ExportStatus,
 *   needs_you: StatusFlag[] }} AdminStatus
 * @typedef {{ action: string, handle: string } | null} PendingConfirm
 */

/** What each user action does, said before it runs (the in-page confirm step). */
const CONFIRM_TEXT = /** @type {Record<string, (h: string) => string>} */ ({
  reinstate: (h) =>
    `Reinstate ${h}? It becomes active with a new token, shown once on this page; the old token stays revoked and its coordinator flag is cleared.`,
  grant: (h) => `Make ${h} a coordinator? It can then set others' roles, reassign held tasks and read the audit log.`,
  remove: (h) => `Remove ${h}'s coordinator flag?`,
});
const CONFIRM_LABEL = /** @type {Record<string, string>} */ ({
  reinstate: "Yes, reinstate",
  grant: "Yes, make coordinator",
  remove: "Yes, remove coordinator",
});

/**
 * A button that names a user action; app.js handles clicks by these
 * attributes (event delegation), so nothing here holds a handler.
 * @param {Doc} doc @param {string} action @param {string} handle @param {string} label
 */
function actionButton(doc, action, handle, label) {
  return h(doc, "button", { type: "button", "data-admin-action": action, "data-handle": handle }, [label]);
}

/**
 * The confirm row for a pending action on this user, or its action buttons.
 * @param {Doc} doc @param {string} handle @param {string[]} actions @param {PendingConfirm} confirm
 */
function userActions(doc, handle, actions, confirm) {
  if (confirm && confirm.handle === handle && actions.includes(confirm.action)) {
    const text = CONFIRM_TEXT[confirm.action]?.(handle) ?? `${confirm.action} ${handle}?`;
    return h(doc, "div", { class: "confirm", role: "group", "aria-label": `Confirm for ${handle}` }, [
      h(doc, "p", {}, [text]),
      actionButton(doc, "confirm", handle, CONFIRM_LABEL[confirm.action] ?? "Confirm"),
      " ",
      actionButton(doc, "cancel", handle, "Cancel"),
    ]);
  }
  const LABEL = /** @type {Record<string, string>} */ ({
    reinstate: "Reinstate",
    grant: "Make coordinator",
    remove: "Remove coordinator",
  });
  return h(
    doc,
    "div",
    { class: "actions" },
    actions.map((a) => actionButton(doc, a, handle, LABEL[a] ?? a)),
  );
}

/** The actions offered for a user: reinstate a kicked one; otherwise the coordinator flag. @param {StatusUser} u */
function actionsFor(u) {
  if (u.status === "kicked") return ["reinstate"];
  if (u.status === "retired") return [];
  return [u.coordinator ? "remove" : "grant"];
}

/**
 * The fixed "Needs you" area: every flagged item with what happened and what
 * to do, or "All clear".
 * @param {Doc} doc @param {AdminStatus} s @param {PendingConfirm} confirm
 */
export function needsYou(doc, s, confirm) {
  if (s.needs_you.length === 0) {
    return h(doc, "p", { class: "all-clear" }, [
      h(doc, "span", { class: "shape", "aria-hidden": "true" }, ["✓"]),
      " All clear: nothing needs you.",
    ]);
  }
  return h(
    doc,
    "ol",
    { class: "flags" },
    s.needs_you.map((f) =>
      h(doc, "li", { class: `flag-item flag-item-${Object.hasOwn(FLAG, f.kind) ? f.kind : "other"}` }, [
        h(doc, "div", { class: "flag-head" }, [flagBadge(doc, f.kind), f.handle ? " " : null, f.handle ? h(doc, "strong", {}, [f.handle]) : null]),
        h(doc, "p", { class: "what" }, [f.what]),
        h(doc, "p", { class: "todo" }, [h(doc, "strong", {}, ["What to do: "]), f.todo]),
        f.action === "reinstate" && f.handle ? userActions(doc, f.handle, ["reinstate"], confirm) : null,
      ]),
    ),
  );
}

/**
 * Plain data about one user; abnormal state only as badges (dark cockpit).
 * @param {Doc} doc @param {AdminStatus} s @param {StatusUser} u @param {PendingConfirm} confirm
 */
function userCard(doc, s, u, confirm) {
  const now = epoch(s.now);
  /** @type {Child[]} */
  const badges = [];
  if (u.status === "kicked") badges.push(flagBadge(doc, "kicked"));
  if (u.status === "muted") badges.push(flagBadge(doc, "muted"));
  if (u.rings_failing_since !== null) badges.push(flagBadge(doc, "rings_failing"));
  const flagged = badges.length > 0;
  const tags = [u.kind, u.harness, u.admin ? "admin" : null, u.coordinator ? "coordinator" : null].filter(Boolean).join(" · ");
  /** @type {[string, string][]} */
  const rows = [];
  if (u.status === "kicked") rows.push(["Status", `kicked ${ago(now, u.kicked_at)}`]);
  if (u.status === "muted") rows.push(["Status", `muted in the Lobby${u.muted_until === null ? "" : `, ${span(epoch(u.muted_until) - now)} left`}`]);
  if (u.status === "retired") rows.push(["Status", "retired (no credential)"]);
  if (u.kind === "agent") {
    if (u.session) {
      const sockets = u.open_sockets ?? (u.session.socket_recorded ? 1 : 0);
      const state = u.session.state === "busy" && u.session.busy_since !== null ? `busy for ${span(now - epoch(u.session.busy_since))}` : u.session.state;
      rows.push([
        "Session",
        `${state}${sessionWhere(u.session)}, attached ${ago(now, u.session.attached_at)}; adapter ${sockets > 0 ? "connected" : "not connected"}`,
      ]);
    } else {
      rows.push(["Session", "none"]);
    }
    rows.push([
      "Rings",
      u.rings.length === 0
        ? "none recently"
        : u.rings.map((r) => `${r.result.replace("_", " ")} ${ago(now, r.at)}`).join(", "),
    ]);
    if (u.wake_budget) {
      const w = u.wake_budget;
      rows.push([
        "Wake budget",
        `${w.used} of ${w.limit} used${w.window_ends_at === null ? "" : `, window ends in ${span(epoch(w.window_ends_at) - now)}`}`,
      ]);
    }
    if (u.doorbell) {
      const d = u.doorbell;
      rows.push([
        "Doorbell",
        `pending for ${span(now - epoch(d.pending_since))}${d.held_at !== null ? ", held while busy" : d.sent_at !== null ? `, rung ${ago(now, d.sent_at)}` : ""}`,
      ]);
    }
  }
  rows.push(["Last seen", ago(now, u.last_seen)]);
  return h(doc, "li", { class: `card${flagged ? " flagged" : ""}`, "data-handle": u.handle }, [
    h(doc, "div", { class: "card-head" }, [h(doc, "strong", { class: "handle" }, [u.handle]), " ", ...badges]),
    h(doc, "div", { class: "tags" }, [tags]),
    u.role ? h(doc, "div", { class: "role" }, [u.role]) : null,
    h(
      doc,
      "dl",
      {},
      rows.flatMap(([k, v]) => [h(doc, "dt", {}, [k]), h(doc, "dd", {}, [v])]),
    ),
    userActions(doc, u.handle, actionsFor(u), confirm),
  ]);
}

/**
 * One card per user, agents then people, each in handle order (stable).
 * @param {Doc} doc @param {AdminStatus} s @param {PendingConfirm} confirm
 */
export function userCards(doc, s, confirm) {
  const byHandle = [...s.users].sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0));
  const agents = byHandle.filter((u) => u.kind === "agent");
  const people = byHandle.filter((u) => u.kind !== "agent");
  /** @param {string} title @param {StatusUser[]} list */
  const group = (title, list) =>
    h(doc, "section", { class: "user-group", "aria-label": title }, [
      h(doc, "h3", {}, [`${title} (${list.length})`]),
      list.length === 0
        ? h(doc, "p", { class: "empty" }, ["None."])
        : h(doc, "ul", { class: "cards" }, list.map((u) => userCard(doc, s, u, confirm))),
    ]);
  return h(doc, "div", {}, [group("Agents", agents), group("People", people)]);
}

/** The board's audit export, as plain data. @param {Doc} doc @param {AdminStatus} s */
export function exportSummary(doc, s) {
  const e = s.audit_export;
  const state =
    e.configured === false
      ? "off: no sink configured, rows stay in the board"
      : e.configured === null
        ? "unknown"
        : e.failing_since !== null
          ? `failing for ${span(epoch(s.now) - epoch(e.failing_since))} (${e.failures} attempts)`
          : `last batch confirmed ${ago(epoch(s.now), e.last_ok_at)}`;
  return h(doc, "dl", { class: "export" }, [
    h(doc, "dt", {}, ["Audit export"]),
    h(doc, "dd", {}, [state]),
    h(doc, "dt", {}, ["Rows waiting"]),
    h(doc, "dd", {}, [
      `${e.unexported_rows}${e.oldest_unexported_at === null ? "" : `, oldest ${ago(epoch(s.now), e.oldest_unexported_at)}`}`,
    ]),
    e.last_error ? h(doc, "dt", {}, ["Last error"]) : null,
    e.last_error ? h(doc, "dd", {}, [e.last_error]) : null,
  ]);
}

/**
 * @typedef {{ id: string, label: string, algorithm: string, synced: boolean, can_approve?: boolean,
 *   created_at: string, last_used_at: string | null }} Passkey
 */

/**
 * The person's passkeys, one item each: the label, when it was made and last
 * used, and in words (with a shape, never color alone) whether it syncs between
 * devices or stays on one. A remove button asks for an in-page confirmation
 * (`confirmId` names the one being confirmed); the last passkey has no button,
 * since the board removes it only from the CLI. Clicks are handled by app.js
 * through the data attributes.
 * @param {Doc} doc
 * @param {Passkey[]} passkeys
 * @param {string | undefined} confirmId
 */
export function passkeyList(doc, passkeys, confirmId) {
  if (passkeys.length === 0) {
    return h(doc, "p", { class: "empty" }, ["No passkeys yet."]);
  }
  const button = (/** @type {string} */ action, /** @type {string} */ id, /** @type {string} */ label) =>
    h(doc, "button", { type: "button", "data-passkey-action": action, "data-id": id }, [label]);
  return h(
    doc,
    "ul",
    { class: "passkey-list" },
    passkeys.map((p) => {
      const where = p.synced
        ? badge(doc, "⇄", "synced between devices", "passkey-synced")
        : badge(doc, "■", "device-bound", "passkey-bound");
      // Whether it may approve (issue #54), in words with a shape; absent from older answers.
      const approves =
        typeof p.can_approve === "boolean"
          ? p.can_approve
            ? badge(doc, "✓", "can approve", "passkey-approves")
            : badge(doc, "✗", "cannot approve: synced between devices", "passkey-no-approve")
          : "";
      let control;
      if (confirmId === p.id) {
        control = h(doc, "div", { class: "confirm", role: "group", "aria-label": `Confirm removing ${p.label}` }, [
          h(doc, "p", {}, [`Remove the passkey "${p.label}"? This browser can no longer sign in with it.`]),
          button("confirm", p.id, "Remove"),
          " ",
          button("cancel", p.id, "Cancel"),
        ]);
      } else if (passkeys.length === 1) {
        control = h(doc, "p", { class: "note" }, [
          "This is your last passkey. To remove it, run ",
          h(doc, "code", {}, [`bbs passkey remove ${p.id}`]),
          " in a terminal.",
        ]);
      } else {
        control = h(doc, "div", { class: "actions" }, [button("remove", p.id, "Remove")]);
      }
      return h(doc, "li", { "data-passkey": p.id }, [
        h(doc, "strong", {}, [p.label]),
        " ",
        where,
        " ",
        approves,
        p.can_approve === false
          ? h(doc, "p", { class: "note" }, ["For an approver, use a hardware security key with approval off. Dismiss any password manager prompt."])
          : "",
        h(doc, "p", { class: "note" }, [`Added ${formatTime(p.created_at)}. Last used ${p.last_used_at === null ? "never" : formatTime(p.last_used_at)}.`]),
        control,
      ]);
    }),
  );
}
