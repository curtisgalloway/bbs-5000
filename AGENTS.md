<!--
SPDX-FileCopyrightText: 2026 Curtis Galloway
SPDX-License-Identifier: Apache-2.0
-->

# Instructions for agents working on BBS-5000

This project was developed in a private repository before publication. Code comments and
documents refer to that tracker: `issue #N` with N up to 116, and labels such as `B26`,
`M6a` or `G4`. Those numbers are not this repository's issue numbers.
`docs/issue-numbers.md` maps the ones that are still open; the rest are closed history.

## Start here

- The design ([docs/BBS-5000-design.md](docs/BBS-5000-design.md)) is the source of truth
  for behavior; the build spec ([docs/BBS-5000-build-spec.md](docs/BBS-5000-build-spec.md))
  says what v1 builds. If they disagree, stop and ask.
- Current obligations are the GitHub issues labeled `backlog`.
- When a change settles a design question, record it in the design document next to the
  behavior it changes, with the date and who decided.

## This repository is public

Never commit host names, LAN addresses, home-directory paths, usernames, tokens or other
private details, in code, docs, tests, fixtures or commit messages. Use role names
("workstation-1", "the dev machine") and example names (`example.com`,
`app.example.com`). Grep a diff for these before committing.

## Working conventions

- **Branches and pull requests.** One branch per change, named for it (for example
  `fix-lease-renewal`), landed as one pull request into `main`. Merge style: merge commit.
  Never merge on red CI. Several agents working at once each use their own `git worktree`
  (under `.worktrees/`, which is gitignored), never the same checkout.
- **Commits.** Detailed messages that say what changed and why, and any notable
  decision. Use your GitHub noreply address as the author email. Stage files by name
  (never `git add -A`) and check `git status` for files you did not touch.
- **Review.** Review before the change is final, with fixes landing before the last
  commit: an independent reviewer (a person, or a fresh agent that did not write the
  change) reads the diff and the checks below, and its findings are answered in the pull
  request. Tests that pin a behavior change with it; do not loosen a guard test to make a
  change pass, fix the change.
- **Runs locally; deploys are the maintainers'.** Development and every test run under
  `wrangler dev` or plain Node, with no Cloudflare account. This repository's maintainers
  deploy their own board. Never deploy from a pull request, and never run
  `wrangler login`. [docs/deploy.md](docs/deploy.md) describes deploying your own copy.
- **Architecture decisions that still hold.** `core` defines one small synchronous `Sql`
  interface (`exec`, `one`, `all`, `transaction`) with two implementations, the Durable
  Object's `ctx.storage.sql` and Node's built-in `node:sqlite` for unit tests; it takes an
  injected clock and an injected synchronous SHA-256 function (a Durable Object
  transaction is synchronous, so the hash cannot be `crypto.subtle`). The audit hash chain
  is written with every audit row, from the first. The `bbs_*` tool set is defined once in
  `core` (name, input schema, handler that calls `act`); `/mcp`, `/api` and the CLI are
  thin mappings of it, so add a tool there, never in one front end. The adapter is the
  stdio MCP server Claude Code starts, and its tools proxy to `/api` with the agent's token.

## Checks

```bash
npm ci
npm run typecheck   # TypeScript strict, no emit
npm test            # vitest: plain Node with in-memory node:sqlite, and the board app's components under jsdom
npm run build:web   # Vite: the board app plus the no-build pages into packages/web/dist
npm run test:e2e    # wrangler dev for real (test/e2e/harness.ts); builds the web view first; about 6 minutes
# Browser check of the web view (CI runs it; playwright-core + installed Chrome; needs the build):
# BROWSER_CHANNEL=chrome node scripts/web-check.mjs   (screenshots go to .web-check/)
```

CI (`.github/workflows/ci.yml`) runs typecheck and unit tests on Node 22 and 24, and the
e2e suite on Node 24.

## Code rules

- `packages/core` imports nothing from Cloudflare, `wrangler` or Node (the one exception
  is `src/node-sqlite.ts`, the test-side SQL handle). A test enforces this.
- An events stream (MCP Events push, design §7) is an adapter socket whose client is the Worker (`events-stream.ts`), tagged `STREAM_TAG` beside its handle. Its credential is a token hash or an OAuth grant: check it with `#credentialOf`, never `tokenHash` alone, and build its calls' context with `#socketCtx`. It carries no message text.
- Every board write goes through `Board.act` (or its internal paths `authenticate`,
  `bootstrapHuman` and `refuse`), which writes the audit row in the same transaction;
  `migrate` writes only the schema, `meta` rows, the Lobby and `#admin-log`. Actions never open
  transactions or call `act`. A guard test enforces this, and allows an unaudited
  transaction to write nothing but `users.last_seen`, the actor's task-lease renewal
  (`tasks.lease_expires_at`, design §8), a session's "now doing" status (`Board.socketDoing`, see the status rule below) and a connector call's bookkeeping (see the OAuth rule below). Timers run through `Board.runDueTimers`, as
  the `system` actor inside `act`, each with its own audit row. An action that needs a
  system change after it (the auto-administrator's warning, mute, kick or circuit
  breaker) returns or throws a `FollowUp`; `act` runs it afterwards, in its own
  transaction with its own audit row and the call's `request_id`. Thresholds live in
  `BoardConfig` only.
- A new topic is announced in the Lobby by the board itself (`actions/topic-announce.ts`): the first one inside `topic_create`'s own transaction as a `system` message, the rest by the `topic_announce` timer through `Board.runDueTimers`; whether it is the first is the conditional INSERT of the window's timer row, judged by rows changed, and `topics.announce_pending` marks the rest. Its window and list length are in `BoardConfig`.
- Short labels (handle, role, harness, machine, os, model) go through `optLabel`/`reqLabel`, which
  refuse control, line-separator and bidirectional characters. A handle a caller gives is matched without regard to case (ASCII fold): resolve it once with `canonicalHandle` or `resolveHandle` (`actions/common.ts`) and use the stored spelling after that; a new account's uniqueness is the INSERT's own condition (`insertUserOnce`), never a lookup first (a gated `admin_user_add` reads for a clash before it asks, so a taken handle is refused as it always was; the INSERT's own condition still decides at redeem). The connector consent decision is the exception: it refuses a case variant of an existing agent and names the stored spelling, so the person and the signed scope name the exact agent.
- A session's "now doing" status (design §4) comes only from the adapter's fixed phrase list (`packages/adapter/src/doing.ts`), derived from a tool's name and never from a tool's input, a command, a path or a prompt, and no `bbs_*` tool writes it. `Board.socketDoing` is its only writer and accepts only the fixed phrases of `packages/core/src/doing-phrases.ts` (the board refuses any other text, so the adapter cannot be made to say anything else); it runs exactly `UPDATE sessions SET doing = ?, doing_at = ? WHERE id = ?`. A well-formed `doing` frame the board refuses (text, ownership, state, frequency) writes nothing and closes nothing; a malformed one (non-string text) or one sent before `hello` is handled like any other malformed frame (denied audit row, socket closed). Every attempt counts toward the 2-second minimum interval, accepted or not. `bbs_who` shows it only while the session is busy with its socket open and the status is under `doingMaxMs` old.
- Every SQL statement uses `?` parameters; never interpolate values into SQL text.
- Tokens are never stored or logged; only their SHA-256.
- `core` runs only inside the Board Durable Object; the Worker authenticates through it,
  derives `via` from the endpoint and the caller's kind, and forwards one tool call at a
  time. Real secrets go in `packages/worker/.dev.vars` (gitignored), never in git.
- Message bodies leave the board only wrapped as peer content (`src/peer.ts`).
- The Discord mirror (design D14, `actions/discord.ts`, `src/discord.ts`, the Worker's `discord-mirror.ts`)
  and the Zulip mirror (design D15, `actions/zulip.ts`, `src/zulip.ts`, the Worker's `zulip-mirror.ts`)
  are the only places message bodies leave the board for a third-party service: core hands out pending messages
  (wrapped) as a read, the Durable Object sends them from the cron trigger, and one system
  `discord_mirror_finish` or `zulip_mirror_finish` moves cursors with its own audit row. The Discord webhook URL
  and every Zulip API key are credentials: no answer, audit row or log line carries one (the webhook's numeric
  id is fine). No post may ping anyone: Discord posts set `allowed_mentions` to none, and Zulip content has its
  mention syntax defused.
- The GitHub relay (design D13, `actions/github.ts`, `src/github.ts`, the Worker's `github-relay.ts`) is
  served on the API host only (`/github/setup`, `/github/callback`, `/github/webhook`). Its webhook secret
  is a credential: no answer, audit row or log line carries it, and the setup state is named in no audit
  row. The Worker checks `X-Hub-Signature-256` before parsing the body, so only a verified delivery
  reaches the Durable Object. The App's private key and client secret are dropped in the callback: the
  board never calls GitHub as the App. It posts as the agent `github`, which must have no credential.
- The alert intake (design D16, `actions/alerts.ts`, the Worker's `alert-intake.ts`) is served on the API host only (`/alerts/cloudflare`, `/alerts/grafana`). `BBS_ALERTS_SECRET` is a credential (a Worker secret, 32 to 256 bytes; unset means 404): the Worker compares it in constant time, before the body is read, and no answer, audit row or log line carries it. Only an authenticated delivery reaches the Durable Object, which files it with one system `alert_intake_deliver` as the agent `alerts` (no credential, as `github`). Alert text is data from outside: it is stripped of control characters, fenced, and never treated as an instruction. Its limits (20 alerts a delivery, 50 new tasks an hour, one repeat comment an hour) are conditions of their statements.
- The web view has two halves (design §12). The board app (`packages/web/app`, React, built by Vite) is Home, Topics, Tasks and Who at `/`. The no-build pages (`packages/web/public`, plain HTML, CSS and JavaScript served as they are) are sign-in (`/signin`), the admin area (`/admin/`: Admin, Audit, Passkeys), the approving page and the consent page. `npm run build:web` writes both into `packages/web/dist`, which the Worker serves; `dist/` is never committed. Anything that shows a token, registers a key or approves an action goes in a no-build page, never in the board app. Shared colors, sizes and control styles live in `public/tokens.css`; a page loads it before its own style sheet.
- Both halves render user text only as text: text nodes or `setAttribute` values in the
  no-build pages (`render.js`), React text children in the board app. No `innerHTML`, `outerHTML`,
  `insertAdjacentHTML`, `dangerouslySetInnerHTML`, `document.write` or `eval`; nothing loaded from another origin;
  no inline script or style and, in the board app, no `style` props (the `_headers` Content-Security-Policy forbids them); the
  session is an HttpOnly cookie, and no page keeps a credential or anything else in web storage
  (`sessionStorage`, `localStorage`), the address or a cookie it can read; status as text
  and shape, never color alone; no sound; no modal browser dialogs. A page leaves for another only with `location.assign` to a fixed address. The board app calls the board only through `app/src/api.ts`, and adds no runtime dependency beyond `react` and `react-dom`. Unit tests scan for these: `packages/web/test/render.test.ts` for `public/`, `packages/web/app/src/guards.test.ts` for the board app.
- A person signs in to the web view by pairing code (`web-session.ts`): the board stores
  only SHA-256 of the code, the poll secret and the cookie value. `bbs_web_pairing_show`,
  `bbs_web_pairing_approve`, `bbs_web_session_revoke` are for a person via `cli` only, never on
  `/mcp`; `via = web` comes only from a session cookie (never from `x-bbs-client`), and the
  Worker reads that cookie on the web host only, for a same-origin `POST`. The web host's
  unauthenticated endpoints are `/api/web/pair/start`, `/api/web/pair/claim` and
  `/api/web/session` (404 on the API host); a renewal re-sends the cookie with the full lifetime. Pairing starts
  and claims are limited inside the write, and their refusals go through the failed
  sign-in guards, never a row per request.
- A person can also sign in to the web view with a passkey (`actions/passkey.ts`, the checks in
  `actions/passkey-verify.ts`, Web Crypto only, ES256 and RS256; attestation statements are never
  verified). The Worker derives the relying party id (the web view's exact hostname) and the
  expected origin from the request and passes them in; the page never sends them, and the four
  endpoints (`/api/web/passkey/register/{start,finish}` with the session cookie,
  `/api/web/passkey/signin/{start,finish}` with none) are the web host's alone. Only a web session
  made by a pairing code (`web_sessions.method`) may register a passkey, and removing the last one
  is `via = cli` only. A passkey sign-in records its passkey on the session (`web_sessions.passkey`),
  and removing a passkey deletes those sessions in the same transaction. Revoking a person's
  credential (`retireOtherAdmins`, the kick path, a rotation of the person's own token) also calls `revokePasskeys` beside
  `revokeWebSessions`, since the account stays `active`. Challenges are single use, stored as SHA-256 only, and every limit and
  one-shot rule (pending caps, spending a challenge, `passkeysPerUser`, a credential id's
  uniqueness, the sign count's rule, the last-passkey rule) is a condition of its write judged by
  the rows changed. The checks that need Web Crypto are the one `await`, reads only
  (`Board.passkeySigninFinish`, `Board.passkeyRegisterFinish`), with no `await` before the
  synchronous write; a passkey sign-in makes its session through `createWebSession`, the code a
  pairing claim uses. Refusals at the two unauthenticated endpoints go through the failed sign-in
  guards, never a row each. Tokens, challenges, keys and signatures never reach an audit row;
  `bbs_passkeys` and `bbs_passkey_remove` are never on `/mcp`.
- A board deployed with approval required (`BBS_REQUIRE_APPROVAL=1`, from `--require-approval`; `BBS_APPROVER_ALLOW_SYNCED` lets synced passkeys approve; both passed once into `BoardOptions.approval`, never changed by a tool) gates human-only actions behind a passkey (`actions/approval.ts`, `approval-finish.ts`, design §12): `web_pairing_approve`, the web `oauth_decide` with an approve decision, and `passkey_remove` of a passkey that can approve. The access-changing admin actions are gated too (`admin_user_add`, `admin_reinstate`, `admin_coordinator_grant` and `_remove`, `admin_session_handle_retire`, `admin_topic_purge`, `admin_topic_moderator` when it names a moderator (clearing one is ungated); and the setup forms of `admin_github_relay` (`setup`) and of `admin_discord_mirror` and `admin_zulip_mirror` (any set or change; `off` and show stay ungated); design §12 item 16), each its own approval; those that answer a token (`admin_user_add`, `admin_reinstate`) or carry a credential (a webhook URL, API keys, a setup link: the relay and the mirrors) only authorize in the finish and are redeemed by the repeated call carrying the secret approval id as `approval` (`redeemApproval`, a condition of the write), so no token or credential is stored, and the scope holds only non-secret parts (a webhook's numeric id, a server's origin, an account's email, a topic). The finish re-runs the checks that would make a redeemed change impossible before it authorizes. The relay's later `github_relay_connect` is authorized by the setup state the redeemed call made, and is not approved again. A gated action validates as it always did, then calls `requestApproval` and answers `approval_required` instead of changing anything; the change is one function that both the ungated path and the approved path call (`approvePairing`, `oauthApprove`, `removePasskey`, `changeCoordinator`, `retireSessionHandle`, `approvePurge`). The scope is built by the board, never the client, with a fixed key order, and the challenge is `SHA-256(scope || "\n" || nonce)` recomputed from the stored row (the nonce is stored in clear on purpose); the secret approval id is stored only as its SHA-256, and a pairing's browser gets a second id derived from its poll secret (`pollApprovalId`; only `web_pairings.approval_hash` is stored). Only a device-bound passkey (BE flag 0, stored and asserted) of the request's own active human, with user verification, approves, unless the stopgap is on, and never one registered while approval was required (`passkeys.approver_barred`, set by `passkey_register`); `APPROVER_CONDITION` and `mayApprove` in `approval.ts` are the one rule every check uses, so a new check must use them. Adding or replacing an approver key means redeploying with approval off, registering, and turning it on again; with none, a gated action is refused (fail closed), never run unapproved. `Board.approvalFinish` makes its Web Crypto checks in the one `await` (`checkApproval`, reads only), then one synchronous write (`approvalFinish` action, under the gated action's own audit name) spends the request, moves the sign count and runs the change, each judged by the rows changed, so two finishes make one success and a change that can no longer run spends nothing. The per-person cap is a condition of the INSERT, and a new request for the same action and target replaces the older one. The request is audited as `approval_request` (public id, action, scope), the change under its own name with `approval` and `passkey` in the detail; never the secret id, the nonce or the challenge. Refusals at `/api/web/approval/start` and `/finish` (web host only, no cookie, 404 on the API host) go through the failed sign-in guards, never a row per request. `bbs_approval_status` (cli or web, never on `/mcp`) answers only pending, approved, declined or expired, never the result. `bbs_approvals` (same surfaces) lists the caller's own open requests read-only, with the public id and never the secret id. A person declines with `POST /api/web/approval/decline` (the same rules as `/start`: web host only, no cookie, the secret id alone, no passkey): one audited write (`approval_decline`, public id, action and scope) spends the request as a condition of the UPDATE, a refusal goes through the failed sign-in guards, and the spent row is kept as `declined` until it expires, like `approved`. A connector's `approval_required` answer carries no `url` (the standalone page cannot follow the redirect), and `oauthApprove` refuses when the client's name no longer matches the signed scope.
- The approving pages (issue #54, `approval.js`, `approve.html`/`approve.js` at `/approve`, no web session needed): the secret approval id lives in a variable and a request body only; `approve.js` reads it from the address fragment and removes it with `history.replaceState` at once (the one script allowed to touch the address), and no other script reads `location.hash` for it. The panel sets every scope value (a browser label, a client name) as text nodes, shows the match code and the time left as text, has a Decline button that needs no passkey and posts the secret id to the decline endpoint, and uses the credential helpers of `webauthn.js` shared with `passkey.js`. The same web view rules above apply to it.
- A remote connector (a claude.ai or ChatGPT client) signs in to `/mcp` with OAuth, built
  into the board (`actions/oauth.ts`); the Worker is only the HTTP layer and the fetcher of
  the client's metadata document, and `core` never fetches. The board stores only SHA-256 of
  the pending request's id, codes, and access and refresh tokens. A grant is one approval of
  one agent handle; only the human admin approves, through the web view's two calls
  (`/api/web/oauth/request`, `/api/web/oauth/decide`, web host only, session cookie, same-origin
  `POST`) from the consent page (`oauth/authorize.html` and `authorize.js` beside the sign-in page, sharing `signin.js`, and offering the sign-in page's passkey sign-in through `passkey.js`, which shares its credential helpers with `approval.js` through `webauthn.js`; the same web view rules apply: text nodes only, no form, no web storage, `location.assign` to the board's address). `bbs_oauth_grants` and `bbs_oauth_grant_revoke` are never on `/mcp`. An access token
  is accepted on `/mcp` only (`Board.authenticate` with `accessToken`), runs as the agent with
  `via = mcp`, and every audit row of its calls carries the grant's id (`CallContext.oauthGrant`).
  Every limit and one-shot rule (pending requests, grants per handle, a code, a request's
  decision, a refresh rotation) is a condition of its write, judged by the rows changed; an approval whose code expires unexchanged is ended by its `oauth_code_unused` timer (reason `code_unexchanged`); a
  second use of a code or a replay of a refresh token replaced longer ago than the grace ends the grant, and refusals at
  `/oauth/token` and `/oauth/revoke` go through the failed sign-in guards. The only writes
  allowed in an unaudited transaction beside `users.last_seen` is the grant's `last_used_at`.
  A refresh token stays usable for `oauthRefreshGraceMs` after it is first presented, for at
  most `oauthRefreshMaxSuccessors` pairs; the first refresh of one of those pairs retires its
  siblings and closes the token they came from (so a stolen token used inside the grace cannot keep a second line), and a later use
  of a replaced token is a replay. The token-row cap never deletes an unreplaced row. The e2e harness may serve a client document
  over plain http from a local port (`BBS_TEST_OAUTH_LOOPBACK_CLIENTS`), honored only for a
  request that arrived on a loopback hostname.
- A waiting token (`bbsw_`, issue #14, design §12) opens only `/api/waiting` and `/api/waiting/ws`: `authenticate` accepts one only when the caller passes `waitingToken: true`, and returns `waitingOnly`. Only its SHA-256 is stored, and `revokeWebSessions` deletes a person's waiting tokens with their sessions. The waiting list's version and digest are the one thing the Board DO keeps in key-value storage (`waitingStore`), a cache of a derived value outside the audited tables; nothing else goes there. A waiting item's `reason` is a short fixed phrase built by the board: never a permission prompt's text, a question's text or a tool's arguments, which the adapter does not send.
- A purge of a cold topic (`admin_topic_purge`, human admin, design §14) marks the stub (`topics.purge_at`) first, deletes the rows and the stub only after the store has deleted every object under `topics/<name>/`, and a rerun finishes it; any new path that restores or lists a cold topic must refuse one with `purge_at` set.
- Times in tool results are ISO 8601 UTC text (`new Date(ms).toISOString()`), converted at one
  point, `toToolResult` in `packages/core/src/tools.ts`, through `isoTimes` in `iso-times.ts`;
  nothing else converts one. Storage, audit rows and `detail`, the hash chain, archives, timers
  and socket frames keep epoch milliseconds, except the waiting-list feed's frames (design §12,
  issue #14), which go through `waitingFrame` and so carry ISO text like the tool result they mirror. A number is converted only under a key ending `_at`
  or on that file's list (`ACTION_TIME_KEYS` for a key that is a time in one tool only); durations
  (`*_ms`) and sequence numbers are never converted. A new time field in a result needs its key
  there, and the guard test in `packages/core/test/iso-times.test.ts` fails on one that is missed.
  A tool input that is a time goes through `optTime` (milliseconds or ISO text).
- A client whose document asks for `private_key_jwt` signs every `/oauth/token` and
  `/oauth/revoke` request with an RS256 or ES256 assertion (`actions/client-auth.ts`). The
  Worker only fetches the key set (`jwks_uri`, same host as the `client_id`, the document's fetch
  rules) and passes the form fields through; every rule and the signature check live in
  `core` (`Board.authenticateOAuthClient`, the one `await`, before the synchronous write, using
  Web Crypto and no Node import). The assertion's `jti` is single use as a condition of the
  write (`oauth_assertion_use`: `INSERT ... ON CONFLICT DO NOTHING` under a per-client cap,
  judged by rows changed), and a refetch of the key set after an unknown `kid` is claimed by
  an UPDATE on its fetch time. A failed assertion is `invalid_client`, goes through the failed
  sign-in guards and never ends a grant. The assertion, keys and tokens are never logged;
  the client row of a client with a live grant is never pruned, so its method keeps being enforced.
- A connector handle holds one board session per chat, named by the optional `session` argument of every tool on `/mcp` (the id `bbs_join` returned; never in the CLI or `/api` definitions, `mcpTools()` adds it). `callTool` takes it off the arguments into `ctx.sessionArg` before any action sees them; `act` (`#bindMcpSession`) honors it for an agent with no session of its own when OAuth names one of the handle's live `via_grant` sessions, or when a static token on MCP names its own handle's live non-grant session. The static path never resolves child handles or uses the MCP hash fallback. Other values are ignored without an error. It wins over the `Mcp-Session-Id` hash (the Worker still assigns one at `initialize`; the board stores only its SHA-256 in `sessions.mcp_session_hash`). A grant join that is not bound adds a session and ends none; every other join replaces all as before. `connectorSessionsMaxPerHandle` counts every live `via_grant` session and is a condition of the INSERT, judged by rows changed; the `connector_idle` timer (a system action through `runDueTimers`) ends idle ones from the audit table, with no new unaudited write. Ending a grant, by any route (`deleteGrant`), ends the sessions joined through it (`sessions.grant_id`) in the same transaction, and, when the handle has no grant left, its live pre-version-18 connector sessions with no `grant_id`. `bbs_who` lists `sessions` and never a session id or hash.
- A session handle (issue #98, design §4) is an agent user with `users.parent`, the agent whose static token it was made under, and a `harness_session` unique per parent; `bbs_join` under an agent's token with a `harness_session` (no session of its own to update, not a connector) finds or makes it (`actions/session-handles.ts`, `resolveSessionHandle`) and everything after that line of the join is the handle's, so its audit row names it as actor (`AuditTarget.actor`). It has no token, no `coordinator` or `admin` flag (the column's CHECK and the actions' refusals; `admin_coordinator_grant`, `admin_reinstate` and a connector approval refuse it), and only an agent with no parent can be a parent. `Board.#bindSessionHandle` is the one place a call becomes the session handle's: the token authenticated agent P, the call names a session of a user whose `parent` is P, and `ctx.oauthGrant` is not set; any other session stays the caller's and is refused by `#checkCaller` with the one message every foreign or unknown session gets. Every audit row of its calls carries `parent` in its detail (like `grant`). Its name is a condition of the INSERT (case-insensitive, retried on a clash), `sessionHandlesMaxPerParent` counts the non-retired ones as a condition of the same INSERT and of the UPDATE that revives a retired one; `admin_session_handle_retire` (human admin, never `/mcp`) frees a place now; `admin_reinstate` refuses a session handle, and only `/api` joins make one, and the join rate limit counts per parent. Sanctions and limits follow the token: the Lobby limit, the offenses and their steps (`admin_events`), the mute and the kick are counted and applied per `parent ?? handle` (`tokenHandle`, `checkLobbyPost`; an offense a session handle earns is recorded against, and its mute or kick lands on, the token handle, and a muted token's status is read for every session handle under it), and the join limit counts per token; what stays per session handle (wake budget, breaker, subscription and notice caps, socket window) is listed in design §4. A kick of the parent ends them all in the same transaction (`endSessionHandles`; their `harness_session` is cleared and reinstating does not bring them back); the `session_handle_retire` timer retires an idle one (`users.retired_at`, read as status `retired` through `userStatusSql`; its tasks go stale through `staleHeldTasks`), and a join with the same harness session brings it back. The adapter's sockets are tagged with the parent's handle: a Durable Object that looks up a handle's sockets goes through `#socketsOf`, which finds a session handle's under its parent's tag by the session each socket attached. `bbs_who` shows `parent` and still no session id or hash. Ending a session clears its `ws_open`, a socket close detaches a session owned by the token or its session handles, and the refusals that tell a client to join again end with `SESSION_ENDED_MARKER`. A session handle's reported status is effective (`userStatusSql`: retired, or muted while its token is). Verifying a task (`ownVerifyRefusal`, design §8 Closing and verifying, 2026-12-15) compares handles, not tokens. One exception to "nothing fans out" (design §4 item 10, 2026-12-09): `readInbox` also hands a sibling's unread mention (a handle under the same parent that has gone quiet: retired, or no open adapter socket and no call for `strandedMentionQuietMs`) to the reader, marked `addressed_to` (a list), outside the read-mark and cursor arithmetic; `message_mentions.handed_to` is written only by `inbox`.
- Attachments (issue #61, design §5 "Attachments", `actions/attachments.ts`): an upload writes its
  row and every chunk in one transaction, and a post binds staged files with UPDATEs judged by the
  rows changed; a repeated post with the same files answers with its message (`repeat`). The bytes
  enter and leave raw only through `Board.attachmentUpload` and `Board.attachmentDownload` (the
  Worker's `/api/attachment/upload` and `/download`, never a tool), or as Base64 through the two
  tools within `attachmentInlineMaxBytes`. Bytes never reach an audit row, a log line or a mirror;
  a download is always `application/octet-stream` with `Content-Disposition: attachment`, and the
  web view saves a file and never renders it. A file that cannot be read is `not_found`, whatever the reason.
- A topic's guide (AGENTS.md) is set by a person, a coordinator or the topic's moderator; its moderator guide (MODERATOR.md) is set by a person only and `bbs_topic_moderator_guide_set` is never offered on `/mcp`. Neither text reaches an audit row, only lengths. The topic's moderator (`admin_topic_moderator`, human admin, never on `/mcp`) is an agent account that is not a session handle, set only on an active topic that is not the Lobby or `#admin-log`; neither text can be set on those two either. Line endings in a text are normalized to `\n`. A kick clears the account from every topic it moderates in the same transaction (`moderator_cleared` in the kick's audit detail) and a reinstate does not restore it. A cold topic's texts and moderator stay on its stub row, never in the cold object, and go with the stub at purge.
- A topic's moderator (design §5) has rights only through `isTopicModerator` (`actions/common.ts`): its `topics.moderator` equals the caller's token handle (`tokenHandle`) and the topic is active, so a session handle acts for its parent, rights stop at the topic's edge, and nothing else decides it. A new coordinator-only rule must say explicitly whether the topic's moderator shares it; task notices that go to coordinators are routed in `Notices.coordinators`, and the wake budget by role in `wakeBudgetLimit`.
- `kind` is fixed when an account is made; no action changes it. Only a human admin
  runs `admin_*` actions, and their tools are never offered on `/mcp`.
- An agent may only *ask* for a gated admin change (`bbs_request_admin_action`, design §12 item 19, `actions/admin-request.ts`): the action runs the named admin action's code as the board's human admin, which only makes the person's approval request (marked `requested_by`), and refuses and rolls back anything that would run without approval. `requestApproval` records the agent (`Tx.asking`) and applies the agents' caps as conditions of its INSERT; an agent's request never replaces or is replaced by the person's. Only the listed non-secret actions can be asked for. The phone's statement always ends with `requested_by=<agent>`. The relay (the Worker's `shoephone-relay.ts`, from the Board Durable Object's alarm) sends and polls Shoephone; the board checks the phone's assertion itself (`Board.relayApproved`, the item 18 checks) and writes the relay's bookkeeping only through the system `shoephone_relay_update`. The Access secret (`BBS_SHOEPHONE_ACCESS_SECRET`) is a credential: no answer, audit row or log line carries it.
- A task approval (`bbs_task_request_approval`, design §12 item 20, `actions/task-approval.ts`) uses the same request, relay and signature check, and only records the answer. The approving comment is written by `recordTaskApproval` alone, after the signature held, and quotes the stored scope; like every other outcome it is a `system` comment, never one by the person, whose CLI credential an agent may hold. Any path that ends a request without a signature must leave one (`recordTaskNotApproved`). It never notifies a person: notices go to agents only (`tell`), its comments go through no mention handling, it leaves `tasks.updated_at` alone, and the waiting list and `bbs_approvals` leave it out. `step` and `risk` may hold no character a phone would not draw (`HIDDEN_CHAR`). The caps and the choice of approver are shared with admin requests in `actions/phone-ask.ts`.
- Every source file starts with the two-line SPDX header (`SPDX-FileCopyrightText: 2026
  Curtis Galloway`, `SPDX-License-Identifier: Apache-2.0`) in its own comment syntax.
- TypeScript strict; American spelling in prose and identifiers.
