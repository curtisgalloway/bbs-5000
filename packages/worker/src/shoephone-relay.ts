// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The board's Shoephone relay (design §12 item 19): an agent's admin request
 * goes to the person's phone without any computer of theirs. Core holds the
 * requests and hands out the open ones (`Board.relayOpen`, a read); this sends
 * each one's statement to the Shoephone daemon (`POST /api/attest`, through
 * Cloudflare Access with a service token), polls it (`GET /api/attest/{id}`),
 * and reports back: the daemon's id once sent, a decline or a lapse, or the
 * phone's assertion, which the board checks against the pinned key itself
 * (`Board.relayApproved`). The daemon can lose or refuse a request, never
 * approve one. Run from the Board Durable Object's alarm while a request is
 * open. Free of Workers types, so it is tested under Node.
 *
 * Shoephone keeps one request waiting at a time, so a new one is sent only
 * when none of the board's is waiting there; a refused send (busy, cooling
 * down, over its hourly cap, unreachable) is tried again on the next round.
 * The Access secret is a credential: no answer, audit row or log line carries it.
 */

export const SHOEPHONE_FETCH_TIMEOUT_MS = 10_000;
/** How often the alarm comes back while a request is open. */
export const RELAY_POLL_MS = 5_000;
/** After the daemon refused or could not take a new request, wait this long before sending again. */
export const RELAY_BACKOFF_MS = 30_000;

export interface RelayEnv {
  BBS_SHOEPHONE_ORIGIN?: string | undefined;
  /** The Cloudflare Access service token in front of the daemon (both or neither); the secret is a Worker secret. */
  BBS_SHOEPHONE_ACCESS_ID?: string | undefined;
  BBS_SHOEPHONE_ACCESS_SECRET?: string | undefined;
}

export interface RelayConfig {
  origin: string;
  accessId: string;
  accessSecret: string;
}

/** The relay's settings, or undefined (off) unless the origin and both halves of the Access token are set. */
export function relayConfig(env: RelayEnv): RelayConfig | undefined {
  const origin = env.BBS_SHOEPHONE_ORIGIN?.trim();
  const accessId = env.BBS_SHOEPHONE_ACCESS_ID?.trim();
  const accessSecret = env.BBS_SHOEPHONE_ACCESS_SECRET?.trim();
  if (!origin || !accessId || !accessSecret) return undefined;
  return { origin, accessId, accessSecret };
}

export interface RelayItem {
  id: string;
  service_nonce: string;
  fields: { key: string; value: string }[];
  requested_by: string;
  reason: string;
  attest_id: string | null;
}

export interface RelayResponse {
  status: number;
  json(): Promise<unknown>;
}

export interface RelayDeps {
  open(): RelayItem[];
  update(params: { id: string; outcome: "sent" | "declined" | "expired"; attest_id?: string }): void;
  approved(info: { id: string; nonce: unknown; assertion: unknown }): Promise<{ ok: boolean; why?: string }>;
  fetch(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<RelayResponse>;
  log(line: string): void;
}

export interface RelayRunResult {
  sent: number;
  approved: number;
  closed: number;
  /** A new request was offered and not taken (busy, cooling down, capped, unreachable). */
  refused: boolean;
}

/** One round: poll what was sent, then send the oldest unsent request if nothing of ours is waiting. */
export async function runShoephoneRelay(cfg: RelayConfig, deps: RelayDeps): Promise<RelayRunResult> {
  const result: RelayRunResult = { sent: 0, approved: 0, closed: 0, refused: false };
  const headers = {
    "CF-Access-Client-Id": cfg.accessId,
    "CF-Access-Client-Secret": cfg.accessSecret,
    accept: "application/json",
  };
  const items = deps.open();
  let waiting = false;
  for (const item of items) {
    if (item.attest_id === null) continue;
    const answer = await call(deps, `${cfg.origin}/api/attest/${item.attest_id}`, { method: "GET", headers });
    if (!answer) {
      waiting = true;
      continue;
    }
    const state = typeof answer.state === "string" ? answer.state : "";
    if (state === "pending") {
      waiting = true;
    } else if (state === "approved") {
      const r = await deps.approved({ id: item.id, nonce: answer.nonce, assertion: answer.assertion });
      if (r.ok) {
        result.approved += 1;
      } else {
        // The board refused the phone's assertion: close the request rather than retry it every round.
        deps.log(`shoephone relay: request ${item.id} approved on the phone but refused by the board (${r.why ?? "refused"})`);
        deps.update({ id: item.id, outcome: "expired" });
        result.closed += 1;
      }
    } else if (state === "declined") {
      deps.update({ id: item.id, outcome: "declined" });
      result.closed += 1;
    } else if (state === "timed_out" || state === "gone") {
      deps.update({ id: item.id, outcome: "expired" });
      result.closed += 1;
    } else {
      deps.log(`shoephone relay: unexpected state for request ${item.id}`);
      waiting = true;
    }
  }
  if (waiting) return result;
  const next = items.find((i) => i.attest_id === null);
  if (!next) return result;
  const body = JSON.stringify({
    service: "bbs-5000",
    fields: next.fields,
    service_nonce: next.service_nonce,
    requester: `bbs-5000 (${next.requested_by})`.slice(0, 80),
    reason: next.reason,
  });
  const answer = await call(deps, `${cfg.origin}/api/attest`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body,
  });
  const id = answer?.id;
  if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) {
    deps.update({ id: next.id, outcome: "sent", attest_id: String(id) });
    result.sent += 1;
  } else {
    result.refused = true;
  }
  return result;
}

/** One request to the daemon: its JSON object on a 2xx, else undefined (logged by status only). */
async function call(
  deps: RelayDeps,
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
): Promise<Record<string, unknown> | undefined> {
  let res: RelayResponse;
  try {
    res = await deps.fetch(url, init);
  } catch (err) {
    deps.log(`shoephone relay: ${init.method} failed: ${err instanceof Error ? err.name : "error"}`);
    return undefined;
  }
  if (res.status < 200 || res.status > 299) {
    deps.log(`shoephone relay: ${init.method} answered ${res.status}`);
    return undefined;
  }
  try {
    const body = await res.json();
    return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  } catch {
    deps.log(`shoephone relay: ${init.method} answered something other than JSON`);
    return undefined;
  }
}
