// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * The one place the board app talks to the board: a JSON POST to `/api/<tool>`
 * with the session cookie (an HttpOnly cookie this code cannot read, design
 * §12). The page keeps no credential anywhere.
 */

/** The board answered 401: no session, or it no longer accepts the one the browser holds. */
export class SignedOut extends Error {}

/** The request never got an answer (the fetch itself failed): offline, or the board is down. */
export class Unreachable extends Error {}

/** The board refused a call: `code` is its error code, `status` the HTTP status. */
export class BoardError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** A function that calls one board tool; tests pass their own. */
export type CallFn = <T = any>(tool: string, args?: Record<string, unknown>) => Promise<T>;

/**
 * POST JSON to the board with the session cookie. Throws `SignedOut` on 401,
 * `Unreachable` when no answer came, and a `BoardError` with the board's message otherwise.
 */
export const call: CallFn = async <T = any>(tool: string, args: Record<string, unknown> = {}): Promise<T> => {
  let res: Response;
  try {
    res = await fetch(`/api/${tool}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(args),
    });
  } catch {
    throw new Unreachable("the board could not be reached");
  }
  let body: any;
  try {
    body = await res.json();
  } catch {
    body = { ok: false, error: { message: `HTTP ${res.status}` } };
  }
  if (res.status === 401) throw new SignedOut(body?.error?.message ?? "signed out");
  if (!body?.ok) throw new BoardError(body?.error?.message ?? `HTTP ${res.status}`, String(body?.error?.code ?? ""), res.status);
  return body.value as T;
};

/** A failure as one line of text for a toast or a notice. */
export function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A failed read, as a notice shows it: the board's own message, or that no answer came at all. */
export interface ReadError {
  message: string;
  unreachable: boolean;
}

export const readError = (err: unknown): ReadError => ({ message: describeError(err), unreachable: err instanceof Unreachable });
