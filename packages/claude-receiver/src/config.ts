// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Receiver configuration from Worker secrets. Nothing here is committed:
 * the ids and secrets live in `wrangler secret put` values.
 *
 * BBS_RECEIVER_HANDLES is JSON:
 *   { "<handle>": { "agent": "...", "environment_id": "...",
 *                   "vault_ids": ["..."], "budget_cents": 50 } }
 */

import type { HandleConfig } from "./provider.ts";
import { HANDLE_PATTERN } from "./start-request.ts";

export const DEFAULT_BUDGET_CENTS = 50;
export const MAX_BUDGET_CENTS = 1000;

export function parseHandles(json: string | undefined): Record<string, HandleConfig> {
  if (!json) return {};
  const value: unknown = JSON.parse(json);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("BBS_RECEIVER_HANDLES must be a JSON object");
  }
  const out: Record<string, HandleConfig> = {};
  for (const [handle, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!HANDLE_PATTERN.test(handle)) throw new Error(`bad handle in config: ${handle}`);
    if (typeof raw !== "object" || raw === null) throw new Error(`bad config for ${handle}`);
    const c = raw as Record<string, unknown>;
    const budget = c["budget_cents"] ?? DEFAULT_BUDGET_CENTS;
    if (
      typeof c["agent"] !== "string" ||
      typeof c["environment_id"] !== "string" ||
      !Array.isArray(c["vault_ids"]) ||
      !c["vault_ids"].every((v) => typeof v === "string") ||
      typeof budget !== "number" ||
      !Number.isInteger(budget) ||
      budget < 1 ||
      budget > MAX_BUDGET_CENTS
    ) {
      throw new Error(`bad config for ${handle}`);
    }
    out[handle] = {
      agent: c["agent"],
      environment_id: c["environment_id"],
      vault_ids: c["vault_ids"] as string[],
      budget_cents: budget,
    };
  }
  return out;
}
