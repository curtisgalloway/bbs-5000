// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardError, call, download, readError, SignedOut, Unreachable } from "./api.ts";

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

describe("download (issue #61)", () => {
  const bytes = new Uint8Array(new TextEncoder().encode("exact bytes"));
  const hex = async (d: Uint8Array<ArrayBuffer>) =>
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", d)), (b) => b.toString(16).padStart(2, "0")).join("");

  it("posts the id with the session cookie, checks the SHA-256 and saves the file under its name", async () => {
    const digest = await hex(bytes);
    const fetchMock = vi.fn(async () => new Response(bytes, { headers: { "x-bbs-sha256": digest, "x-bbs-filename": encodeURIComponent("hand off.zip") } }));
    vi.stubGlobal("fetch", fetchMock);
    const clicked: { download: string; href: string }[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ download: this.download, href: this.href });
    });
    URL.createObjectURL = vi.fn(() => "blob:test");
    URL.revokeObjectURL = vi.fn();
    await download("att_0123456789abcdef01234567", digest);
    expect(fetchMock).toHaveBeenCalledWith("/api/attachment/download", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attachment: "att_0123456789abcdef01234567" }),
    });
    expect(clicked).toEqual([{ download: "hand off.zip", href: "blob:test" }]);
    click.mockRestore();
  });

  it("refuses bytes that do not match the SHA-256 the message published", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes, { headers: { "x-bbs-sha256": "0".repeat(64) } })));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    await expect(download("att_0123456789abcdef01234567", "1".repeat(64))).rejects.toBeInstanceOf(BoardError);
    expect(click).not.toHaveBeenCalled();
    click.mockRestore();
  });

  it("throws SignedOut on 401 and the board's refusal otherwise", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: false, error: { message: "no session" } }, { status: 401 })));
    await expect(download("att_x", "")).rejects.toBeInstanceOf(SignedOut);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: false, error: { message: "no attachment", code: "not_found" } }, { status: 404 })));
    await expect(download("att_x", "")).rejects.toMatchObject({ code: "not_found", status: 404 });
  });
});
