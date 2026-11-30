// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * What the receiver needs from the session provider (Claude Managed Agents),
 * as an interface so tests run against a fake.
 */

export interface HandleConfig {
  /** Managed Agents agent id. */
  agent: string;
  environment_id: string;
  /** Vaults holding the handle's board credential (static_bearer for /mcp). */
  vault_ids: string[];
  /** Per-session spend ceiling, in US cents. */
  budget_cents: number;
}

export interface CreateSessionInput {
  config: HandleConfig;
  title: string;
  /** Includes bbs_attempt_id, which reconciliation searches for. */
  metadata: Record<string, string>;
  /** Sent as the session's initial user message, in the same create call. */
  prompt: string;
}

export interface FindSessionInput {
  config: HandleConfig;
  attempt_id: string;
  /** Only sessions created at or after this time (epoch ms) need checking. */
  created_after_ms: number;
}

/**
 * `definite`: the provider says the session was not created (a 4xx, bad
 * config). `ambiguous`: we cannot know (timeout, connection error, 5xx); the
 * receiver must reconcile and must never simply create again.
 */
export class ProviderError extends Error {
  readonly kind: "definite" | "ambiguous";
  constructor(kind: "definite" | "ambiguous", message: string) {
    super(message);
    this.kind = kind;
    this.name = "ProviderError";
  }
}

export interface SessionProvider {
  /** Create a session with its first message. Throws ProviderError. */
  createSession(input: CreateSessionInput): Promise<{ session_id: string }>;
  /** The id of the session whose metadata carries `attempt_id`, or null. Throws on lookup failure. */
  findSessionByAttempt(input: FindSessionInput): Promise<string | null>;
}
