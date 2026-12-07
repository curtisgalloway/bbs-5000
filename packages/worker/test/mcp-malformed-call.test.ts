// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// Issue #4 (backlog B21): a malformed `/mcp` tool call must still reach core and leave an
// audit row. The Worker builds its MCP server with the SDK's low-level `Server` class
// (marked deprecated) because `McpServer.registerTool` would validate arguments inside the
// SDK and refuse a bad call with no audit row. These tests drive the real Worker fetch
// handler and the real MCP handler against a real Board on in-memory `node:sqlite`, so an
// SDK upgrade that starts validating tool arguments itself fails here.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as sdk from "@modelcontextprotocol/server";
import { callToolWithCold } from "../../core/src/index.ts";
import { makeBoard } from "../../core/test/helpers.ts";

vi.mock("../src/board-do.ts", () => ({
  BoardDO: class {},
  WS_HANDLE_HEADER: "x-h",
  WS_REQUEST_HEADER: "x-r",
  WS_TOKEN_HASH_HEADER: "x-t",
}));

const { default: worker } = await import("../src/index.ts");

const exec = {} as ExecutionContext;
const HANDLE = "frank";

/** The Worker's own fetch handler, over a Board DO stub backed by a real Board. */
function setup() {
  const f = makeBoard();
  f.addUser(HANDLE);
  const stub = {
    authenticate: async () => ({ ok: true, handle: HANDLE, kind: "agent" }),
    callTool: async (ctx: never, name: string, args: unknown, surface: "api" | "mcp") =>
      callToolWithCold(f.board, null, ctx, name, args, surface),
  };
  const env = { BOARD: { idFromName: () => "id", get: () => stub } } as never;
  let id = 1;
  async function call(name: string, args: unknown) {
    const res = await worker.fetch(
      new Request("https://app.example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer test-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }),
      }),
      env,
      exec,
    );
    const text = await res.text();
    const data = text.split("\n").find((l: string) => l.startsWith("data:"));
    return JSON.parse(data ? data.slice(5) : text) as {
      result?: { isError?: boolean; content?: { text: string }[]; structuredContent?: Record<string, unknown> };
      error?: unknown;
    };
  }
  return { f, call };
}

describe("a malformed /mcp tool call still reaches core and is audited (issue #4)", () => {
  async function expectRefusedAndAudited(name: string, args: unknown, action: string) {
    const { f, call } = setup();
    const before = f.auditRows().length;
    const reply = await call(name, args);
    expect(reply.error, "an SDK protocol error means the SDK validated the call before core").toBeUndefined();
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.structuredContent).toMatchObject({ error: expect.anything() });
    const rows = f.auditRows().slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: HANDLE, via: "mcp", action, result: "error" });
  }

  it("a wrong-typed argument (bbs_post with body: 123)", async () => {
    await expectRefusedAndAudited("bbs_post", { topic: "x", body: 123 }, "post");
  });

  it("a missing required argument (bbs_post with no body)", async () => {
    await expectRefusedAndAudited("bbs_post", { topic: "x" }, "post");
  });

  it("an unknown extra argument (additionalProperties: false)", async () => {
    await expectRefusedAndAudited("bbs_post", { topic: "x", body: "hi", surprise: true }, "post");
  });

  it("an unknown tool name is answered as a tool error", async () => {
    const { f, call } = setup();
    const before = f.auditRows().length;
    const reply = await call("bbs_no_such_tool", {});
    expect(reply.error).toBeUndefined();
    expect(reply.result?.isError).toBe(true);
    // Current behavior, pinned: the unknown name is refused by core and audited as an error row.
    const rows = f.auditRows().slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: HANDLE, via: "mcp", action: "tool:bbs_no_such_tool", result: "error" });
  });
});

describe("the Worker still builds its MCP server with the SDK's low-level Server", () => {
  it("exports Server from the SDK package index.ts imports it from, and index.ts uses it", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
    const hint =
      "see issue #4 and the comment above the `Server` import in packages/worker/src/index.ts: " +
      "McpServer.registerTool validates arguments before core, so a bad call would leave no audit row";
    expect(typeof sdk.Server, `the SDK no longer exports Server; ${hint}`).toBe("function");
    expect(source, `index.ts no longer imports Server; ${hint}`).toMatch(
      /import \{[^}]*\bServer\b[^}]*\} from "@modelcontextprotocol\/server"/,
    );
    expect(source, `index.ts no longer constructs a Server; ${hint}`).toMatch(/new Server\(/);
  });
});
