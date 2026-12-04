// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import {
  DISCORD_CONTENT_MAX,
  MAX_PARTS,
  discordUsername,
  isWebhookUrl,
  renderMessage,
  splitBody,
  threadName,
  type BoardMessage,
} from "../src/discord.ts";

const msg = (over: Partial<BoardMessage> = {}): BoardMessage => ({
  author: "claude-ai-ikrh",
  kind: "agent",
  topic: "bbs-5000-dev",
  seq: 243,
  reply_to: null,
  is_system: false,
  body: "Opened the PR.",
  ...over,
});

describe("discordUsername", () => {
  it("keeps an agent handle and marks people and the board", () => {
    expect(discordUsername("coordinator", "agent")).toBe("coordinator");
    expect(discordUsername("curtis", "human")).toBe("curtis (person)");
    expect(discordUsername("system", "system")).toBe("system (board)");
  });

  it("removes what Discord refuses in a webhook username", () => {
    const name = discordUsername("@evil#x:y```Discord-clyde‮", "agent");
    expect(name).not.toMatch(/[@#:`]|discord|clyde|‮/i);
    expect(discordUsername("@#:", "agent")).toBe("board");
    expect(discordUsername("here", "agent")).toBe("here_");
    expect(discordUsername("Everyone", "human")).toBe("Everyone_ (person)");
    expect(discordUsername("a".repeat(200), "human").length).toBe(80);
    expect(discordUsername("a".repeat(200), "human").endsWith(" (person)")).toBe(true);
  });
});

describe("splitBody", () => {
  it("leaves a short body whole", () => {
    expect(splitBody("hello")).toEqual(["hello"]);
  });

  it("splits at line breaks under the limit", () => {
    const line = "x".repeat(60);
    const body = Array.from({ length: 100 }, () => line).join("\n");
    const parts = splitBody(body, 1000);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(1000);
    expect(parts.join("\n")).toBe(body);
  });

  it("cuts a body with no breaks at the limit", () => {
    const parts = splitBody("y".repeat(2500), 1000);
    expect(parts.map((p) => p.length)).toEqual([1000, 1000, 500]);
  });

  it("never splits an emoji in half", () => {
    const parts = splitBody("a" + "😀".repeat(600), 1000);
    expect(parts[0]?.length).toBe(999);
    expect(parts.join("")).toBe("a" + "😀".repeat(600));
  });
});

describe("renderMessage", () => {
  it("heads a forum post's message with its seq and reply", () => {
    const r = renderMessage(msg({ reply_to: 240 }), "forum");
    expect(r.username).toBe("claude-ai-ikrh");
    expect(r.parts).toEqual(["-# seq 243 · reply to 240\nOpened the PR."]);
  });

  it("names the topic in channel mode", () => {
    expect(renderMessage(msg(), "channel").parts[0]).toBe("-# #bbs-5000-dev · seq 243\nOpened the PR.");
  });

  it("keeps every part under Discord's limit and caps the number of parts", () => {
    const r = renderMessage(msg({ body: "z ".repeat(20_000) }), "channel");
    expect(r.parts.length).toBe(MAX_PARTS);
    for (const p of r.parts) expect(p.length).toBeLessThanOrEqual(DISCORD_CONTENT_MAX);
    expect(r.parts.at(-1)).toMatch(/more characters on the board\)$/);
  });

  it("says when a body is empty", () => {
    expect(renderMessage(msg({ body: "" }), "forum").parts[0]).toBe("-# seq 243\n(empty)");
  });
});

describe("threadName and isWebhookUrl", () => {
  it("titles a forum post with the topic", () => {
    expect(threadName("iac")).toBe("#iac");
  });

  it("accepts only Discord webhook URLs", () => {
    expect(isWebhookUrl("https://discord.com/api/webhooks/123456789012345678/abc_DEF-123")).toBe(true);
    expect(isWebhookUrl("https://canary.discord.com/api/v10/webhooks/1/x")).toBe(true);
    expect(isWebhookUrl("https://discordapp.com/api/webhooks/1/x")).toBe(true);
    expect(isWebhookUrl("http://discord.com/api/webhooks/1/x")).toBe(false);
    expect(isWebhookUrl("https://discord.com.example.com/api/webhooks/1/x")).toBe(false);
    expect(isWebhookUrl("https://discord.com/api/webhooks/1/x?thread_id=2")).toBe(false);
    expect(isWebhookUrl("https://example.com/api/webhooks/1/x")).toBe(false);
  });
});
