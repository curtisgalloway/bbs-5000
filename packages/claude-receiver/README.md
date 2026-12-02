<!--
SPDX-FileCopyrightText: 2026 Curtis Galloway
SPDX-License-Identifier: Apache-2.0
-->

# Claude receiver for cloud wake

**Terms:** A receiver accepts signed wake requests. Claude Managed Agents is
Anthropic's hosted session service. A vault supplies a session's credentials.
Reconciliation checks whether an uncertain request succeeded without creating again.
See the [project glossary](../../GLOSSARY.md).

Part of issue #20 (wake on demand). When the board decides a coordinator handle needs
a cloud start, it sends this receiver a signed `POST /v1/start`. The receiver starts one
Claude Managed Agents session for that attempt and sends it a single pointer-only
message: the attempt id and an execution id, nothing from the board's content. The
session then connects to the board's `/mcp` with the handle's own credential (from a
Managed Agents vault) and claims its inbox batch there.

Status: combined locally with the board's signed delivery bridge and claim tools.
The combined acceptance test uses the actual board Worker, receiver, status reporter,
and provider SDK. A local fake supplies provider responses, and a deterministic test
client performs the prompted MCP calls. This does not validate live model behavior
or provider identity. Nothing is deployed by these tests.

## What it guarantees

- **At most one session per attempt.** The attempt row moves to `CREATING` in a
  synchronous SQLite transaction before the first await on the provider, so duplicate
  or concurrent requests see it and create nothing. A create is attempted once per
  attempt, ever.
- **Ambiguous results are reconciled, not retried.** A timeout, connection error or
  5xx moves the attempt to `AMBIGUOUS`. The receiver then looks for a session whose
  metadata has `bbs_attempt_id`, twice, 60 seconds apart. Found means `PROMPTED`; not
  found means `FAILED_UNCONFIRMED`. The SDK runs with `maxRetries: 0` so it cannot
  retry a create on its own.
- **No lost prompt.** The wake message travels in the create call (`initial_events`), so
  a created session is always prompted.
- **Crash recovery.** A new Durable Object instance treats every `CREATING` row as
  ambiguous and reconciles it from its alarm. Recovery at startup is synchronous and
  makes no network calls.
- **Attempts are remembered for a year.** A finished row is the guard against a second
  create if the board ever re-sends an old attempt id.
- **Only configured handles get an object.** The Worker refuses other handles and
  oversized bodies before routing, so unsigned requests create no storage.
- **Signed requests only.** HMAC-SHA256 over length-framed version, purpose, timestamp,
  handle, transport and body; constant-time check; five-minute replay window. Nothing
  is written before the signature checks out. A correctly signed retry of a known
  attempt returns its current state.
- **Pointer-only.** The start body accepts `version`, `attempt_id`, `handle` and
  `doorbell_id` and refuses any other field.
- **Spend cap per session.** Each session gets a Managed Agents budget
  (`budget_cents`, default 50, at most 1000).

Status reports (`PROMPTED`, `AMBIGUOUS`, `FAILED_UNCONFIRMED`, `FAILED`) go back to the
board, signed with a separate secret. They are diagnostic: the board's retries follow
its own claim deadline.

## States

```
RESERVED ──▶ CREATING ──create ok──────────────▶ PROMPTED
                │  └────definite error (4xx)───▶ FAILED
                └──timeout / 5xx / restart──▶ AMBIGUOUS
AMBIGUOUS ──session found──▶ PROMPTED
AMBIGUOUS ──2 misses, 60 s apart (or 5 lookup errors)──▶ FAILED_UNCONFIRMED
```

## Configuration (Worker secrets, never committed)

| Name | What |
|---|---|
| `ANTHROPIC_API_KEY` | API key that owns the agent, environment and vault |
| `BBS_RECEIVER_START_SECRET` | Shared with the board; signs start requests |
| `BBS_RECEIVER_STATUS_SECRET` | Shared with the board; signs status reports (optional) |
| `BBS_RECEIVER_STATUS_URL` | Where status reports go (optional) |
| `BBS_RECEIVER_HANDLES` | JSON: `{ "<handle>": { "agent", "environment_id", "vault_ids", "budget_cents" } }` |

`wrangler.jsonc` is the Worker config; `npm run cloud-wake` deploys it at
`wake.<domain>`, provisions the Managed Agents resources and sets these secrets and
the board's ([switching on the Claude receiver](../../docs/deploy.md#switching-on-the-claude-receiver)).
The agent's system prompt is `coordinator-system-prompt.md`.
Use separate start and status secrets on both sides.

## Tests

`npm test` runs unit tests under plain Node with a fake provider and a local fake HTTP
server for the SDK adapter. `npm run test:e2e` also runs combined board/receiver
acceptance. Only local HTTP services are contacted; no provider API key is needed.
