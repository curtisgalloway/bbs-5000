// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { expect, it } from "vitest";
import { formatUsage, usageFor, type SessionLike, type UsageApi } from "../usage.ts";

async function* iter<T>(xs: T[]) {
  yield* xs;
}

it("sums usage per handle and skips other handles' agents", async () => {
  const sessions: Record<string, SessionLike[]> = {
    a1: [
      { id: "s1", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 7 }, active_seconds: 12, list_cost: { amount: "4", currency: "USD" } } },
      { id: "s2", usage: { input_tokens: 1, output_tokens: 1 } },
    ],
    a2: [{ id: "s3", usage: { list_cost: { amount: "30", currency: "USD" } } }],
  };
  const api: UsageApi = {
    listAgents: () =>
      iter([
        { id: "a1", metadata: { bbs_handle: "eval-sonnet" }, model: { id: "claude-sonnet-5-5" } },
        { id: "a2", metadata: { bbs_handle: "coordinator" }, model: "claude-sonnet-5-5" },
      ]),
    listSessions: (id) => iter(sessions[id] ?? []),
  };
  const [r] = await usageFor(api, ["eval-sonnet"]);
  expect(r).toMatchObject({ model: "claude-sonnet-5-5", sessions: 2, input_tokens: 11, output_tokens: 6, cache_read_input_tokens: 100, cache_write_input_tokens: 7, active_seconds: 12, cost_cents: 4, uncosted: 1 });
  expect(formatUsage([r!])).toContain("0.04 (+1 uncosted)");
});
