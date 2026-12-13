// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0
// @ts-check

/**
 * The web view's admin area (design §12): the Admin view (users, tokens, board
 * health), the audit log with filters, and Passkeys. A plain page with no build
 * step, apart from the board app, because it shows a token once and registers
 * keys: the guard tests read this file as it ships. A direct human client
 * (design §4): it calls `/api` with its session cookie, so what a person does
 * here is stored as `human` with `via = web`.
 *
 * Signing in is the sign-in page's (`/signin`, `signin-page.js`). With no
 * session, or on any 401 afterward, this page goes there with
 * `location.assign("/signin?to=admin")`, and the sign-in page sends the person
 * back here. The page keeps no credential anywhere: the session is an HttpOnly
 * cookie this script cannot read.
 *
 * All user text is rendered by `render.js` as text nodes. Nothing here makes
 * a sound. The admin view re-reads `bbs_admin_status` every 30 s while the tab
 * is visible, user actions sit behind an in-page confirm step, and a new token
 * is shown once in a panel (G5). The audit log is loaded on demand only: every
 * audit read writes an audit row (design §13).
 */

import { approvalList, auditTable, exportSummary, needsYou, passkeyList, userCards } from "./render.js";
import { cancelled, passkeysSupported, registerPasskey } from "./passkey.js";
import { startApproval } from "./approval.js";
import { el, post, SignedOut } from "./signin.js";

const REFRESH_MS = 5000;
/** The admin view re-reads this often while the tab is visible (G5; Curtis: "Poll every 30 s"). */
const ADMIN_REFRESH_MS = 30_000;

/** @type {{ handle: string, kind: string, admin: boolean, coordinator: boolean } | null} */
let me = null;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let timer;
/** The last admin status read, so a confirm step re-renders without a new read. @type {import("./render.js").AdminStatus | null} */
let adminStatus = null;
/** When the admin view last read the board (ms, this page's clock). */
let adminReadAt = 0;
/** The in-page confirm step that is open, if any (no confirm() dialogs). @type {import("./render.js").PendingConfirm} */
let pendingConfirm = null;
let adminBusy = false;
/** The Passkeys view's last read (null: load it on the next refresh), the passkey whose removal is being confirmed, and whether a passkey call is in flight. @type {{ passkeys: import("./render.js").Passkey[], can_register: boolean, note: string, approval?: { required: boolean, allow_synced: boolean, approvers: number } } | null} */
let passkeyData = null;
/** @type {string | undefined} */
let passkeyConfirm;
let passkeyBusy = false;

/**
 * Mark a passkey call in flight or finished. The view's buttons (add, remove, confirm) are
 * disabled while one is in flight, because a click then is ignored: the list is redrawn
 * before the call ends (it still reads the open approvals), so a button that looked ready
 * did nothing (issue #73).
 * @param {boolean} busy
 */
function setPasskeyBusy(busy) {
  passkeyBusy = busy;
  applyPasskeyBusy();
}

/** Disable or enable the Passkeys view's buttons to match `passkeyBusy` (also after each redraw). */
function applyPasskeyBusy() {
  const buttons = [el("passkey-add"), el("passkey-add-security-key"), ...el("passkey-list").querySelectorAll("button[data-passkey-action]")];
  for (const b of buttons) /** @type {HTMLButtonElement} */ (b).disabled = passkeyBusy;
}
/** The approval panel of a passkey removal that waits for a passkey (issue #54), while one is open. @type {ReturnType<typeof startApproval> | null} */
let removalApproval = null;
/** The approval panel of a gated admin action (issue #17), while one waits for a passkey. @type {ReturnType<typeof startApproval> | null} */
let adminApproval = null;

/**
 * Call one board tool on `/api`.
 * @param {string} tool
 * @param {Record<string, unknown>} [args]
 */
function call(tool, args = {}) {
  return post(`/api/${tool}`, args);
}

/**
 * Call a gated admin tool (issue #17). On a board that requires a passkey's
 * approval the board answers `approval_required`: the approving panel shows
 * here and the call waits for the signature. A tool that answers a token
 * (`redeem`) is then repeated with the secret approval id, which makes the
 * change and answers the token to this call alone (the approval id lives in
 * this function's variable and a request body, nowhere else); the others were
 * made by the signature itself, so its result is the answer. A board that does
 * not require approval answers the tool's own result at once.
 * @param {string} tool @param {Record<string, unknown>} args @param {boolean} redeem
 * @returns {Promise<Record<string, any>>}
 */
async function callGated(tool, args, redeem) {
  const r = await call(tool, args);
  if (r.status !== "approval_required") return r;
  showError("");
  const panel = el("admin-approval-panel");
  const run = startApproval(String(r.approval), panel);
  adminApproval = run;
  const value = await run.done;
  if (adminApproval !== run) throw new Error("the approval was dropped");
  adminApproval = null;
  panel.replaceChildren();
  if (!value) throw new Error("the approval did not go through, so nothing was done");
  return redeem ? call(tool, { ...args, approval: String(r.approval) }) : value.result;
}

/** @param {string} text */
function showError(text) {
  const e = el("error");
  e.textContent = text;
  e.hidden = text === "";
}

/**
 * Leave this page for the sign-in page, which comes back here. For an explicit
 * sign-out or a 401 (`SignedOut`): a network or server error keeps the session
 * (review n2). What the page drew belongs to the session that just ended, so it
 * is cleared first, in case the browser keeps the page for its back button.
 */
function signOut() {
  me = null;
  if (timer) clearTimeout(timer);
  dismissToken();
  adminStatus = null;
  adminReadAt = 0;
  pendingConfirm = null;
  passkeyData = null;
  passkeyConfirm = undefined;
  removalApproval?.stop();
  removalApproval = null;
  adminApproval?.stop();
  adminApproval = null;
  el("admin-approval-panel").replaceChildren();
  el("passkey-approval").textContent = "";
  el("passkey-pending").replaceChildren();
  el("passkey-list").textContent = "";
  el("passkey-note").textContent = "";
  el("passkey-add-form").hidden = true;
  el("admin-needs").replaceChildren();
  el("admin-users").replaceChildren();
  el("admin-export").replaceChildren();
  el("audit").replaceChildren();
  location.assign("/signin?to=admin");
}

/** Show the signed-in page for the person the board named. @param {{ handle: string, kind: string, admin: boolean, coordinator: boolean }} who */
async function enter(who) {
  me = who;
  el("loading").hidden = true;
  el("nav").hidden = false;
  el("me").hidden = false;
  // The Admin view is only for the human admin (G5); the board refuses everyone else anyway.
  el("nav-admin").hidden = !who.admin;
  el("me-label").textContent = `Signed in as ${who.handle} (human${who.admin ? ", admin" : ""}${who.coordinator ? ", coordinator" : ""})`;
  // The audit view stays visible: only people sign in here, and design §13
  // opens the audit log to people and coordinators.
  showError("");
  await route();
}

/**
 * Find out whether the cookie holds a session: `/api/web/session` says, and
 * when it does not, the page goes to sign in. A 401 from `bbs_whoami`
 * afterward (the session ended meanwhile) does the same.
 */
async function start() {
  let who;
  try {
    // The check is a plain 200 either way (no 401, no audit row for a signed-out load).
    const s = await post("/api/web/session", {});
    if (!s.signed_in) {
      signOut();
      return;
    }
    who = await call("bbs_whoami", {});
  } catch (err) {
    if (err instanceof SignedOut) signOut();
    else {
      el("loading").hidden = true;
      showError(`Could not reach the board: ${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }
  if (who.kind !== "human") {
    // Design §4: only a person's own words are `human`; a web session is always a person's.
    el("loading").hidden = true;
    showError("The board did not answer as a person. Sign out and try again.");
    el("me").hidden = false;
    return;
  }
  await enter(who);
}

/** The sign-out button: end the session on the board (which clears the cookie), then go to sign in. */
async function endSession() {
  try {
    await call("bbs_web_sign_out", {});
  } catch (err) {
    if (!(err instanceof SignedOut)) {
      showError(`Not signed out: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
  }
  signOut();
}

/** The view named by the location hash: Admin for the admin by default, Audit for anyone else. */
function parseHash() {
  const hash = location.hash.slice(1);
  if (hash === "passkeys" || hash === "audit") return { view: hash };
  if (hash === "admin" && me?.admin) return { view: "admin" };
  return { view: me?.admin ? "admin" : "audit" };
}

async function route() {
  if (!me) return;
  const { view } = parseHash();
  for (const v of document.querySelectorAll(".view")) {
    /** @type {HTMLElement} */ (v).hidden = v.id !== `view-${view}`;
  }
  for (const a of document.querySelectorAll("#nav a")) {
    if (a.getAttribute("data-view") === view) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  // The Passkeys view reads once per visit (and after each change), not every few seconds.
  if (view === "passkeys") passkeyData = null;
  await refresh();
}

/**
 * Refresh the open view, then schedule the next check. Skipped while the tab is
 * hidden. The audit view is loaded on demand only: every audit read writes an
 * audit row (design §13).
 */
async function refresh() {
  if (timer) clearTimeout(timer);
  if (!me) return;
  if (document.hidden) {
    timer = setTimeout(() => void refresh(), REFRESH_MS);
    return;
  }
  try {
    const { view } = parseHash();
    if (view === "passkeys") {
      // The waiting requests are re-read on every check, so the time left stays true.
      if (!passkeyData) await showPasskeys();
      else await showApprovals();
    } else if (view === "audit" && el("audit").childElementCount === 0) await showAudit();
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
      signOut();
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

/** Read the board's admin status (a read the board does not audit) and draw it. */
async function showAdmin() {
  adminStatus = await call("bbs_admin_status", {});
  adminReadAt = Date.now();
  el("admin-updated").textContent = `Read at ${new Date(adminReadAt).toLocaleTimeString()}; re-read every 30 seconds while this tab is visible.`;
  drawAdmin();
}

/** Draw the Admin view from the last status read and the open confirm step. */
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
      const r = await callGated("bbs_admin_reinstate", { handle }, true);
      showToken(r.handle, r.token, `${r.handle} reinstated: new token`);
    } else if (action === "grant") {
      await callGated("bbs_admin_coordinator_grant", { handle }, false);
    } else if (action === "remove") {
      await callGated("bbs_admin_coordinator_remove", { handle }, false);
    }
    pendingConfirm = null;
    showError("");
    await showAdmin();
  } catch (err) {
    if (err instanceof SignedOut) signOut();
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
  await showApprovals();
}

/** Read and draw the person's open approval requests (issue #19); nothing is drawn when there are none. */
async function showApprovals() {
  const r = await call("bbs_approvals", {});
  const list = approvalList(document, r.approvals, Date.now());
  el("passkey-pending").replaceChildren(...(list ? [list] : []));
}

/** Draw the Passkeys view from the last read and the open confirm step. */
function drawPasskeys() {
  if (!passkeyData) return;
  replace(el("passkey-list"), passkeyList(document, passkeyData.passkeys, passkeyConfirm));
  applyPasskeyBusy();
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
  setPasskeyBusy(true);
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
    if (err instanceof SignedOut) signOut();
    else if (cancelled(err)) passkeyStatus("Cancelled: no passkey was added.");
    else passkeyStatus(`Not added: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    setPasskeyBusy(false);
  }
}

/** Remove one passkey after the in-page confirmation. @param {string} id */
async function removePasskey(id) {
  if (passkeyBusy) return;
  setPasskeyBusy(true);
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
    // This browser's own session was made by the passkey: it ended with it. Go to sign in, with no error.
    if (r.ended_current) {
      signOut();
      return;
    }
    passkeyStatus("Passkey removed.");
    await showPasskeys();
  } catch (err) {
    if (err instanceof SignedOut) signOut();
    else {
      passkeyConfirm = undefined;
      passkeyStatus(`Not removed: ${err instanceof Error ? err.message : String(err)}`);
      await showPasskeys().catch(() => {});
    }
  } finally {
    setPasskeyBusy(false);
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
  el("audit-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    showAudit().catch((err) => {
      if (err instanceof SignedOut) signOut();
      else showError(String(err instanceof Error ? err.message : err));
    });
  });
  window.addEventListener("hashchange", () => void route());
  // Page Visibility: a tab coming back into view re-reads at once when due.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refresh();
  });
  // Admin view buttons, by their data attributes (render.js holds no handlers).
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
    callGated("bbs_admin_user_add", args, true)
      .then((r) => {
        form.reset();
        showToken(r.handle, r.token, `${r.handle} added: token`);
        showError("");
        adminBusy = false;
        return showAdmin();
      })
      .catch((err) => {
        if (err instanceof SignedOut) signOut();
        else showError(`Not added: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        adminBusy = false;
      });
  });
}

wire();
void start();
