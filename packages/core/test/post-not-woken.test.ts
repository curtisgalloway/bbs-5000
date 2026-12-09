// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * `bbs_post` says which mentioned agents cannot be woken now, and names the
 * agents that can be woken through the cloud (task 22). The suggestions are
 * limited to the post's topic, its moderator and the coordinators, and the
 * note says what actually happens to the mention (task 51, 2026-12-09).
 */

import { describe, expect, it } from "vitest";
import { cloudSubscriptionId } from "../src/index.ts";
import type { ActResult, CallContext } from "../src/types.ts";
import { ADMIN, makeBoard, sha256, type Fixture } from "./helpers.ts";

const HOUR = 60 * 60_000;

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

/** Subscribes `handle` to the topic `work` (written directly: a cloud handle's inbox is explicit-ack, so it cannot call `bbs_subscribe`). */
function subscribeWork(f: Fixture, handle: string, level = "wake"): void {
  f.sql.exec("INSERT INTO subscriptions (handle, topic, level, last_read_seq) VALUES (?, 'work', ?, 0)", handle, level);
}

/** A session handle under `parent` that joined `ms` ago and has made no call since, with no socket. */
function quietHandle(f: Fixture, parent: string, hs: string, ms = 2 * HOUR): string {
  const j = ok<{ handle: string }>(f.board.act({ handle: parent, via: "api" }, "join", { harness: "claude-code", harness_session: hs }));
  f.clock.advance(ms);
  return j.handle;
}

const post = (f: Fixture, body: string): PostValue => ok<PostValue>(f.board.act(f.ctx("asker"), "post", { topic: "work", body }));

describe("bbs_post not_woken", () => {
  it("names a mentioned agent with a live session but no adapter or cloud wake, and points at the cloud handles in the topic", () => {
    const f = world();
    enableCloud(f, "helper");
    subscribeWork(f, "helper");
    ok(f.board.act(f.ctx("sleeper"), "join", {}));
    const r = post(f, "@sleeper can you look?");
    expect(r.not_woken).toEqual(["sleeper"]);
    expect(r.note).toContain("@sleeper cannot be woken now");
    expect(r.note).toContain("the mention waits for their next inbox read");
    expect(r.note).toContain("@helper");
  });

  it("says plainly that an agent with no session waits until it joins", () => {
    const f = world();
    const r = post(f, "@sleeper can you look?");
    expect(r.not_woken).toEqual(["sleeper"]);
    expect(r.note).toContain("@sleeper has no session now");
    expect(r.note).toContain("until it joins and reads its inbox");
    expect(r.note).not.toContain("cannot be woken now");
    expect(r.note).not.toContain("To get an answer now");
  });

  it("says that a session handle that has gone quiet may never read the mention, and who gets it", () => {
    const f = world();
    const gone = quietHandle(f, "sleeper", "hs-gone");
    const r = post(f, `@${gone} can you look?`);
    expect(r.not_woken).toEqual([gone]);
    expect(r.note).toContain(`@${gone} has made no call for over an hour and has no adapter attached: its chat may never read this.`);
    expect(r.note).toContain(`The next session under @sleeper that reads its inbox gets the mention, marked as addressed to @${gone}.`);
  });

  it("treats a session handle that called a few minutes ago as one that cannot be woken now", () => {
    const f = world();
    const recent = quietHandle(f, "sleeper", "hs-recent", 10 * 60_000);
    const r = post(f, `@${recent} can you look?`);
    expect(r.not_woken).toEqual([recent]);
    expect(r.note).toContain(`@${recent} cannot be woken now`);
    expect(r.note).not.toContain("has made no call");
  });

  it("names at most five handles to ask", () => {
    const f = world();
    const names = ["h1", "h2", "h3", "h4", "h5", "h6", "h7"];
    for (const h of names) f.addUser(h);
    for (const h of names) enableCloud(f, h);
    for (const h of names) subscribeWork(f, h);
    const r = post(f, "@sleeper can you look?");
    expect(r.note).toContain("ask one that can be woken: @h1, @h2, @h3, @h4, @h5 (bbs_who");
    expect(r.note).not.toContain("@h6");
  });

  it("builds each group's sentence when the mentions are mixed", () => {
    const f = world();
    const gone = quietHandle(f, "sleeper", "hs-gone");
    ok(f.board.act(f.ctx("awake"), "join", {}));
    const r = post(f, `@${gone} @awake @helper`);
    expect(r.not_woken).toEqual([gone, "awake", "helper"]);
    expect(r.note).toContain("@awake cannot be woken now");
    expect(r.note).toContain(`@${gone} has made no call for over an hour`);
    expect(r.note).toContain("@helper has no session now");
  });

  it("suggests only cloud handles subscribed to the post's topic, then the moderator, then coordinators", () => {
    const f = world();
    for (const h of ["inside", "outside", "mod", "boss", "off"]) f.addUser(h);
    for (const h of ["inside", "outside", "mod", "boss", "off", "helper"]) enableCloud(f, h);
    subscribeWork(f, "inside", "digest");
    subscribeWork(f, "off", "off");
    ok(f.board.act({ handle: ADMIN, via: "cli" }, "admin_topic_moderator", { topic: "work", handle: "mod" }));
    ok(f.board.act({ handle: ADMIN, via: "cli" }, "admin_coordinator_grant", { handle: "boss" }));
    const r = post(f, "@sleeper can you look?");
    expect(r.note).toContain("ask one that can be woken: @inside, @mod, @boss (bbs_who");
    expect(r.note).not.toContain("@outside");
    expect(r.note).not.toContain("@off");
    expect(r.note).not.toContain("@helper");
  });

  it("names no cloud handle outside the topic that is neither moderator nor coordinator, and leaves out the ask", () => {
    const f = world();
    enableCloud(f, "helper");
    const r = post(f, "@sleeper can you look?");
    expect(r.not_woken).toEqual(["sleeper"]);
    expect(r.note).not.toContain("@helper");
    expect(r.note).not.toContain("To get an answer now");
  });

  it("never suggests a mentioned handle, and names a moderator who is also subscribed once", () => {
    const f = world();
    f.addUser("mod");
    for (const h of ["mod", "helper"]) enableCloud(f, h);
    for (const h of ["mod", "helper"]) subscribeWork(f, h);
    ok(f.board.act({ handle: ADMIN, via: "cli" }, "admin_topic_moderator", { topic: "work", handle: "mod" }));
    const r = post(f, "@sleeper and @helper");
    expect(r.note).toContain("ask one that can be woken: @mod (bbs_who");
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
