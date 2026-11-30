// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * SessionProvider over Claude Managed Agents (`client.beta.sessions`).
 *
 * Two settings matter for "never two sessions for one attempt":
 * - `maxRetries: 0`. The SDK otherwise retries a timed-out create on its own,
 *   which could start a second session. The receiver reconciles instead.
 * - The prompt goes in `initial_events` of the create call, so a created
 *   session always has its wake message; there is no separate send to lose.
 */

import Anthropic from "@anthropic-ai/sdk";
import { CREATING_STALE_MS } from "./receiver.ts";
import {
  ProviderError,
  type CreateSessionInput,
  type FindSessionInput,
  type SessionProvider,
} from "./provider.ts";

export interface AnthropicProviderOptions {
  apiKey: string;
  /** Per-request timeout. Default 30 s; must stay below CREATING_STALE_MS. */
  timeoutMs?: number;
  /** How many recent sessions reconciliation scans at most. Default 200. */
  scanLimit?: number;
  /** For tests against a local fake server. */
  baseURL?: string;
}

/** Classify an SDK error: did the create certainly not happen? */
export function classify(err: unknown): ProviderError {
  if (err instanceof Anthropic.APIConnectionError) {
    // Includes APIConnectionTimeoutError: the request may have reached the
    // server.
    return new ProviderError("ambiguous", err.message);
  }
  if (err instanceof Anthropic.APIError && typeof err.status === "number") {
    // 408 and 5xx can arrive after the server acted; 409 and 429 cannot be
    // assumed either way for a create, so treat them as ambiguous too.
    const s = err.status;
    if (s === 408 || s === 409 || s === 429 || s >= 500) {
      return new ProviderError("ambiguous", `HTTP ${s}`);
    }
    return new ProviderError("definite", `HTTP ${s}`);
  }
  // Anything else, including APIUserAbortError (an APIError with no status),
  // may have reached the server.
  return new ProviderError("ambiguous", err instanceof Error ? err.message : String(err));
}

export class AnthropicSessionProvider implements SessionProvider {
  readonly #client: Anthropic;
  readonly #scanLimit: number;

  constructor(opts: AnthropicProviderOptions) {
    const timeout = opts.timeoutMs ?? 30_000;
    if (timeout >= CREATING_STALE_MS) {
      // A create still running when the stale check fires would be judged
      // ambiguous while it might yet succeed; keep the timeout well inside it.
      throw new Error("timeoutMs must be less than CREATING_STALE_MS");
    }
    this.#client = new Anthropic({
      apiKey: opts.apiKey,
      maxRetries: 0,
      timeout,
      ...(opts.baseURL !== undefined ? { baseURL: opts.baseURL } : {}),
    });
    this.#scanLimit = opts.scanLimit ?? 200;
  }

  async createSession(input: CreateSessionInput): Promise<{ session_id: string }> {
    try {
      const session = await this.#client.beta.sessions.create({
        agent: input.config.agent,
        environment_id: input.config.environment_id,
        vault_ids: input.config.vault_ids,
        title: input.title,
        metadata: input.metadata,
        budget: {
          type: "limit",
          max_list_cost: { amount: String(input.config.budget_cents), currency: "USD" },
        },
        initial_events: [{ type: "user.message", content: [{ type: "text", text: input.prompt }] }],
      });
      return { session_id: session.id };
    } catch (err) {
      throw classify(err);
    }
  }

  async findSessionByAttempt(input: FindSessionInput): Promise<string | null> {
    let seen = 0;
    const page = this.#client.beta.sessions.list({
      agent_id: input.config.agent,
      "created_at[gte]": new Date(input.created_after_ms).toISOString(),
      include_archived: true,
      order: "desc",
      limit: 50,
    });
    for await (const session of page) {
      if (session.metadata["bbs_attempt_id"] === input.attempt_id) return session.id;
      if (++seen >= this.#scanLimit) break;
    }
    return null;
  }
}
