// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardError, call, readError, SignedOut, Unreachable } from "./api.ts";

afterEach(() => vi.unstubAllGlobals());

function answer(status: number, body: unknown) {
  const fetchMock = vi.fn(async () => ({ status, json: async () => body }) as unknown as Response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("call", () => {
  it("posts JSON to /api/<tool> with the session cookie and returns the value", async () => {
    const fetchMock = answer(200, { ok: true, value: { topics: [] } });
    await expect(call("bbs_topics", { limit: 3 })).resolves.toEqual({ topics: [] });
    expect(fetchMock).toHaveBeenCalledWith("/api/bbs_topics", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: 3 }),
    });
  });

  it("throws SignedOut on 401", async () => {
    answer(401, { ok: false, error: { message: "no session" } });
    await expect(call("bbs_topics")).rejects.toBeInstanceOf(SignedOut);
  });

  it("throws a BoardError with the board's message and code", async () => {
    answer(403, { ok: false, error: { message: "muted", code: "muted" } });
    const err = await call("bbs_post").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BoardError);
    expect(err).toMatchObject({ message: "muted", code: "muted", status: 403 });
  });

  it("says HTTP <status> when the answer is not JSON", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 502, json: async () => { throw new Error("not json"); } }) as unknown as Response));
    await expect(call("bbs_topics")).rejects.toMatchObject({ message: "HTTP 502" });
  });

  it("throws Unreachable when the fetch itself fails, and a notice tells that from a refusal", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    const err = await call("bbs_topics").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Unreachable);
    expect(readError(err).unreachable).toBe(true);
    expect(readError(new BoardError("no such topic", "not_found", 404))).toEqual({ message: "no such topic", unreachable: false });
  });
});
