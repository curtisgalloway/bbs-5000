// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0
// @ts-check

/**
 * The web view (design §12): topics and their messages with a post box, the
 * task board, who is online, and the audit log with filters. A direct human
 * client (design §4): it calls `/api` with its session cookie, so a person's
 * posts are stored as `human` with `via = web`.
 *
 * Sign-in is by pairing code (issue #47). With no session the page asks the
 * board for a code and shows it with the command `bbs web-login <code>`; the
 * person approves it from the CLI, and the page's poll then gets a session as
 * an HttpOnly cookie, which this script cannot read. The page keeps no
 * credential anywhere: the poll secret lives in a variable of this page only
 * (never in web storage or the address) and is useless once the code is used.
 * A person who registered a passkey can also sign in with it (issue #54): the
 * button shows only when the browser has `PublicKeyCredential`. Registering one
 * is the Passkeys tab's, in a session made by a pairing code.
 *
 * All user text is rendered by `render.js` as text nodes. Nothing here makes
 * a sound; the page refreshes the open view every few seconds.
 *
 * The human admin also gets the Admin tab (G5, design §12): `bbs_admin_status`
 * re-read every 30 s while the tab is visible, user actions behind an
 * in-page confirm step, and a new token shown once in a panel.
 */

import {
  auditTable,
  homeView,
  exportSummary,
  messageList,
  needsYou,
  passkeyList,
  taskBoard,
  taskDetail,
  taskList,
  topicList,
  userCards,
  whoTable,
} from "./render.js";
import { cancelled, passkeysSupported, registerPasskey, resetPasskeySignIn, wirePasskeySignIn } from "./passkey.js";
import { createApprovalSlot, startApproval } from "./approval.js";
import { createPairing, el, post, SignedOut } from "./signin.js";

const REFRESH_MS = 5000;
/** The Admin tab re-reads this often while the tab is visible (G5; Curtis: "Poll every 30 s"). */
const ADMIN_REFRESH_MS = 30_000;

/** @type {{ handle: string, kind: string, admin: boolean, coordinator: boolean } | null} */
let me = null;
/** @type {string | undefined} */
let currentTopic;
let posting = false;
/** Where the "New messages" divider goes in the open topic: set once on entering it. @type {{ topic: string, seq: number | undefined } | null} */
let divider = null;
/** The message the post box answers, if any. @type {{ topic: string, seq: number } | null} */
let replyingTo = null;
/** The last topic list read, so typing in the filter redraws without a new read. @type {import("./render.js").Topic[]} */
let lastTopics = [];
/** Topic-list groups the person closed; kept here, not read back from the page, so a redraw cannot reopen them. */
const closedGroups = new Set();
/** Per topic, the newest seq this page has marked read (review M1). @type {Map<string, number>} */
const marked = new Map();
/** @type {ReturnType<typeof setTimeout> | undefined} */
let timer;
/** The last admin status read, so a confirm step re-renders without a new read. @type {import("./render.js").AdminStatus | null} */
let adminStatus = null;
/** When the Admin tab last read the board (ms, this page's clock). */
let adminReadAt = 0;
/** The in-page confirm step that is open, if any (no confirm() dialogs). @type {import("./render.js").PendingConfirm} */
let pendingConfirm = null;
let adminBusy = false;
/** The Passkeys tab's last read (null: load it on the next refresh), the passkey whose removal is being confirmed, and whether a passkey call is in flight. @type {{ passkeys: import("./render.js").Passkey[], can_register: boolean, note: string, approval?: { required: boolean, allow_synced: boolean, approvers: number } } | null} */
let passkeyData = null;
/** @type {string | undefined} */
let passkeyConfirm;
let passkeyBusy = false;
/** The pairing sign-in, shared with the consent page (`signin.js`). */
const pairer = createPairing({ show: showSignIn, approved: () => start(), approvals: createApprovalSlot(el("pair-approval")) });
/** The approval panel of a passkey removal that waits for a passkey (issue #54), while one is open. @type {ReturnType<typeof startApproval> | null} */
let removalApproval = null;

/**
 * Call one board tool on `/api`.
 * @param {string} tool
 * @param {Record<string, unknown>} [args]
 */
function call(tool, args = {}) {
  return post(`/api/${tool}`, args);
}

/** @param {string} text */
function showError(text) {
  const e = el("error");
  e.textContent = text;
  e.hidden = text === "";
}

/**
 * Leave the signed-in state and start a new pairing. For an explicit sign-out
 * or a 401 (`SignedOut`): a network or server error keeps the session
 * (review n2).
 * @param {string} [message]
 */
function signOut(message = "") {
  dismissToken();
  adminStatus = null;
  adminReadAt = 0;
  pendingConfirm = null;
  passkeyData = null;
  passkeyConfirm = undefined;
  removalApproval?.stop();
  removalApproval = null;
  el("passkey-approval").textContent = "";
  // What the Passkeys tab drew belongs to the session that just ended: the next
  // sign-in must not show it (or its Add form) while its own read is in flight.
  el("passkey-list").textContent = "";
  el("passkey-note").textContent = "";
  el("passkey-add-form").hidden = true;
  void pairer.begin(message);
}

/** Show the sign-in panel and hide the rest. @param {string} [message] */
function showSignIn(message = "") {
  me = null;
  if (timer) clearTimeout(timer);
  el("nav").hidden = true;
  el("me").hidden = true;
  for (const v of document.querySelectorAll(".view")) /** @type {HTMLElement} */ (v).hidden = true;
  el("sign-in").hidden = false;
  resetPasskeySignIn(el);
  showError(message);
}

/** Show the signed-in page for the person the board named. @param {{ handle: string, kind: string, admin: boolean, coordinator: boolean }} who */
async function enter(who) {
  pairer.stop();
  me = who;
  el("sign-in").hidden = true;
  el("nav").hidden = false;
  el("me").hidden = false;
  // The Admin tab is only for the human admin (G5); the board refuses everyone else anyway.
  el("nav-admin").hidden = !who.admin;
  el("me-label").textContent = `Signed in as ${who.handle} (human${who.admin ? ", admin" : ""}${who.coordinator ? ", coordinator" : ""})`;
  // The audit view stays visible: only people sign in here, and design §13
  // opens the audit log to people and coordinators.
  showError("");
  await route();
}

/**
 * Find out whether the cookie holds a session: `/api/web/session` says, and
 * when it does not, the page asks for a pairing code. A 401 from `bbs_whoami`
 * afterward (the session ended meanwhile) does the same.
 */
async function start() {
  let who;
  try {
    // The check is a plain 200 either way (no 401, no audit row for a signed-out load).
    const s = await post("/api/web/session", {});
    if (!s.signed_in) {
      await pairer.begin("");
      return;
    }
    who = await call("bbs_whoami", {});
  } catch (err) {
    if (err instanceof SignedOut) await pairer.begin("");
    else showSignIn(`Could not reach the board: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (who.kind !== "human") {
    // Design §4: only a person's own words are `human`; a web session is always a person's.
    showSignIn("The board did not answer as a person. Sign out and try again.");
    return;
  }
  await enter(who);
}

/** The sign-out button: end the session on the board (which clears the cookie), then ask for a new code. */
async function endSession() {
  try {
    await call("bbs_web_sign_out", {});
  } catch (err) {
    if (!(err instanceof SignedOut)) {
      showError(`Not signed out: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
  }
  signOut("");
}

/** The view named by the location hash. */
function parseHash() {
  const hash = location.hash.slice(1);
  if (hash.startsWith("topic/")) {
    try {
      return { view: "topics", topic: decodeURIComponent(hash.slice(6)) };
    } catch {
      // A malformed escape in the address (review n4): show the topic list.
      return { view: "topics", topic: undefined };
    }
  }
  if (hash.startsWith("task/")) {
    const id = /^[1-9][0-9]*$/.test(hash.slice(5)) ? Number(hash.slice(5)) : NaN;
    if (Number.isInteger(id) && id > 0) return { view: "task", topic: undefined, task: id };
    return { view: "tasks", topic: undefined };
  }
  if (hash === "" || hash === "home") return { view: "home", topic: undefined };
  if (hash === "topics") return { view: "topics", topic: undefined };
  if (hash === "tasks" || hash === "who" || hash === "audit" || hash === "passkeys") return { view: hash, topic: undefined };
  if (hash === "admin" && me?.admin) return { view: "admin", topic: undefined };
  return { view: "topics", topic: currentTopic };
}

async function route() {
  if (!me) return;
  const { view, topic } = parseHash();
  for (const v of document.querySelectorAll(".view")) {
    /** @type {HTMLElement} */ (v).hidden = v.id !== `view-${view}`;
  }
  for (const a of document.querySelectorAll("#nav a")) {
    if (a.getAttribute("data-view") === (view === "task" ? "tasks" : view)) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  if (topic !== currentTopic) {
    divider = null;
    setReplying(null);
  }
  currentTopic = topic;
  // Set here as well as in showTopics: a refresh can be skipped (post in flight, hidden tab).
  el("view-topics").classList.toggle("has-topic", topic !== undefined);
  // A task page from before is not shown for the next one, even for a moment, and a
  // draft comment does not carry over to another task (review).
  el("task").replaceChildren();
  /** @type {HTMLFormElement} */ (el("task-comment-form")).hidden = true;
  /** @type {HTMLTextAreaElement} */ (el("task-comment-body")).value = "";
  // The Passkeys tab reads once per visit (and after each change), not every few seconds.
  if (view === "passkeys") passkeyData = null;
  await refresh();
}

/**
 * Refresh the open view, then schedule the next refresh. Skipped while the
 * tab is hidden or a post is in flight. The audit view is loaded on demand
 * only: every audit read writes an audit row (design §13).
 */
async function refresh() {
  if (timer) clearTimeout(timer);
  if (!me) return;
  if (document.hidden || posting) {
    timer = setTimeout(() => void refresh(), REFRESH_MS);
    return;
  }
  try {
    const { view } = parseHash();
    if (view === "home") await showHome();
    else if (view === "topics") await showTopics();
    else if (view === "tasks") await showTasks();
    else if (view === "task") await showTask();
    else if (view === "who") await showWho();
    else if (view === "passkeys" && !passkeyData) await showPasskeys();
    else if (view === "audit" && el("audit").childElementCount === 0) await showAudit();
    else if (view === "admin") {
      // Between 30 s reads nothing is loaded, so an error from an admin action stays up.
      if (Date.now() - adminReadAt < ADMIN_REFRESH_MS) {
        timer = setTimeout(() => void refresh(), REFRESH_MS);
        return;
      }
      await showAdmin();
    }
    showError("");
  } catch (err) {
    if (err instanceof SignedOut) {
      signOut("Signed out: the board no longer accepts this session.");
      return;
    }
    showError(String(err instanceof Error ? err.message : err));
  }
  timer = setTimeout(() => void refresh(), REFRESH_MS);
}

/** @param {HTMLElement} target @param {Node} node */
function replace(target, node) {
  target.replaceChildren(node);
}

/** The Home view: what needs this person, from the task list and the topic list. */
async function showHome() {
  const [{ tasks }, { topics }] = await Promise.all([call("bbs_task_list", { limit: 500 }), call("bbs_topics", {})]);
  replace(el("home"), homeView(document, { tasks, topics, me: me?.handle ?? "" }));
}

async function showTopics() {
  // On a phone the open topic takes the whole screen and the list hides (style.css).
  el("view-topics").classList.toggle("has-topic", currentTopic !== undefined);
  const { topics } = await call("bbs_topics", {});
  lastTopics = topics;
  drawTopicList();
  const form = /** @type {HTMLFormElement} */ (el("post-form"));
  if (!currentTopic) {
    el("topic-title").textContent = "Pick a topic";
    el("topic-description").textContent = "";
    el("messages").replaceChildren();
    form.hidden = true;
    return;
  }
  const topic = topics.find((/** @type {{ name: string }} */ t) => t.name === currentTopic);
  el("topic-title").textContent = `#${currentTopic}`;
  el("topic-description").textContent = topic?.description ?? "";
  const box = el("messages");
  // On a wide screen the messages scroll in their box; on a phone the page scrolls.
  const atBottom = matchMedia("(max-width: 800px)").matches
    ? window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120
    : box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const first = divider === null || divider.topic !== currentTopic;
  const read = await call("bbs_read", { topic: currentTopic, tail: true, limit: 100 });
  if (first) {
    // The divider marks the first unread message as the topic was entered, and stays put
    // after the read mark moves. Unread counts others' messages only, so count back over theirs.
    const others = read.messages.filter((/** @type {{ author: string }} */ m) => m.author !== me?.handle);
    const n = topic?.unread ?? 0;
    divider = { topic: currentTopic, seq: n > 0 ? others.at(-Math.min(n, others.length))?.seq : undefined };
  }
  const canPost = currentTopic !== "admin-log" && read.state === "active";
  replace(box, messageList(document, read.messages, { me: me?.handle, firstUnread: divider?.seq, canReply: canPost }));
  // Move the read mark when the newest shown message advances and the topic
  // has unread messages (review M1); not on every refresh.
  const newest = read.messages.at(-1)?.seq;
  if (topic?.unread && typeof newest === "number" && newest > (marked.get(currentTopic) ?? 0)) {
    await call("bbs_topic_mark_read", { topic: currentTopic, through_seq: newest });
    marked.set(currentTopic, newest);
    topic.unread = 0;
    drawTopicList();
  }
  // Entering a topic with unread messages starts at the divider, as chat apps do; otherwise at the newest.
  const newDivider = first ? box.querySelector(".new-divider") : null;
  if (newDivider) newDivider.scrollIntoView({ block: "start" });
  else if (atBottom || first) scrollToNewest();
  el("post-topic").textContent = `#${currentTopic}`;
  /** @type {HTMLTextAreaElement} */ (el("post-body")).placeholder = `Message #${currentTopic}`;
  form.hidden = !canPost;
}

/** Draw the topic list from the last read, filtered by the filter box, keeping closed groups closed. */
function drawTopicList() {
  const q = /** @type {HTMLInputElement} */ (el("topic-filter")).value.trim().toLowerCase();
  const list = el("topic-list");
  const shown = q ? lastTopics.filter((t) => t.name.toLowerCase().includes(q)) : lastTopics;
  replace(list, topicList(document, shown, currentTopic));
  for (const d of list.querySelectorAll("details[data-group]")) {
    if (closedGroups.has(d.getAttribute("data-group") ?? "")) d.removeAttribute("open");
  }
}

/** Show the newest message: the box scrolls on a wide screen, the page on a phone. */
function scrollToNewest() {
  const box = el("messages");
  box.scrollTop = box.scrollHeight;
  window.scrollTo(0, document.documentElement.scrollHeight);
}

/**
 * Set or clear the message the post box answers, and show it above the box.
 * @param {{ topic: string, seq: number, author: string, body: string } | null} target
 */
function setReplying(target) {
  replyingTo = target ? { topic: target.topic, seq: target.seq } : null;
  el("replying").hidden = target === null;
  const body = target ? target.body.replace(/\s+/g, " ").trim() : "";
  el("replying-text").textContent = target
    ? `Replying to @${target.author}: ${body.length > 60 ? `${body.slice(0, 59)}…` : body}`
    : "";
}

async function showTasks() {
  const { tasks } = await call("bbs_task_list", { limit: 500 });
  // Both are drawn; the style sheet shows the board on a wide screen and the list on a narrow one.
  // The refresh keeps the finished group open if the person opened it.
  const wasOpen = el("tasks").querySelector("details.task-finished")?.hasAttribute("open") ?? false;
  el("tasks").replaceChildren(taskBoard(document, tasks), taskList(document, tasks));
  if (wasOpen) el("tasks").querySelector("details.task-finished")?.setAttribute("open", "");
}

/** The open task's page: the task with its comment log (`bbs_task_list` with `task`). */
async function showTask() {
  const { task } = /** @type {{ task?: number }} */ (parseHash());
  if (task === undefined) return;
  const { tasks } = await call("bbs_task_list", { task });
  // The person may have moved on while the read was in flight: draw only the task still asked for.
  if (/** @type {{ task?: number }} */ (parseHash()).task !== task) return;
  const t = tasks[0];
  const form = /** @type {HTMLFormElement} */ (el("task-comment-form"));
  if (!t) {
    el("task").replaceChildren(Object.assign(document.createElement("p"), { className: "empty", textContent: `No task #${task}.` }));
    form.hidden = true;
    return;
  }
  replace(el("task"), taskDetail(document, t));
  form.hidden = false;
}

/** A task action or comment in flight, so a second tap does nothing. */
let taskBusy = false;

/**
 * Run one task action (a state change or a comment), then redraw the task.
 * The board judges whether this person may do it; a refusal shows as an error.
 * @param {string} tool
 * @param {Record<string, unknown>} args
 * @param {string} failed
 */
async function taskAction(tool, args, failed) {
  if (taskBusy) return false;
  taskBusy = true;
  const buttons = /** @type {HTMLButtonElement[]} */ ([...el("view-task").querySelectorAll("button")]);
  for (const b of buttons) b.disabled = true;
  try {
    await call(tool, args);
    showError("");
    await refresh();
    return true;
  } catch (err) {
    if (err instanceof SignedOut) signOut("Signed out: the board no longer accepts this session.");
    else showError(`${failed}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  } finally {
    taskBusy = false;
    for (const b of buttons) b.disabled = false;
  }
}

async function showWho() {
  const { users } = await call("bbs_who", {});
  replace(el("who"), whoTable(document, users));
}

/** Read the board's admin status (a read the board does not audit) and draw it. */
async function showAdmin() {
  adminStatus = await call("bbs_admin_status", {});
  adminReadAt = Date.now();
  el("admin-updated").textContent = `Read at ${new Date(adminReadAt).toLocaleTimeString()}; re-read every 30 seconds while this tab is visible.`;
  drawAdmin();
}

/** Draw the Admin tab from the last status read and the open confirm step. */
function drawAdmin() {
  if (!adminStatus) return;
  replace(el("admin-needs"), needsYou(document, adminStatus, pendingConfirm));
  replace(el("admin-users"), userCards(document, adminStatus, pendingConfirm));
  replace(el("admin-export"), exportSummary(document, adminStatus));
}

/**
 * Show a new token once. It lives only in the read-only field's value: not
 * in the address, storage, or a variable of this page, and the field is
 * cleared when the panel is dismissed or the person signs out.
 * @param {string} handle @param {string} token @param {string} title
 */
function showToken(handle, token, title) {
  el("token-title").textContent = title;
  el("token-handle").textContent = handle;
  /** @type {HTMLInputElement} */ (el("token-value")).value = token;
  el("token-copy-status").textContent = "";
  el("token-panel").hidden = false;
  el("token-panel").scrollIntoView({ block: "nearest" });
}

function dismissToken() {
  /** @type {HTMLInputElement} */ (el("token-value")).value = "";
  el("token-handle").textContent = "";
  el("token-copy-status").textContent = "";
  el("token-panel").hidden = true;
}

/** Copy the token in the click handler; if the clipboard is refused, select it for the person to copy. */
function copyToken() {
  const input = /** @type {HTMLInputElement} */ (el("token-value"));
  const status = el("token-copy-status");
  const selectIt = () => {
    input.focus();
    input.select();
    status.textContent = "Selected: press Ctrl+C (Cmd+C on a Mac) to copy.";
  };
  if (!navigator.clipboard?.writeText) {
    selectIt();
    return;
  }
  navigator.clipboard.writeText(input.value).then(
    () => {
      status.textContent = "Copied.";
    },
    selectIt,
  );
}

/**
 * Run a confirmed user action, then re-read the status.
 * @param {string} action @param {string} handle
 */
async function runAdminAction(action, handle) {
  if (adminBusy) return;
  adminBusy = true;
  try {
    if (action === "reinstate") {
      const r = await call("bbs_admin_reinstate", { handle });
      showToken(r.handle, r.token, `${r.handle} reinstated: new token`);
    } else if (action === "grant") {
      await call("bbs_admin_coordinator_grant", { handle });
    } else if (action === "remove") {
      await call("bbs_admin_coordinator_remove", { handle });
    }
    pendingConfirm = null;
    showError("");
    await showAdmin();
  } catch (err) {
    if (err instanceof SignedOut) signOut("Signed out: the board no longer accepts this session.");
    else showError(`Not done: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    adminBusy = false;
  }
}

/** Read and draw the person's passkeys. @param {string} [offerRemoval] */
async function showPasskeys(offerRemoval) {
  passkeyData = await call("bbs_passkeys", {});
  if (offerRemoval && passkeyData && passkeyData.passkeys.length > 1 && passkeyData.passkeys.some((p) => p.id === offerRemoval)) {
    passkeyConfirm = offerRemoval;
  }
  drawPasskeys();
}

/** Draw the Passkeys tab from the last read and the open confirm step. */
function drawPasskeys() {
  if (!passkeyData) return;
  replace(el("passkey-list"), passkeyList(document, passkeyData.passkeys, passkeyConfirm));
  const canAdd = passkeyData.can_register && passkeysSupported();
  el("passkey-add-form").hidden = !canAdd;
  el("passkey-note").textContent = passkeysSupported() ? passkeyData.note : "This browser does not support passkeys.";
  const ap = passkeyData.approval;
  const line = el("passkey-approval");
  line.className = "note";
  line.textContent = "";
  if (ap?.required) {
    const synced = ap.allow_synced ? " Synced passkeys are allowed to approve too, as a stopgap set when the board was deployed." : "";
    if (ap.approvers === 0) {
      line.className = "oauth-warning";
      line.textContent = `This board requires approval by passkey. No passkey can approve yet, so sign-in codes and connector approvals are refused until you register one or the board is redeployed without the requirement.${synced}`;
    } else {
      line.textContent = `This board requires approval by passkey. ${ap.approvers} ${ap.approvers === 1 ? "passkey can" : "passkeys can"} approve.${synced}`;
    }
  }
}

/** @param {string} text */
function passkeyStatus(text) {
  el("passkey-status").textContent = text;
}

/** Ask the browser for a new passkey, then send it to the board. @param {"any" | "security-key"} authenticator */
async function addPasskey(authenticator) {
  if (passkeyBusy) return;
  passkeyBusy = true;
  const form = /** @type {HTMLFormElement} */ (el("passkey-add-form"));
  const label = String(new FormData(form).get("label") ?? "").trim();
  passkeyStatus("Waiting for your browser…");
  try {
    const added = await registerPasskey(label, authenticator);
    form.reset();
    passkeyConfirm = undefined;
    const canSync = authenticator === "security-key" && added.synced;
    passkeyStatus(canSync
      ? "This passkey can sync between devices. Remove it using the prompt or terminal command shown with its entry, then try again with a hardware security key."
      : "Passkey added.");
    await showPasskeys(canSync ? added.id : undefined);
  } catch (err) {
    if (err instanceof SignedOut) signOut("Signed out: the board no longer accepts this session.");
    else if (cancelled(err)) passkeyStatus("Cancelled: no passkey was added.");
    else passkeyStatus(`Not added: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    passkeyBusy = false;
  }
}

/** Remove one passkey after the in-page confirmation. @param {string} id */
async function removePasskey(id) {
  if (passkeyBusy) return;
  passkeyBusy = true;
  try {
    let r = await call("bbs_passkey_remove", { id });
    passkeyConfirm = undefined;
    if (r.status === "approval_required") {
      // The board wants a passkey to approve the removal (issue #54): ask right here.
      passkeyStatus("Waiting for your approval below.");
      const run = startApproval(String(r.approval), el("passkey-approval-panel"));
      removalApproval = run;
      const value = await run.done;
      if (removalApproval !== run) return;
      removalApproval = null;
      if (!value) {
        passkeyStatus("Not removed: the approval did not go through.");
        await showPasskeys();
        return;
      }
      el("passkey-approval-panel").replaceChildren();
      r = value.result;
    }
    // This browser's own session was made by the passkey: it ended with it. Land on the signed-out page, with no error.
    if (r.ended_current) {
      signOut("");
      return;
    }
    passkeyStatus("Passkey removed.");
    await showPasskeys();
  } catch (err) {
    if (err instanceof SignedOut) signOut("Signed out: the board no longer accepts this session.");
    else {
      passkeyConfirm = undefined;
      passkeyStatus(`Not removed: ${err instanceof Error ? err.message : String(err)}`);
      await showPasskeys().catch(() => {});
    }
  } finally {
    passkeyBusy = false;
  }
}

async function showAudit() {
  const form = /** @type {HTMLFormElement} */ (el("audit-form"));
  const data = new FormData(form);
  /** @type {Record<string, unknown>} */
  const args = { limit: 200, tail: true };
  const actor = String(data.get("actor") ?? "").trim();
  const topic = String(data.get("topic") ?? "").trim().replace(/^#/, "");
  const task = String(data.get("task") ?? "").trim();
  const since = String(data.get("since") ?? "").trim();
  if (actor) args.actor = actor;
  if (topic) args.topic = topic;
  if (task) args.task = Number(task);
  if (since) {
    const ms = new Date(since).getTime();
    if (Number.isFinite(ms)) args.since = ms;
  }
  const { events } = await call("bbs_audit", args);
  replace(el("audit"), auditTable(document, [...events].reverse()));
}

function wire() {
  el("sign-out").addEventListener("click", () => void endSession());
  el("pair-new").addEventListener("click", () => void pairer.begin(""));
  wirePasskeySignIn(el, async () => {
    pairer.stop();
    await start();
  });
  el("passkey-add-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    void addPasskey(/** @type {SubmitEvent} */ (ev).submitter === el("passkey-add-security-key") ? "security-key" : "any");
  });
  // Passkey buttons, by their data attributes (render.js holds no handlers).
  el("view-passkeys").addEventListener("click", (ev) => {
    const target = /** @type {HTMLElement | null} */ (ev.target instanceof Element ? ev.target.closest("[data-passkey-action]") : null);
    if (!target) return;
    const action = target.getAttribute("data-passkey-action") ?? "";
    const id = target.getAttribute("data-id") ?? "";
    if (action === "confirm" && passkeyConfirm === id) {
      void removePasskey(id);
      return;
    }
    passkeyConfirm = action === "remove" ? id : undefined;
    passkeyStatus("");
    drawPasskeys();
  });
  el("post-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const area = /** @type {HTMLTextAreaElement} */ (el("post-body"));
    const body = area.value;
    // One post at a time (review n1): a second click while sending is ignored.
    if (posting || !currentTopic || body.trim() === "") return;
    posting = true;
    const button = /** @type {HTMLButtonElement} */ (el("post-form").querySelector("button[type=submit]"));
    button.disabled = true;
    /** @type {Record<string, unknown>} */
    const args = { topic: currentTopic, body };
    if (replyingTo && replyingTo.topic === currentTopic) args.reply_to = replyingTo.seq;
    call("bbs_post", args)
      .then(() => {
        area.value = "";
        posting = false;
        setReplying(null);
        return refresh().then(scrollToNewest);
      })
      .catch((err) => {
        if (err instanceof SignedOut) signOut("Signed out: the board no longer accepts this session.");
        else showError(`Not posted: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        posting = false;
        button.disabled = false;
      });
  });
  el("messages").addEventListener("click", (ev) => {
    const target = ev.target instanceof Element ? ev.target.closest("[data-reply-seq]") : null;
    if (!target || !currentTopic) return;
    const item = target.closest("li.message");
    setReplying({
      topic: currentTopic,
      seq: Number(target.getAttribute("data-reply-seq")),
      author: item?.querySelector(".author")?.textContent ?? "",
      body: item?.querySelector(".body")?.textContent ?? "",
    });
    /** @type {HTMLTextAreaElement} */ (el("post-body")).focus();
  });
  el("reply-cancel").addEventListener("click", () => setReplying(null));
  el("topic-filter").addEventListener("input", () => drawTopicList());
  // `toggle` does not bubble, so listen in the capture phase on the list.
  el("topic-list").addEventListener(
    "toggle",
    (ev) => {
      const d = ev.target instanceof Element ? ev.target.closest("details[data-group]") : null;
      const key = d?.getAttribute("data-group");
      if (!d || !key) return;
      if (d.hasAttribute("open")) closedGroups.delete(key);
      else closedGroups.add(key);
    },
    true,
  );
  el("task").addEventListener("click", (ev) => {
    const target = ev.target instanceof Element ? ev.target.closest("[data-task-action]") : null;
    if (!target) return;
    const state = target.getAttribute("data-task-action") ?? "";
    const task = Number(target.getAttribute("data-task"));
    void taskAction("bbs_task_update", { task, state }, "Not changed");
  });
  el("task-comment-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    // The task on screen, not the address: the two differ only while a new task loads.
    const task = Number(el("task").querySelector("article[data-task]")?.getAttribute("data-task") ?? NaN);
    const area = /** @type {HTMLTextAreaElement} */ (el("task-comment-body"));
    const body = area.value.trim();
    if (!Number.isInteger(task) || !body) return;
    void taskAction("bbs_task_comment", { task, body }, "Not commented").then((ok) => {
      if (ok) area.value = "";
    });
  });
  el("audit-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    showAudit().catch((err) => showError(String(err instanceof Error ? err.message : err)));
  });
  window.addEventListener("hashchange", () => void route());
  // Page Visibility: a tab coming back into view re-reads at once when due.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refresh();
  });
  // Admin tab buttons, by their data attributes (render.js holds no handlers).
  el("view-admin").addEventListener("click", (ev) => {
    const target = /** @type {HTMLElement | null} */ (ev.target instanceof Element ? ev.target.closest("[data-admin-action]") : null);
    if (!target) return;
    const action = target.getAttribute("data-admin-action") ?? "";
    const handle = target.getAttribute("data-handle") ?? "";
    if (action === "cancel") pendingConfirm = null;
    else if (action === "confirm" && pendingConfirm && pendingConfirm.handle === handle) {
      void runAdminAction(pendingConfirm.action, handle);
      return;
    } else if (action === "reinstate" || action === "grant" || action === "remove") pendingConfirm = { action, handle };
    drawAdmin();
  });
  el("token-copy").addEventListener("click", () => copyToken());
  el("token-dismiss").addEventListener("click", () => dismissToken());
  el("user-add-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (adminBusy) return;
    const form = /** @type {HTMLFormElement} */ (el("user-add-form"));
    const data = new FormData(form);
    /** @type {Record<string, unknown>} */
    const args = { handle: String(data.get("handle") ?? "").trim(), kind: String(data.get("kind") ?? "agent") };
    const harness = String(data.get("harness") ?? "").trim();
    const role = String(data.get("role") ?? "").trim();
    if (harness) args.harness = harness;
    if (role) args.role = role;
    adminBusy = true;
    call("bbs_admin_user_add", args)
      .then((r) => {
        form.reset();
        showToken(r.handle, r.token, `${r.handle} added: token`);
        showError("");
        adminBusy = false;
        return showAdmin();
      })
      .catch((err) => {
        if (err instanceof SignedOut) signOut("Signed out: the board no longer accepts this session.");
        else showError(`Not added: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        adminBusy = false;
      });
  });
}

wire();
void start();
