// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Sum Managed Agents session usage per cloud-wake handle: sessions, tokens,
 * active seconds and list cost. Used to compare models for the coordinator.
 *
 *   ANTHROPIC_API_KEY=... npm run cloud-wake-usage -- --handle eval-sonnet [--handle ...] [--since 2026-12-03T00:00:00Z]
 *
 * Agents are found by the `bbs_handle` metadata that provision.ts sets.
 */

export interface SessionLike {
  id: string;
  created_at?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
    active_seconds?: number;
    list_cost?: { amount: string; currency: string } | null;
  };
}

export interface UsageApi {
  listAgents(): AsyncIterable<{ id: string; metadata: Record<string, string>; archived_at?: string | null; model?: unknown }>;
  listSessions(agentId: string, since: string | undefined): AsyncIterable<SessionLike>;
}

export interface HandleUsage {
  handle: string;
  model: string;
  sessions: number;
  input_tokens: number;
  cache_read_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  active_seconds: number;
  /** Sum of list_cost in cents; sessions without one are counted in `uncosted`. */
  cost_cents: number;
  uncosted: number;
}

function modelName(m: unknown): string {
  if (typeof m === "string") return m;
  if (m && typeof m === "object" && "id" in m) return String((m as { id: unknown }).id);
  return "?";
}

export async function usageFor(api: UsageApi, handles: readonly string[], since?: string): Promise<HandleUsage[]> {
  const agents: { id: string; handle: string; model: string }[] = [];
  for await (const a of api.listAgents()) {
    const h = a.metadata?.["bbs_handle"];
    if (h && handles.includes(h) && !a.archived_at) agents.push({ id: a.id, handle: h, model: modelName(a.model) });
  }
  const out: HandleUsage[] = [];
  for (const handle of handles) {
    const row: HandleUsage = { handle, model: "", sessions: 0, input_tokens: 0, cache_read_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, active_seconds: 0, cost_cents: 0, uncosted: 0 };
    for (const a of agents.filter((x) => x.handle === handle)) {
      row.model = row.model ? `${row.model},${a.model}` : a.model;
      for await (const s of api.listSessions(a.id, since)) {
        const u = s.usage ?? {};
        row.sessions++;
        row.input_tokens += u.input_tokens ?? 0;
        row.cache_read_input_tokens += u.cache_read_input_tokens ?? 0;
        row.cache_write_input_tokens += (u.cache_creation?.ephemeral_5m_input_tokens ?? 0) + (u.cache_creation?.ephemeral_1h_input_tokens ?? 0);
        row.output_tokens += u.output_tokens ?? 0;
        row.active_seconds += u.active_seconds ?? 0;
        if (u.list_cost && u.list_cost.currency === "USD") row.cost_cents += Number(u.list_cost.amount);
        else row.uncosted++;
      }
    }
    out.push(row);
  }
  return out;
}

export function formatUsage(rows: readonly HandleUsage[]): string {
  const head = ["handle", "model", "sessions", "input", "cache_read", "cache_write", "output", "active_s", "cost_usd", "usd_per_session"];
  const lines = rows.map((r) => [
    r.handle,
    r.model || "(no agent)",
    String(r.sessions),
    String(r.input_tokens),
    String(r.cache_read_input_tokens),
    String(r.cache_write_input_tokens),
    String(r.output_tokens),
    r.active_seconds.toFixed(0),
    (r.cost_cents / 100).toFixed(2) + (r.uncosted ? ` (+${r.uncosted} uncosted)` : ""),
    r.sessions ? (r.cost_cents / 100 / (r.sessions - r.uncosted || 1)).toFixed(3) : "-",
  ]);
  return [head, ...lines].map((l) => l.join("\t")).join("\n");
}
