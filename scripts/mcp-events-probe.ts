// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Which MCP Events delivery mode does a client pick? (board task 78)
 *
 * A stand-alone MCP server on 127.0.0.1 with one harmless event type,
 * `probe.tick`, that offers push and poll. It logs one JSON line per request
 * (method, event name, client name, protocol revision; never a header value or
 * token) and sends one event a few seconds after a client subscribes. No board,
 * no account, no credential.
 *
 *   node scripts/mcp-events-probe.ts [--port 8799] [--modes push,poll] [--delay 20]
 *   claude mcp add --transport http events-probe http://127.0.0.1:8799/mcp
 */
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { createMcpHandler, ProtocolError, Server, type StandardSchemaV1 } from "@modelcontextprotocol/server";

const { values } = parseArgs({
  options: { port: { type: "string", default: "8799" }, modes: { type: "string", default: "push,poll" }, delay: { type: "string", default: "20" } },
});
const modes = values.modes.split(",");
const delayMs = Number(values.delay) * 1000;
const HEARTBEAT_MS = 15_000;
const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";
const anyParams: StandardSchemaV1 = { "~standard": { version: 1, vendor: "bbs-5000-probe", validate: (value) => ({ value }) } };
const log = (entry: Record<string, unknown>) => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));

const event = (n: number) => ({ eventId: `probe-${n}`, name: "probe.tick", timestamp: new Date().toISOString(), data: { n } });
let sent = 0;
/** Poll: when the first null-cursor poll arrived, and whether its event went out. */
let polledSince: number | null = null;
let polledOut = false;

function probe(): Server {
  const server = new Server({ name: "events-probe", version: "1.0.0" }, {
    capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } },
    instructions: "A test server with one harmless event, probe.tick.",
  });
  server.setRequestHandler("tools/list", () => ({ tools: [] }));
  server.setRequestHandler("events/list", { params: anyParams }, () => ({
    events: [{
      name: "probe.tick",
      description: "A harmless test event. It arrives once, shortly after you subscribe.",
      delivery: modes,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      payloadSchema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
    }],
  }));
  server.setRequestHandler("events/poll", { params: anyParams }, () => {
    polledSince ??= Date.now();
    const due = !polledOut && Date.now() - polledSince >= delayMs;
    if (due) {
      polledOut = true;
      log({ sent: "poll event", n: ++sent });
    }
    return { events: due ? [event(sent)] : [], cursor: null, truncated: false, hasMore: false, nextPollMs: 5000 };
  });
  server.setRequestHandler("events/subscribe", { params: anyParams }, () => {
    throw new ProtocolError(-32026, "This probe does not deliver webhooks.");
  });
  server.setRequestHandler("events/stream", { params: anyParams }, async (_params, ctx) => {
    const _meta = { [SUBSCRIPTION_ID]: ctx.mcpReq.id };
    const notify = (method: string, params: Record<string, unknown>) => ctx.mcpReq.notify({ method, params: { ...params, _meta } });
    await notify("notifications/events/active", { cursor: null, truncated: false, heartbeatMs: HEARTBEAT_MS });
    const beat = setInterval(() => void notify("notifications/events/heartbeat", { cursor: null }).catch(() => undefined), HEARTBEAT_MS);
    const tick = setTimeout(() => {
      log({ sent: "push event", n: ++sent });
      void notify("notifications/events/event", { ...event(sent), cursor: null }).catch(() => undefined);
    }, delayMs);
    await new Promise<void>((done) => ctx.mcpReq.signal.addEventListener("abort", () => done(), { once: true }));
    clearInterval(beat);
    clearTimeout(tick);
    log({ closed: "events/stream" });
    return { _meta };
  });
  return server;
}

const handler = createMcpHandler(() => probe());

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks).toString();
  let message: { method?: string; params?: Record<string, any> } = {};
  try { message = JSON.parse(body); } catch { /* logged as no method */ }
  const meta = message.params?._meta ?? {};
  log({
    http: req.method, method: message.method, event: message.params?.name,
    revision: req.headers["mcp-protocol-version"],
    client: message.params?.clientInfo ?? meta["io.modelcontextprotocol/clientInfo"],
    params: message.method?.startsWith("events/") ? Object.keys(message.params ?? {}) : undefined,
  });
  const gone = new AbortController();
  res.on("close", () => gone.abort());
  const answer = await handler.fetch(new Request(`http://127.0.0.1${req.url}`, {
    method: req.method ?? "GET",
    headers: Object.entries(req.headers).filter((h): h is [string, string] => typeof h[1] === "string"),
    signal: gone.signal,
    ...(body ? { body } : {}),
  }));
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  if (answer.body) {
    try { for await (const part of answer.body) res.write(part); } catch { /* the client went away */ }
  }
  res.end();
}).listen(Number(values.port), "127.0.0.1", () => log({ listening: `http://127.0.0.1:${values.port}/mcp`, modes }));
