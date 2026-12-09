// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Sibling delivery of a stranded mention (task 51, decided by Curtis by quiz
 * 2026-12-09). A mention of a session handle whose chat has gone quiet (no
 * adapter socket open and no call for `strandedMentionQuietMs`) is never read
 * by that chat, so the next inbox read by a sibling (another handle under the
 * same parent) hands it over, marked `addressed_to` (a list), once. Sessions
 * reach their state through the real paths: a join, a socket, a socket close,
 * and the injected clock.
 */

import { describe, expect, it } from "vitest";
import type { ActResult, BoardConfig, CallContext } from "../src/types.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import { makeBoard, type Fixture } from "./helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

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
  addressed_to?: string[];
}

interface Inbox {
  wake: Item[];
  digest: Item[];
  truncated: boolean;
  wake_through_seq: number;
  more_addressed?: boolean;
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

const ws = (handle = "p"): CallContext => ({ handle, via: "ws" });

/** A chat attaches an adapter socket, as a local harness does. */
function openSocket(f: Fixture, j: Joined): void {
  ok(f.board.socketAct(ws(), "socket_open", {}));
  ok(f.board.socketAct({ ...ws(), session: j.session }, "socket_hello", { harness: "claude-code", state: "idle" }));
}

/** The chat's socket closes; the session row itself stays, as it does in real use. */
function closeSocket(f: Fixture, j: Joined): void {
  ok(f.board.socketAct(ws(), "socket_close", { session: j.session }));
}

const post = (f: Fixture, body: string, author = "a"): number =>
  ok(f.board.act<{ seq: number }>(as(author), "post", { topic: "t", body })).seq;

const inbox = (f: Fixture, j: Joined, args: Record<string, unknown> = {}): Inbox =>
  ok(f.board.act<Inbox>(as("p", j.session), "inbox", args));

const handedTo = (f: Fixture, handle: string, seq: number): unknown =>
  (f.sql.one("SELECT handed_to FROM message_mentions WHERE handle = ? AND seq = ?", handle, seq) as { handed_to: unknown }).handed_to;

describe("a stranded mention goes to a sibling", () => {
  it("hands a mention of a sibling that has gone quiet to the next sibling's inbox, once", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    const three = join(f, "hs-three");
    const seq = post(f, `@${one.handle} please look`);
    f.clock.advance(2 * HOUR);
    const got = inbox(f, two);
    expect(got.wake.map((m) => m.seq)).toEqual([seq]);
    expect(got.wake[0]).toMatchObject({ peer_content: true, addressed_to: [one.handle] });
    expect(handedTo(f, one.handle, seq)).toBe(two.handle);
    expect(inbox(f, two).wake).toEqual([]);
    expect(inbox(f, three).wake).toEqual([]);
    const audit = f.auditRows().filter((r) => r.action === "inbox").at(-3);
    expect(String(audit?.detail)).toContain('"handed":1');
    expect(String(audit?.detail)).not.toContain("please look");
  });

  it("does not hand over a mention of a sibling whose socket is open, however long it has been idle", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    openSocket(f, one);
    const seq = post(f, `@${one.handle} please look`);
    f.clock.advance(5 * HOUR);
    expect(inbox(f, two).wake).toEqual([]);
    expect(handedTo(f, one.handle, seq)).toBeNull();
  });

  it("waits the quiet time after a socket closes: not handed at 10 minutes, handed after an hour", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    openSocket(f, one);
    const seq = post(f, `@${one.handle} please look`);
    f.clock.advance(5 * MIN);
    closeSocket(f, one);
    f.clock.advance(10 * MIN);
    expect(inbox(f, two).wake).toEqual([]);
    expect(handedTo(f, one.handle, seq)).toBeNull();
    f.clock.advance(61 * MIN);
    expect(inbox(f, two).wake.map((m) => m.seq)).toEqual([seq]);
    expect(handedTo(f, one.handle, seq)).toBe(two.handle);
  });

  it("does not hand over a mention the sibling has already read", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    const seq = post(f, `@${one.handle} please look`);
    expect(inbox(f, one).wake.map((m) => m.seq)).toEqual([seq]);
    f.clock.advance(2 * HOUR);
    expect(inbox(f, two).wake).toEqual([]);
    expect(handedTo(f, one.handle, seq)).toBeNull();
  });

  it("does not hand over a mention older than strandedMentionMaxAgeMs", () => {
    const f = world({ strandedMentionMaxAgeMs: 3 * HOUR });
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    const old = post(f, `@${one.handle} old`);
    f.clock.advance(2 * HOUR);
    const fresh = post(f, `@${one.handle} fresh`);
    f.clock.advance(2 * HOUR);
    expect(inbox(f, two).wake.map((m) => m.seq)).toEqual([fresh]);
    expect(handedTo(f, one.handle, old)).toBeNull();
  });

  it("hands over at most strandedMentionsPerInbox messages per call, oldest first, and says when more wait", () => {
    expect(DEFAULT_CONFIG.strandedMentionsPerInbox).toBe(5);
    expect(DEFAULT_CONFIG.strandedMentionMaxAgeMs).toBe(7 * 24 * HOUR);
    expect(DEFAULT_CONFIG.strandedMentionQuietMs).toBe(HOUR);
    const f = world({ strandedMentionsPerInbox: 2 });
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    const seqs = [1, 2, 3].map((n) => post(f, `@${one.handle} n${n}`));
    f.clock.advance(2 * HOUR);
    const first = inbox(f, two);
    expect(first.wake.map((m) => m.seq)).toEqual([seqs[0], seqs[1]]);
    expect(first.more_addressed).toBe(true);
    const second = inbox(f, two);
    expect(second.wake.map((m) => m.seq)).toEqual([seqs[2]]);
    expect(second.more_addressed).toBeUndefined();
    expect(inbox(f, two).wake).toEqual([]);
  });

  it("hands a message that mentions two quiet siblings over once, with both handles, as one place under the cap", () => {
    const f = world({ strandedMentionsPerInbox: 1 });
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    const three = join(f, "hs-three");
    const seq = post(f, `@${one.handle} and @${three.handle}`);
    f.clock.advance(2 * HOUR);
    const got = inbox(f, two);
    expect(got.wake.map((m) => m.seq)).toEqual([seq]);
    expect(got.wake[0]?.addressed_to).toEqual([one.handle, three.handle].sort());
    expect(got.more_addressed).toBeUndefined();
    expect(handedTo(f, one.handle, seq)).toBe(two.handle);
    expect(handedTo(f, three.handle, seq)).toBe(two.handle);
    expect(String(f.auditRows().filter((r) => r.action === "inbox").at(-1)?.detail)).toContain('"handed":2');
  });

  it("hands over a mention of a retired sibling at once", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    const seq = post(f, `@${one.handle} please look`);
    f.sql.exec("UPDATE users SET retired_at = ? WHERE handle = ?", f.clock.t, one.handle);
    expect(inbox(f, two).wake.map((m) => m.seq)).toEqual([seq]);
  });

  it("gives nothing to a handle with no parent", () => {
    const f = world();
    const one = join(f, "hs-one");
    post(f, `@${one.handle} please look`);
    f.clock.advance(2 * HOUR);
    expect(ok(f.board.act<Inbox>(as("p"), "inbox", {})).wake).toEqual([]);
    expect(ok(f.board.act<Inbox>(as("solo"), "inbox", {})).wake).toEqual([]);
  });

  it("does not hand over the caller's own post, or a post in an archived topic", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    const own = ok(f.board.act<{ seq: number }>(as("p", two.session), "post", { topic: "t", body: `@${one.handle} mine` })).seq;
    const archived = post(f, `@${one.handle} later archived`);
    f.sql.exec("UPDATE topics SET state = 'archived' WHERE name = 't'");
    f.clock.advance(2 * HOUR);
    expect(inbox(f, two).wake).toEqual([]);
    expect(handedTo(f, one.handle, own)).toBeNull();
    expect(handedTo(f, one.handle, archived)).toBeNull();
  });

  it("leaves the original handle's own mention in place for when its chat returns", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    const seq = post(f, `@${one.handle} please look`);
    f.clock.advance(2 * HOUR);
    expect(inbox(f, two).wake.map((m) => m.seq)).toEqual([seq]);
    const back = join(f, "hs-one");
    expect(back.handle).toBe(one.handle);
    const got = inbox(f, back);
    expect(got.wake.map((m) => m.seq)).toEqual([seq]);
    expect(got.wake[0]?.addressed_to).toBeUndefined();
  });

  it("returns a message in the caller's own wake page once, tagged addressed_to, and marks it handed", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    ok(f.board.act(as("p", two.session), "subscribe", { topic: "t", level: "wake" }));
    const seq = post(f, `@${one.handle} please look`);
    f.clock.advance(2 * HOUR);
    const got = inbox(f, two);
    expect(got.wake.map((m) => m.seq)).toEqual([seq]);
    expect(got.wake[0]?.addressed_to).toEqual([one.handle]);
    expect(handedTo(f, one.handle, seq)).toBe(two.handle);
  });

  it("returns a message that is in the caller's digest page once, in digest, tagged addressed_to", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    ok(f.board.act(as("p", two.session), "subscribe", { topic: "t", level: "digest" }));
    const seq = post(f, `@${one.handle} please look`);
    f.clock.advance(2 * HOUR);
    const got = inbox(f, two);
    expect(got.wake).toEqual([]);
    expect(got.digest.map((m) => m.seq)).toEqual([seq]);
    expect(got.digest[0]?.addressed_to).toEqual([one.handle]);
    expect(handedTo(f, one.handle, seq)).toBe(two.handle);
  });

  it("does not move read marks or cursors, and merges in seq order", () => {
    const f = world();
    const one = join(f, "hs-one");
    const two = join(f, "hs-two");
    ok(f.board.act(as("p", two.session), "subscribe", { topic: "t", level: "wake" }));
    const m1 = post(f, "first");
    const m2 = post(f, "second");
    const stranded = post(f, `@${one.handle} third`);
    f.clock.advance(2 * HOUR);
    const got = inbox(f, two, { limit: 1 });
    expect(got.wake.map((m) => m.seq)).toEqual([m1, stranded]);
    expect(got.wake[1]?.addressed_to).toEqual([one.handle]);
    expect(got.truncated).toBe(true);
    expect(got.wake_through_seq).toBe(m2 - 1);
    expect(f.sql.one("SELECT last_read_seq FROM subscriptions WHERE handle = ? AND topic = 't'", two.handle)).toEqual({ last_read_seq: m2 - 1 });
    expect(f.sql.one("SELECT 1 AS x FROM mention_cursors WHERE handle = ?", one.handle)).toBeUndefined();
  });
});

describe("a connector chat's stranded mention", () => {
  const GRANT: CallContext = { handle: "claude-ai", via: "mcp", oauthGrant: "og_test" };
  const arg = (session: string): CallContext => ({ ...GRANT, sessionArg: session });

  it("is handed to another chat of the connector once the chat has made no call for over an hour", () => {
    const f = makeBoard();
    f.addUser("claude-ai");
    f.addUser("coder");
    ok(f.board.act(f.ctx("coder"), "topic_create", { name: "t" }));
    const a = ok(f.board.act<Joined>(GRANT, "join", { harness_session: "chat-a" }));
    const b = ok(f.board.act<Joined>(GRANT, "join", { harness_session: "chat-b" }));
    expect(a.handle).not.toBe(b.handle);
    const seq = ok(f.board.act<{ seq: number }>(f.ctx("coder"), "post", { topic: "t", body: `@${a.handle} question` })).seq;
    f.clock.advance(30 * MIN);
    expect(ok(f.board.act<Inbox>(arg(b.session), "inbox", {})).wake).toEqual([]);
    f.clock.advance(31 * MIN);
    const got = ok(f.board.act<Inbox>(arg(b.session), "inbox", {}));
    expect(got.wake.map((m) => m.seq)).toEqual([seq]);
    expect(got.wake[0]?.addressed_to).toEqual([a.handle]);
  });
});
