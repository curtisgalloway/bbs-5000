// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0
// @ts-check

/**
 * The web view's sign-in page (`/signin`, issue #47, design §12): a pairing
 * code and the command that approves it, or a passkey (issue #54, the button
 * shows only when the browser has `PublicKeyCredential`). A browser that is
 * already signed in, a pairing that was approved and a passkey that was
 * accepted all go on the same way: `location.assign` to `/admin/` when the
 * query is exactly `?to=admin`, otherwise to the board at `/`. The address
 * comes from this fixed list, never from the query text itself, and a
 * fragment is not carried through sign-in.
 *
 * The page keeps no credential anywhere: the poll secret lives in a variable of
 * the pairing only (`signin.js`, never in web storage or the address) and is
 * useless once the code is used. The session is an HttpOnly cookie this script
 * cannot read.
 */

import { resetPasskeySignIn, wirePasskeySignIn } from "./passkey.js";
import { createApprovalSlot } from "./approval.js";
import { createPairing, el, post, SignedOut } from "./signin.js";

/** Show the sign-in card in its idle state, with a message if there is one. @param {string} [message] */
function show(message = "") {
  resetPasskeySignIn(el);
  const e = el("error");
  e.textContent = message;
  e.hidden = message === "";
}

/** Go on to where the person was headed: the admin area when asked for, else the board. */
function goOn() {
  const query = location.search;
  if (query === "?to=admin") location.assign("/admin/");
  else location.assign("/");
}

const pairer = createPairing({ show, approved: goOn, approvals: createApprovalSlot(el("pair-approval")) });

/** Already signed in? `/api/web/session` says (a plain 200 either way: no audit row for a signed-out load). */
async function start() {
  try {
    const s = await post("/api/web/session", {});
    if (s.signed_in) {
      goOn();
      return;
    }
  } catch (err) {
    if (!(err instanceof SignedOut)) {
      el("pair-status").textContent = "";
      show(`Could not reach the board: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
  }
  await pairer.begin("");
}

el("pair-new").addEventListener("click", () => void pairer.begin(""));
wirePasskeySignIn(el, async () => {
  pairer.stop();
  goOn();
});
void start();
