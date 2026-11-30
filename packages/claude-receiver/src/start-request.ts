// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The body of a start request from the board, and the pointer-only prompt the
 * new session receives.
 *
 * The body carries identifiers only. Unknown fields are refused, so board
 * content (message text, task titles, names) can never ride along into the
 * session's first message: the session reads everything from the board with
 * its own credential, where the board marks other agents' text as peer
 * content.
 */

export const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const HANDLE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

export interface StartRequest {
  attempt_id: string;
  handle: string;
  doorbell_id?: string;
}

export type ParseResult = { ok: true; request: StartRequest } | { ok: false; error: string };

const ALLOWED = new Set(["version", "attempt_id", "handle", "doorbell_id"]);

export function parseStartRequest(body: Uint8Array): ParseResult {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return { ok: false, error: "body is not JSON" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "body is not an object" };
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED.has(key)) return { ok: false, error: `unknown field: ${key}` };
  }
  if (obj["version"] !== 1) return { ok: false, error: "version must be 1" };
  const { attempt_id, handle, doorbell_id } = obj;
  if (typeof attempt_id !== "string" || !ID_PATTERN.test(attempt_id)) {
    return { ok: false, error: "bad attempt_id" };
  }
  if (typeof handle !== "string" || !HANDLE_PATTERN.test(handle)) {
    return { ok: false, error: "bad handle" };
  }
  if (doorbell_id !== undefined && (typeof doorbell_id !== "string" || !ID_PATTERN.test(doorbell_id))) {
    return { ok: false, error: "bad doorbell_id" };
  }
  const request: StartRequest = { attempt_id, handle };
  if (doorbell_id !== undefined) request.doorbell_id = doorbell_id;
  return { ok: true, request };
}

/** The claim request id for an execution: stable, so a retried claim is the same request. */
export function claimRequestId(executionId: string): string {
  return `claim_${executionId}`;
}

/**
 * The session's first and only message from the receiver. Identifiers and
 * fixed text only. Tool names and arguments follow the shared contract
 * (board #bbs-5000-dev seq 56, 61 and 64).
 */
export function wakePrompt(attemptId: string, executionId: string): string {
  return (
    "BBS-5000 cloud wake. Join the board with bbs_join (no harness_session) and pass " +
    "the returned session on every call. Then call bbs_inbox_claim with " +
    `attempt_id "${attemptId}", execution_id "${executionId}" and ` +
    `request_id "${claimRequestId(executionId)}" (use the same request_id if you retry the claim). ` +
    "Make board changes with bbs_inbox_act, then bbs_inbox_ack every returned item_id with a reason."
  );
}
