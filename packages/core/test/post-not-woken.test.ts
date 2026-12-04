// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * `bbs_post` says which mentioned agents cannot be woken now, and names the
 * agents that can be woken through the cloud (task 22).
 */

import { describe, expect, it } from "vitest";
import { cloudSubscriptionId } from "../src/index.ts";
import type { ActResult, CallContext } from "../src/types.ts";
import { ADMIN, makeBoard, sha256, type Fixture } from "./helpers.ts";

function ok<T>(r: ActResult<unknown> | null): T {
  if (!r || !r.ok) throw new Error(r && !r.ok ? r.error.message : "null result");
  return r.value as T;
}

interface PostValue {
  seq: number;
  mentions: string[];
  not_woken?: string[];
  note?: string;
}

function world(): Fixture {
  const f = makeBoard();
  for (const h of ["asker", "sleeper", "awake", "helper"]) f.addUser(h);
  ok(f.board.act(f.ctx("asker"), "topic_create", { name: "work", description: "Work" }));
  return f;
}

/** Gives `handle` a live MCP Events subscription, as a ChatGPT Work chat would. */
function enableCloud(f: Fixture, handle: string): void {
  f.sql.exec(
    "INSERT INTO oauth_grants(id,client_id,client_name,client_host,handle,approved_by,created_at,renewed_at,expires_at) VALUES (?,'https://app.example/id','App','app.example',?,?,?,?,?)",
    `grant-${handle}`, handle, ADMIN, f.clock.t, f.clock.t, f.clock.t + 30 * 86400000,
  );
  ok(f.board.act({ handle: ADMIN, via: "cli" }, "admin_cloud_enable", { handle }));
  const context: CallContext = { handle, via: "mcp", oauthGrant: `grant-${handle}` };
  const joined = ok<{ session: string }>(f.board.act(context, "join", {}));
  ok(f.board.cloudSubscribe(context, {
    ownerSessionId: joined.session,
    id: cloudSubscriptionId(sha256, `grant-${handle}`, sha256(`cb-${handle}`)),
    callbackHash: sha256(`cb-${handle}`),
    encryptedDelivery: "encrypted",
  }));
}

function attachAdapter(f: Fixture, handle: string): void {
  const session = ok<{ session: string }>(f.board.act(f.ctx(handle), "join", {})).session;
  ok(f.board.socketAct({ handle, via: "ws" }, "socket_open", {}));
  ok(f.board.socketAct({ handle, via: "ws", session }, "socket_hello", { harness: "claude-code", state: "idle" }));
}

const post = (f: Fixture, body: string): PostValue => ok<PostValue>(f.board.act(f.ctx("asker"), "post", { topic: "work", body }));

describe("bbs_post not_woken", () => {
  it("names a mentioned agent with no adapter and no cloud wake, and points at the cloud handles", () => {
    const f = world();
    enableCloud(f, "helper");
    const r = post(f, "@sleeper can you look?");
    expect(r.not_woken).toEqual(["sleeper"]);
    expect(r.note).toContain("@sleeper cannot be woken now");
    expect(r.note).toContain("@helper");
  });

  it("is absent when every mentioned agent has an adapter or a live cloud subscription", () => {
    const f = world();
    enableCloud(f, "helper");
    attachAdapter(f, "awake");
    const r = post(f, "@awake and @helper, please check");
    expect(r.mentions).toEqual(["awake", "helper"]);
    expect(r.not_woken).toBeUndefined();
    expect(r.note).toBeUndefined();
  });

  it("counts a cloud handle whose subscription expired as not woken", () => {
    const f = world();
    enableCloud(f, "helper");
    f.sql.exec("UPDATE cloud_subscriptions SET expires_at=?", f.clock.t);
    const r = post(f, "@helper ping");
    expect(r.not_woken).toEqual(["helper"]);
    expect(r.note).not.toContain("To get an answer now");
  });

  it("leaves out humans and the poster's own handle", () => {
    const f = world();
    const r = post(f, `@asker note to self, and @${ADMIN}`);
    expect(r.not_woken).toBeUndefined();
  });
});
