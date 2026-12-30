// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/** MCP event protocol registration; ordinary tools stay unchanged. */
import { ProtocolError, type Server, type StandardSchemaV1 } from "@modelcontextprotocol/server";
import {
  MCP_TEST_EVENT_DEFINITION,
  MCP_INBOX_EVENT_DEFINITION,
  MCP_INBOX_EVENT_NAME,
  MCP_INBOX_PUSH_DEFINITION,
  McpEventInputError,
  McpEventCallbackError,
} from "./mcp-events.ts";
import { EVENTS_ERROR, type StreamRequest } from "./events-stream.ts";

export interface EventRpcService {
  subscribe(params: unknown): Promise<{ id: string; refreshBefore: string; cursor: null; truncated: false }>;
  unsubscribe(params: unknown): Promise<Record<string, never>>;
  /** Push delivery of the inbox event, for any signed-in agent; absent when inbox events are off. */
  stream?(params: unknown, request: StreamRequest): Promise<{ _meta: Record<string, unknown> }>;
}

export type EventDefinition = typeof MCP_TEST_EVENT_DEFINITION | typeof MCP_INBOX_EVENT_DEFINITION | typeof MCP_INBOX_PUSH_DEFINITION;

// Validate in the service, where errors can be sanitized consistently. The SDK
// requires an explicit schema for draft methods outside its stable method map.
const paramsSchema: StandardSchemaV1 = {
  "~standard": { version: 1, vendor: "bbs-5000", validate: (value) => ({ value }) },
};

export function registerEventRpc(
  server: Server,
  service: EventRpcService,
  allowed: boolean,
  definitions: readonly EventDefinition[] = [MCP_TEST_EVENT_DEFINITION],
): void {
  const { stream } = service;
  // A webhook subscription belongs to an OAuth grant; a held-open stream needs only a signed-in agent.
  const guarded = async <T>(run: () => Promise<T>, permitted = allowed): Promise<T> => {
    if (!permitted) throw new ProtocolError(-32001, "MCP Events requires an OAuth-connected agent");
    try {
      return await run();
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      if (error instanceof McpEventInputError) throw new ProtocolError(-32602, error.message);
      if (error instanceof McpEventCallbackError) {
        // Safe diagnostic: this class exposes only fixed text and a validated hostname.
        console.warn("[mcp-events] callback refused:", error.message);
        throw new ProtocolError(-32015, error.message, { reason: error.reason });
      }
      // A network/library error may contain a callback URL or secret.
      throw new ProtocolError(-32603, "MCP event operation failed");
    }
  };
  server.setRequestHandler("events/list", { params: paramsSchema }, (params) => guarded(async () => {
    const p = (params ?? {}) as Record<string, unknown>;
    if (p.cursor !== undefined && p.cursor !== null) throw new ProtocolError(-32602, "No further event pages");
    return { events: definitions };
  }, allowed || stream !== undefined));
  if (stream) server.setRequestHandler("events/stream", { params: paramsSchema }, (params, ctx) => guarded(() => {
    const name = (params as { name?: unknown } | null)?.name;
    if (name !== MCP_INBOX_EVENT_NAME) {
      if (definitions.some((d) => d.name === name)) {
        throw new ProtocolError(EVENTS_ERROR.unsupported, "This event is delivered by webhook only.", { feature: "deliveryMode", value: "push" });
      }
      throw new ProtocolError(EVENTS_ERROR.notFound, "Unknown MCP event name.", { kind: "event" });
    }
    return stream(params, {
      id: ctx.mcpReq.id,
      signal: ctx.mcpReq.signal,
      notify: (method, body) => ctx.mcpReq.notify({ method, params: body }),
    });
  }, true));
  server.setRequestHandler("events/subscribe", { params: paramsSchema }, (params) => guarded(() => {
    console.info("[mcp-events] events/subscribe received");
    return service.subscribe(params);
  }));
  server.setRequestHandler("events/unsubscribe", { params: paramsSchema }, (params) => guarded(() => service.unsubscribe(params)));
}
