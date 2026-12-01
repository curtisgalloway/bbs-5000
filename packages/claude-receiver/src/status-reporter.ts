// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Signed, idempotent status reports to the board. Diagnostic only: the board
 * decides retries from its own claim deadline, not from these reports. A
 * report is keyed by (attempt_id, state), so the board can drop repeats.
 */

import type { StatusReport, StatusReporter } from "./receiver.ts";
import { signedHeaders } from "./signature.ts";

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: Uint8Array; signal: AbortSignal; redirect: "manual" },
) => Promise<{ ok: boolean }>;

/** A report that takes longer than this counts as failed and is retried. */
export const REPORT_TIMEOUT_MS = 10_000;

export class HttpStatusReporter implements StatusReporter {
  readonly #url: string;
  readonly #secret: string;
  readonly #fetch: FetchLike;
  readonly #now: () => number;

  constructor(opts: { url: string; secret: string; fetch: FetchLike; now: () => number }) {
    this.#url = opts.url;
    this.#secret = opts.secret;
    this.#fetch = opts.fetch;
    this.#now = opts.now;
  }

  async report(report: StatusReport): Promise<boolean> {
    try {
      const body = new TextEncoder().encode(JSON.stringify({ version: 1, ...report }));
      const headers = await signedHeaders(
        this.#secret,
        { purpose: "status", handle: report.handle, body },
        this.#now(),
      );
      const res = await this.#fetch(this.#url, {
        method: "POST",
        redirect: "manual",
        headers: { ...headers, "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}

/** For when no status URL is configured yet. */
export const noStatusReporter: StatusReporter = {
  report: async () => true,
};
