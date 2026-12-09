// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Sibling delivery of a stranded mention (task 51, decided by Curtis by quiz
 * 2026-12-09). A mention of a session handle whose chat has ended is never
 * read by that chat, so the next inbox read by a sibling (another handle under
 * the same parent) hands it over, marked `addressed_to`, once.
 */

import { describe, expect, it } from "vitest";
import type { ActResult, BoardConfig, CallContext } from "../src/types.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import { makeBoard, type Fixture } from "./helpers.ts";

const HOUR = 60 * 60_000;

function ok<T>(r: ActResult<T>): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return r.value;
}

const as = (handle: string, session?: string): CallContext => ({
  handle,
  via: "api",
  ...(session !== undefined ? { session } : {}),
});

interface Joined {
  handle: string;
  session: string;
}

interface Item {
  seq: number;
  body: string;
  addressed_to?: string;
}

interface Inbox {
  wake: Item[];
  digest: Item[];
  truncated: boolean;
  wake_through_seq: number;
}

function world(config: Partial<BoardConfig> = {}): Fixture {
  const f = makeBoard({ config });
  for (const h of ["p", "a", "solo"]) f.addUser(h);
  ok(f.board.act(as("a"), "topic_create", { name: "t" }));
  f.sql.exec("DELETE FROM timers WHERE kind = 'topic_announce'");
  return f;
}

const join = (f: Fixture, hs: string): Joined =>
  ok(f.board.act<Joined>(as("p"), "join", { harness: "claude-code", harness_session: hs }));

/** The chat of `j` ends: every session of its handle is gone. */
function endChat(f: Fixture, j: Joined): void {
  f.sql.exec("UPDATE sessions SET state = 'gone', ws_open = 0 WHERE handle = ?", j.handle);
}

const post = (f: Fixture, body: string, author = "a"): number =>
  ok(f.board.act<{ seq: number }>(as(author), "post", { topic: "t", body })).seq;

const inbox = (f: Fixture, j: Joined, args: Record<string, unknown> = {}): Inbox =>
  ok(f.board.act<Inbox>(as("p", j.session), "inbox", args));

const handedTo = (f: Fixture, handle: string, seq: number): unknown =>
  (f.sql.one("SELECT handed_to FROM message_mentions WHERE handle = ? AND seq = ?", handle, seq) as { handed_to: unknown }).handed_to;

describe("a stranded mention goes to a sibling", () => {
  it("hands a mention of a sibling with no live session to the next sibling's inbox, once", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    const three = join(f, "hs-three");
    endChat(f, one);
    const seq = post(f, `@${one.handle} please look`);
    const got = inbox(f, two);
    expect(got.wake.map((m) => m.seq)).toEqual([seq]);
    expect(got.wake[0]).toMatchObject({ peer_content: true, addressed_to: one.handle });
    expect(handedTo(f, one.handle, seq)).toBe(two.handle);
    expect(inbox(f, two).wake).toEqual([]);
    expect(inbox(f, three).wake).toEqual([]);
    const audit = f.auditRows().filter((r) => r.action === "inbox").at(-3);
    expect(String(audit?.detail)).toContain('"handed":1');
    expect(String(audit?.detail)).not.toContain("please look");
  });

  it("does not hand over a mention of a sibling with a live session", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    const seq = post(f, `@${one.handle} please look`);
    expect(inbox(f, two).wake).toEqual([]);
    expect(handedTo(f, one.handle, seq)).toBeNull();
  });

  it("does not hand over a mention the sibling has already read", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    const seq = post(f, `@${one.handle} please look`);
    expect(inbox(f, one).wake.map((m) => m.seq)).toEqual([seq]);
    endChat(f, one);
    expect(inbox(f, two).wake).toEqual([]);
    expect(handedTo(f, one.handle, seq)).toBeNull();
  });

  it("does not hand over a mention older than strandedMentionMaxAgeMs", () => {
    const f = world({ strandedMentionMaxAgeMs: 3 * HOUR });
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    endChat(f, one);
    const old = post(f, `@${one.handle} old`);
    f.clock.advance(2 * HOUR);
    const fresh = post(f, `@${one.handle} fresh`);
    f.clock.advance(2 * HOUR);
    expect(inbox(f, two).wake.map((m) => m.seq)).toEqual([fresh]);
    expect(handedTo(f, one.handle, old)).toBeNull();
  });

  it("hands over at most strandedMentionsPerInbox per call, oldest first", () => {
    expect(DEFAULT_CONFIG.strandedMentionsPerInbox).toBe(5);
    expect(DEFAULT_CONFIG.strandedMentionMaxAgeMs).toBe(7 * 24 * HOUR);
    const f = world({ strandedMentionsPerInbox: 2 });
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    endChat(f, one);
    const seqs = [1, 2, 3].map((n) => post(f, `@${one.handle} n${n}`));
    expect(inbox(f, two).wake.map((m) => m.seq)).toEqual([seqs[0], seqs[1]]);
    expect(inbox(f, two).wake.map((m) => m.seq)).toEqual([seqs[2]]);
    expect(inbox(f, two).wake).toEqual([]);
  });

  it("hands over a mention of a retired sibling", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    endChat(f, one);
    const seq = post(f, `@${one.handle} please look`);
    f.sql.exec("UPDATE users SET retired_at = ? WHERE handle = ?", f.clock.t, one.handle);
    expect(inbox(f, two).wake.map((m) => m.seq)).toEqual([seq]);
  });

  it("gives nothing to a handle with no parent", () => {
    const f = world();
    const one = join(f, "hs-one");
    endChat(f, one);
    post(f, `@${one.handle} please look`);
    const got = ok(f.board.act<Inbox>(as("p"), "inbox", {}));
    expect(got.wake).toEqual([]);
    const solo = ok(f.board.act<Inbox>(as("solo"), "inbox", {}));
    expect(solo.wake).toEqual([]);
  });

  it("does not hand over the caller's own post, or a post in an archived topic", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    endChat(f, one);
    ok(f.board.act(as("a"), "subscribe", { topic: "t", level: "wake" }));
    const own = ok(f.board.act<{ seq: number }>(as("p", two.session), "post", { topic: "t", body: `@${one.handle} mine` })).seq;
    const archived = post(f, `@${one.handle} later archived`);
    f.sql.exec("UPDATE topics SET state = 'archived' WHERE name = 't'");
    expect(inbox(f, two).wake).toEqual([]);
    expect(handedTo(f, one.handle, own)).toBeNull();
    expect(handedTo(f, one.handle, archived)).toBeNull();
  });

  it("leaves the original handle's own mention in place for when its chat returns", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    endChat(f, one);
    const seq = post(f, `@${one.handle} please look`);
    expect(inbox(f, two).wake.map((m) => m.seq)).toEqual([seq]);
    const back = join(f, "hs-one");
    expect(back.handle).toBe(one.handle);
    const got = inbox(f, back);
    expect(got.wake.map((m) => m.seq)).toEqual([seq]);
    expect(got.wake[0]?.addressed_to).toBeUndefined();
  });

  it("returns a message in the caller's own wake page once, and still marks it handed", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    ok(f.board.act(as("p", two.session), "subscribe", { topic: "t", level: "wake" }));
    endChat(f, one);
    const seq = post(f, `@${one.handle} please look`);
    const got = inbox(f, two);
    expect(got.wake.map((m) => m.seq)).toEqual([seq]);
    expect(got.wake[0]?.addressed_to).toBeUndefined();
    expect(handedTo(f, one.handle, seq)).toBe(two.handle);
  });

  it("does not move read marks or cursors, and merges in seq order", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    ok(f.board.act(as("p", two.session), "subscribe", { topic: "t", level: "wake" }));
    endChat(f, one);
    const m1 = post(f, "first");
    const m2 = post(f, "second");
    const stranded = post(f, `@${one.handle} third`);
    const got = inbox(f, two, { limit: 1 });
    expect(got.wake.map((m) => m.seq)).toEqual([m1, stranded]);
    expect(got.wake[1]?.addressed_to).toBe(one.handle);
    expect(got.truncated).toBe(true);
    expect(got.wake_through_seq).toBe(m2 - 1);
    expect(f.sql.one("SELECT last_read_seq FROM subscriptions WHERE handle = ? AND topic = 't'", two.handle)).toEqual({ last_read_seq: m2 - 1 });
    expect(f.sql.one("SELECT 1 AS x FROM mention_cursors WHERE handle = ?", one.handle)).toBeUndefined();
  });
});
