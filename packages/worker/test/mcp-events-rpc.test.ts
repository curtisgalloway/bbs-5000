// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { InMemoryTransport, Server, type JSONRPCMessage } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { registerEventRpc } from "../src/mcp-events-rpc.ts";
import { MCP_INBOX_EVENT_DEFINITION, MCP_TEST_EVENT_DEFINITION } from "../src/mcp-events.ts";

async function request(allowed: boolean, method: string, definitions = [MCP_INBOX_EVENT_DEFINITION], params: Record<string, unknown> = {}) {
  const server = new Server({ name: "test", version: "1" }, { capabilities: {} });
  const subscribe = vi.fn(async () => ({ id: "sub", refreshBefore: "2026-12-01T00:00:00.000Z", cursor: null, truncated: false as const }));
  const unsubscribe = vi.fn(async () => ({}));
  registerEventRpc(server, { subscribe, unsubscribe }, allowed, definitions);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await clientTransport.start();
    const reply = new Promise<JSONRPCMessage>((resolve) => { clientTransport.onmessage = resolve; });
    await clientTransport.send({ jsonrpc: "2.0", id: 1, method, params });
    return { reply: await reply, subscribe, unsubscribe };
  } finally {
    await clientTransport.close();
    await server.close();
  }
}

describe("MCP event RPC catalog", () => {
  it("advertises only the enabled inbox event", async () => {
    const { reply } = await request(true, "events/list");
    expect(reply).toMatchObject({ result: { events: [MCP_INBOX_EVENT_DEFINITION] } });
    expect(JSON.stringify(reply)).not.toContain(MCP_TEST_EVENT_DEFINITION.name);
  });

  it("requires OAuth for listing, subscribing and unsubscribing", async () => {
    for (const method of ["events/list", "events/subscribe", "events/unsubscribe"]) {
      const { reply, subscribe, unsubscribe } = await request(false, method);
      expect(reply).toMatchObject({ error: { code: -32001 } });
      expect(subscribe).not.toHaveBeenCalled();
      expect(unsubscribe).not.toHaveBeenCalled();
    }
  });

  it("refuses a nonexistent next page", async () => {
    const { reply } = await request(true, "events/list", undefined, { cursor: "next" });
    expect(reply).toMatchObject({ error: { code: -32602 } });
  });
});
