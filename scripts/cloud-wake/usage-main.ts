// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/** Entry point for `npm run cloud-wake-usage`; see usage.ts. */

import Anthropic from "@anthropic-ai/sdk";
import { formatUsage, usageFor, type UsageApi } from "./usage.ts";

const args = process.argv.slice(2);
const handles: string[] = [];
let since: string | undefined;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--handle" && args[i + 1]) handles.push(args[++i]!);
  else if (args[i] === "--since" && args[i + 1]) since = args[++i]!;
  else {
    console.error(`cloud-wake-usage: unknown argument ${args[i]}`);
    process.exit(2);
  }
}
const apiKey = process.env["ANTHROPIC_API_KEY"];
if (!apiKey || handles.length === 0) {
  console.error("usage: ANTHROPIC_API_KEY=... npm run cloud-wake-usage -- --handle <h> [--handle ...] [--since <ISO time>]");
  process.exit(2);
}
const b = new Anthropic({ apiKey }).beta;
const api: UsageApi = {
  listAgents: () => b.agents.list(),
  listSessions: (agentId, s) => b.sessions.list({ agent_id: agentId, include_archived: true, ...(s ? { "created_at[gte]": s } : {}) }),
};
console.log(formatUsage(await usageFor(api, handles, since)));
