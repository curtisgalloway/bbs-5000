// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// The real SDK adapter against a local fake HTTP server: request shape,
// no automatic retries, and error classification. No network, no API key.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AnthropicSessionProvider, CREATING_STALE_MS, ProviderError } from "../src/index.ts";
import { CONFIG } from "./helpers.ts";

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

let server: Server | undefined;

async function fake(handler: (req: Seen, res: ServerResponse) => void): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const s: Seen = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: raw ? JSON.parse(raw) : undefined,
      };
      seen.push(s);
      handler(s, res);
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen };
}

afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

function session(id: string, metadata: Record<string, string>) {
  return { id, type: "session", metadata, created_at: "2026-11-30T00:00:00Z" };
}

const input = {
  config: CONFIG,
  title: "BBS-5000 wake: coordinator",
  metadata: { bbs_attempt_id: "att_1", bbs_execution_id: "exe_1", bbs_handle: "coordinator" },
  prompt: "wake",
};

describe("AnthropicSessionProvider", () => {
  it("creates a session with budget, vaults, metadata and the prompt as an initial event", async () => {
    const { url, seen } = await fake((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(session("sesn_a", input.metadata)));
    });
    const p = new AnthropicSessionProvider({ apiKey: "k", baseURL: url });
    expect(await p.createSession(input)).toEqual({ session_id: "sesn_a" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.url).toBe("/v1/sessions");
    expect(String(seen[0]!.headers["anthropic-beta"])).toContain("managed-agents");
    expect(seen[0]!.body).toEqual({
      agent: "agent_test",
      environment_id: "env_test",
      vault_ids: ["vlt_test"],
      title: "BBS-5000 wake: coordinator",
      metadata: input.metadata,
      budget: { type: "limit", max_list_cost: { amount: "50", currency: "USD" } },
      initial_events: [{ type: "user.message", content: [{ type: "text", text: "wake" }] }],
    });
  });

  it("does not retry a 500 and calls it ambiguous", async () => {
    const { url, seen } = await fake((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "x" } }));
    });
    const p = new AnthropicSessionProvider({ apiKey: "k", baseURL: url });
    const err = await p.createSession(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe("ambiguous");
    expect(seen).toHaveLength(1);
  });

  it("calls a 400 definite and a timeout ambiguous", async () => {
    const bad = await fake((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "x" } }));
    });
    const p = new AnthropicSessionProvider({ apiKey: "k", baseURL: bad.url });
    expect(((await p.createSession(input).catch((e: unknown) => e)) as ProviderError).kind).toBe("definite");
    await new Promise<void>((r) => server!.close(() => r()));

    const slow = await fake(() => {
      /* never answer */
    });
    const q = new AnthropicSessionProvider({ apiKey: "k", baseURL: slow.url, timeoutMs: 200 });
    expect(((await q.createSession(input).catch((e: unknown) => e)) as ProviderError).kind).toBe("ambiguous");
    expect(slow.seen).toHaveLength(1);
    server!.closeAllConnections();
  });

  it("calls 409 and 429 ambiguous, since a create may have happened", async () => {
    for (const status of [409, 429]) {
      const srv = await fake((_req, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "x", message: "x" } }));
      });
      const p = new AnthropicSessionProvider({ apiKey: "k", baseURL: srv.url });
      expect(((await p.createSession(input).catch((e: unknown) => e)) as ProviderError).kind).toBe("ambiguous");
      expect(srv.seen).toHaveLength(1);
      await new Promise<void>((r) => server!.close(() => r()));
      server = undefined;
    }
  });

  it("refuses a timeout that is not well inside the stale window", () => {
    expect(() => new AnthropicSessionProvider({ apiKey: "k", timeoutMs: CREATING_STALE_MS })).toThrow();
  });

  it("finds a session by attempt id in recent sessions for the agent", async () => {
    const { url, seen } = await fake((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [session("sesn_x", { bbs_attempt_id: "att_other" }), session("sesn_y", { bbs_attempt_id: "att_1" })],
          next_page: null,
        }),
      );
    });
    const p = new AnthropicSessionProvider({ apiKey: "k", baseURL: url });
    const found = await p.findSessionByAttempt({ config: CONFIG, attempt_id: "att_1", created_after_ms: 0 });
    expect(found).toBe("sesn_y");
    const q = new URL(seen[0]!.url, "http://x").searchParams;
    expect(q.get("agent_id")).toBe("agent_test");
    expect(q.get("created_at[gte]")).toBe("1970-01-01T00:00:00.000Z");
    expect(await p.findSessionByAttempt({ config: CONFIG, attempt_id: "att_none", created_after_ms: 0 })).toBeNull();
  });
});
