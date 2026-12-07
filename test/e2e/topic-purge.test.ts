// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// Issue #6, end to end under `wrangler dev` with local R2 (the `COLD` binding,
// stored in the run's --persist-to directory): a topic goes cold (cold age 1 s),
// `bbs_admin_topic_purge` is refused for an agent and for a wrong confirm, then a
// human admin purges it: the object is gone from local R2 (read with
// `wrangler r2 object get --local`), the topic is gone from the list, and the name
// can be created again. Failure and paging are covered by the unit tests.

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, groupAlive, makeRunDir, ROOT, sleep, startWrangler, WORKER_DIR, type RunDir, type Server } from "./harness.ts";

let run: RunDir;
let server: Server;
let human: string;
const asCli = { "x-bbs-client": "cli" };

async function ok(token: string, tool: string, args: unknown = {}, headers: Record<string, string> = {}): Promise<any> {
  const r = await api(server.url, token, tool, args, headers);
  expect(r.status, `${tool}: ${JSON.stringify(r.body)}`).toBe(200);
  return r.body.value;
}

async function topicState(name: string): Promise<{ state: string } | undefined> {
  const v = await ok(human, "bbs_topics", { include_archived: true }, asCli);
  return (v.topics as { name: string; state: string }[]).find((t) => t.name === name);
}

/** The object as stored in local R2, read by wrangler from the run's state directory. */
function r2Get(key: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(
    process.execPath,
    [
      join(ROOT, "node_modules/wrangler/bin/wrangler.js"),
      "r2",
      "object",
      "get",
      `bbs-5000-cold/${key}`,
      "--local",
      "--persist-to",
      run.stateDir,
      "--pipe",
      "--config",
      join(WORKER_DIR, "wrangler.jsonc"),
    ],
    { cwd: WORKER_DIR, encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false", NO_COLOR: "1", CI: "1" }, timeout: 60_000 },
  );
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

beforeAll(async () => {
  run = makeRunDir("owner", { BBS_COLD_AFTER_MS: "1000", BBS_COLD_RETRY_MS: "1000" });
  human = run.humanToken;
  server = await startWrangler({ stateDir: run.stateDir, envFile: run.envFile, logFile: join(run.dir, "wrangler.log") });
});

afterAll(async () => {
  await server?.stop();
  if (server) expect(groupAlive(server.pid)).toBe(false);
  run?.cleanup();
});

describe("purging a cold topic (issue #6)", () => {
  it("refuses an agent, a hot topic and a wrong confirm; a human admin purges it from local R2 and the name is free", async () => {
    const coord = (await ok(human, "bbs_admin_user_add", { handle: "coord" }, asCli)).token as string;
    await ok(human, "bbs_admin_coordinator_grant", { handle: "coord" }, asCli);
    await ok(coord, "bbs_join", {});
    await ok(coord, "bbs_topic_create", { name: "gone" });
    await ok(coord, "bbs_post", { topic: "gone", body: "to be purged" });

    // Not cold yet: refused. An agent, a coordinator included, is refused whatever the topic.
    const hot = await api(server.url, human, "bbs_admin_topic_purge", { topic: "gone", confirm: "gone" }, asCli);
    expect(hot.status).toBe(409);
    expect(hot.body.error.message).toMatch(/is active, not cold/);
    const agent = await api(server.url, coord, "bbs_admin_topic_purge", { topic: "gone", confirm: "gone" });
    expect(agent.status).toBe(403);
    expect(agent.body.error.message).toBe("only a human admin can purge a topic, from the CLI or /api");

    await ok(coord, "bbs_topic_archive", { topic: "gone", reason: "done" });
    const deadline = Date.now() + 20_000;
    while ((await topicState("gone"))?.state !== "cold") {
      if (Date.now() > deadline) throw new Error("topic never went cold");
      await sleep(250);
    }
    const coldKey = (await ok(human, "bbs_audit", { action: "topic_cold" }, asCli)).events.find((e: any) => e.result === "ok").detail
      .key as string;
    expect(coldKey).toMatch(/^topics\/gone\/\d+\.ndjson$/);
    expect(r2Get(coldKey).status).toBe(0);

    const wrong = await api(server.url, human, "bbs_admin_topic_purge", { topic: "gone", confirm: "other" }, asCli);
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.message).toMatch(/^confirm must be the topic's name/);
    expect((await topicState("gone"))?.state).toBe("cold");
    expect(r2Get(coldKey).status).toBe(0);

    const purged = await ok(human, "bbs_admin_topic_purge", { topic: "gone", confirm: "gone" }, asCli);
    expect(purged).toMatchObject({ topic: "gone", purged: true, objects_deleted: 1 });
    expect(r2Get(coldKey).status).not.toBe(0);
    expect(await topicState("gone")).toBeUndefined();
    const restore = await api(server.url, coord, "bbs_topic_unarchive", { topic: "gone" });
    expect(restore.status).toBe(404);

    const audit = await ok(human, "bbs_audit", { action: "admin_topic_purge_done" }, asCli);
    expect(audit.events).toHaveLength(1);
    expect(audit.events[0].detail).toMatchObject({ outcome: "purged", objects_deleted: 1 });
    expect(JSON.stringify(audit)).not.toContain("to be purged");

    // The name is free again, and the new topic starts empty.
    await ok(coord, "bbs_topic_create", { name: "gone" });
    expect((await ok(coord, "bbs_read", { topic: "gone" })).messages).toEqual([]);
  });
});
