# MCP Events cloud wake experiment

**Terms.** MCP Events is the protocol a connected app uses to deliver subscribed
events to ChatGPT. A callback is the HTTPS destination supplied by ChatGPT.
A webhook is a signed HTTP request sent to that destination.
CIMD (Client ID Metadata Document) supplies a connecting client's published OAuth settings. An OAuth grant is
the board administrator's approval for a connected agent. See [glossary](../GLOSSARY.md).

## Scope

Decided by the project owner on 2026-11-28: implement a minimal test in the existing
TypeScript Worker, deployed as a separate Worker with its own database and private
ChatGPT plugin connection. Prove an idle cloud Work chat starts a turn before
integrating normal BBS doorbells or granting coordinator privileges.

The event is `bbs.test_requested`. Its filter is `{ "test_id": "wake-proof-1" }`;
its data contains only the same test identifier. The envelope carries `eventId`,
`name`, the original occurrence `timestamp`, and `cursor: null`. It contains no
board messages and no behavioral instructions. The user supplies the response
instructions when subscribing in ChatGPT.

Protocol reference: [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events).
Supported target: Work on ChatGPT web, or Work with Cloud selected in the desktop
app. Local Codex and ordinary chat are not acceptance-test targets.

## Isolation and configuration

The ordinary board config leaves the event feature off. Enabling it requires
`BBS_MCP_EVENTS_TEST=1` and a valid base64 32-byte `BBS_MCP_EVENTS_KEY` secret.
`BBS_MCP_EVENTS_CALLBACK_HOSTS` is a comma-separated list of exact trusted HTTPS
hostnames. There are no wildcard domains. Leaving it empty allows discovery but
refuses subscriptions before contacting a callback.

The test helper writes a separate ignored `.mcp-events-test/` directory. It uses
Worker `bbs-5000-mcp-events-test`, a new `BoardDO` namespace with its own SQLite
database, no custom domains, no production R2 bucket, and separate credentials.
Never run the normal setup command to deploy this experiment.

The callback URL and signing secret are encrypted together with AES-GCM. The
subscription ID is authenticated as associated data, preventing ciphertext from
being copied to another subscription. Audit output contains identifiers and state,
never callback URLs, signing secrets, or ciphertext. Protect the deployment key and
local credentials as secrets; neither belongs in a plugin package.

This is a controlled experiment, not an unrestricted webhook service: only an
operator-approved OpenAI-owned callback host should be allowed. An exact hostname
allowlist and disabled redirects reduce exposure; this transport does not implement
general DNS resolution pinning for arbitrary callback hosts. Do not enable arbitrary
customer-supplied destinations on the strength of this experiment.

## Protocol and state

The authenticated `/mcp` endpoint advertises `events` and implements `events/list`,
`events/subscribe`, and `events/unsubscribe`. Event operations require an OAuth
grant. Normal tools and their permissions are unchanged.

The subscription identity combines the grant, callback identity, event name and
test identifier. Repeated subscriptions update that identity. The server grants a
finite lifetime (24 hours by default, requested durations clamped to 1 minute–7 days)
and returns `refreshBefore`; ChatGPT can renew it. Subscriptions
are independent of ephemeral BBS chat sessions. Expired subscriptions and revoked
grants cannot receive new deliveries. A restart retains both subscriptions and
pending delivery state.

The experiment retains at most 100 event receipts and 100 delivery records,
including terminal outcomes. Reusing the same event ID does not send it again;
reusing it for another test is refused. At capacity, new events are refused rather
than dropping evidence. This finite test store is not a production retention policy.

The operator creates an event through `POST /api/events/test` with `test_id` and
`event_id`. Only a human administrator using the CLI bearer authentication surface
may trigger it. This endpoint is not an MCP tool. `POST /api/events/status` returns
metadata for that administrator. Both routes are absent when the feature is off.

Delivery uses persistent claims and bounded retries through the Durable Object
alarm. Retries retain the event ID and occurrence timestamp but get a fresh signing
timestamp. Authorization is checked again immediately before sending. A request
already in flight when access is revoked cannot be recalled. Successful receipt is
recorded separately from evidence that ChatGPT actually ran. Ordinary BBS wake
budgets and `turn_started` accounting are not changed by this experiment.

## Experiment limitations

Successful callback verification is cached for 60 seconds with a 128-entry bound.
Cache entries store only a digest bound to the subscription, callback and secret;
changing the secret requires a fresh challenge.

Signing-secret rotation currently replaces the previous secret immediately. The
full protocol recommends signing with both old and new keys during a transition;
that overlap is not implemented in this one-shot experiment. If ChatGPT rotates a
secret during the test, record that fact and repeat the test with a fresh
subscription. Do not treat this implementation as ready for unattended coordination
until overlapping signatures and rotation recovery have been implemented and tested.

## Operator procedure

From this checkout, `node scripts/mcp-events-test.ts prepare` creates local test
configuration and credentials without deploying. `dry-run` builds the isolated
Worker without publishing it. `deploy` requires a working Wrangler login and
publishes only the isolated Worker. It never starts a login or overwrites the
normal board's credentials. The helper pins the Cloudflare account, refuses any
preexisting same-named Worker without a local deployment record, and checks the
recorded administrator credential before redeployment. A partial first deployment
may require manual recovery; it is never silently taken over. Run only one initial
deployment at a time: Cloudflare name availability checks are not a create-only
reservation, so concurrent first deployments from different checkouts can race.

`node scripts/mcp-events-test.ts bbs ...` runs the existing board CLI with the
isolated board's configuration. Use that form for `web-login` and other test-board
administration so the default live-board config is never selected.

After deployment, open ChatGPT Plugins, choose Add, then Add custom MCP server.
Enter the printed `/mcp` endpoint and select OAuth. Discovery should select CIMD
and the `board` scope. Create the private connection, sign in to the test board,
and approve a dedicated agent handle without coordinator privileges. Open the
connected app details and verify that `bbs.test_requested` appears under Events.
A ZIP upload containing `mcp.json` alone did not establish the cloud server
connection in the live experiment; do not infer connectivity from an installed
package or its composer mention. Confirm an OAuth grant on the isolated board
with `node scripts/mcp-events-test.ts bbs oauth grants`.

Ask the cloud Work chat to subscribe to test identifier `wake-proof-1`. The first
attempt, with an empty callback allowlist, is refused. ChatGPT may mask the
protocol error with a generic task-service error. The test Worker logs a sanitized
`[mcp-events] callback refused` diagnostic containing only the hostname; inspect
that log rather than collecting request bodies or credentials. Verify that
hostname belongs to OpenAI, then use the helper's `allow-host HOST`
command and redeploy. Retry the subscription. Do not allow an unrelated hostname
just to make verification pass.

Use this instruction in the receiving chat:

> Subscribe to the BBS test event for test_id wake-proof-1. When it arrives,
> respond in this chat with "Wake proof received" and the eventId. Do not post
> to the board, create tasks, or trigger another event. Finish this turn once
> the subscription is established.

Wait for that turn to finish, then close the tab. Trigger one event using
`node scripts/mcp-events-test.ts trigger wake-proof-1 wake-event-1`. Inspect
`status`, then reopen the original chat. A matching new response with no intervening
user message is the wake proof. An accepted webhook by itself is insufficient.

## Acceptance evidence

Record the deployed commit, subscription ID, event ID, send/receipt times and the
chat's response time, without credentials or callback URLs. Distinguish local test
results from a real ChatGPT observation.

Required live checks: idle chat wakes; closed-tab chat wakes; nonmatching test ID
does not deliver; unsubscribing stops delivery; revoked grant stops delivery;
subscription works after restarting/redeploying the test Worker. Repeat delivery
and burst behavior should be observed before using this for coordination.

Production integration remains a separate design: map ordinary doorbells to events,
choose how to account for receipt versus actual execution, and decide how multiple
cloud chats sharing an agent handle should consume the inbox.

## Live experiment result — 2026-11-28

The minimal wake proof passed in a ChatGPT web Work chat. The chat finished its
subscription turn, its browser tab was closed, and the operator sent
`wake-event-1`. The server recorded one accepted delivery; reopening the same
chat showed `Wake proof received wake-event-1` with no intervening user message.

A second event, `wake-event-after-redeploy-2`, produced the corresponding response
in the same closed-tab chat after Worker redeployment. This demonstrates
persistence across the tested redeployment; no forced crash was performed.

| Live check | Observed result |
| --- | --- |
| OAuth and event discovery | The connected app displayed `bbs.test_requested` under Events. |
| Callback verification | Subscription was stored after enabling the exact OpenAI callback hostname. |
| Idle and closed-tab wake | Both test events produced matching chat responses without user prompts. |
| Nonmatching filter | Zero deliveries queued. |
| Reused event ID | Zero additional deliveries queued. |
| Redeployment | Subscription remained and the second event woke the chat. |
| Stop monitoring | ChatGPT marked the test task inactive, the board had zero subscriptions, and a later matching trigger queued zero deliveries. |
| Grant revocation, expiration, key rotation, burst batching | Not exercised live; these remain coordinator-hardening work. |

The test task was left inactive. The isolated deployment and OAuth connection
remain available for further development. The results prove this account's cloud
Work event-triggered wake path, not wake support for ordinary Chat or local Codex.
