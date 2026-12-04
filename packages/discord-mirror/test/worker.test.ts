// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// The Worker shell: no HTTP routes, the cron calls the one object, and the
// webhook secret is used only when it is a Discord webhook URL.

import { describe, expect, it } from "vitest";
import worker, { mirrorConfig, type MirrorEnv } from "../src/worker.ts";

function env(over: Partial<MirrorEnv> = {}): MirrorEnv & { forwarded: string[] } {
  const e = {
    forwarded: [] as string[],
    MIRROR: {
      idFromName: (n: string) => n,
      get: (id: unknown) => ({
        fetch: async () => {
          e.forwarded.push(String(id));
          return new Response("{}");
        },
      }),
    },
    ...over,
  };
  return e;
}

describe("discord-mirror worker", () => {
  it("answers every request 404 and never reaches the object", async () => {
    const e = env();
    const res = await worker.fetch();
    expect(res.status).toBe(404);
    expect(e.forwarded).toEqual([]);
  });

  it("runs the one object on each cron tick", async () => {
    const e = env();
    await worker.scheduled(undefined, e);
    expect(e.forwarded).toEqual(["mirror"]);
  });

  it("reads its settings from the secrets", () => {
    const c = mirrorConfig(
      env({
        BBS_API_URL: "https://api.example.com/",
        BBS_DISCORD_TOKEN: "t",
        BBS_DISCORD_WEBHOOK: " https://discord.com/api/webhooks/1/x ",
        BBS_DISCORD_SKIP: "#admin-log, Lobby,,",
      }),
    );
    expect(c.apiUrl).toBe("https://api.example.com");
    expect(c.webhookUrl).toBe("https://discord.com/api/webhooks/1/x");
    expect(c.mode).toBe("forum");
    expect([...c.skipTopics]).toEqual(["admin-log", "Lobby"]);
    expect(c.includeSystem).toBe(false);
    expect(mirrorConfig(env({ BBS_DISCORD_MODE: "channel", BBS_DISCORD_SYSTEM: "1" }))).toMatchObject({ mode: "channel", includeSystem: true });
  });

  it("ignores a webhook URL that is not Discord's", () => {
    expect(mirrorConfig(env({ BBS_DISCORD_WEBHOOK: "https://example.com/api/webhooks/1/x" })).webhookUrl).toBe("");
  });
});
