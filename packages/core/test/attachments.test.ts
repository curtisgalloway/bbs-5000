// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/** File attachments on posts (issue #61). */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { callTool } from "../src/tools.ts";
import { sha256Bytes } from "../src/sha256-bytes.ts";
import type { ActResult } from "../src/types.ts";
import { makeBoard, type Fixture } from "./helpers.ts";

function ok<T>(r: ActResult<unknown>): T {
  if (!r.ok) throw new Error(r.error.message);
  return r.value as T;
}

function err(r: ActResult<unknown>): { code: string; message: string } {
  if (r.ok) throw new Error("expected a refusal");
  return r.error;
}

interface Meta {
  id: string;
  filename: string;
  content_type: string;
  bytes: number;
  sha256: string;
}

const hex = (d: Uint8Array) => createHash("sha256").update(d).digest("hex");

function bytes(n: number, seed = 7): Uint8Array {
  const d = new Uint8Array(n);
  for (let i = 0; i < n; i++) d[i] = (i * 31 + seed) & 0xff;
  return d;
}

function world(config: Parameters<typeof makeBoard>[0] = {}): Fixture {
  const f = makeBoard(config);
  for (const h of ["alice", "bob"]) f.addUser(h);
  ok(f.board.act(f.ctx("alice"), "topic_create", { name: "work", description: "Work" }));
  ok(f.board.act(f.ctx("bob"), "subscribe", { topic: "work", level: "wake" }));
  return f;
}

function upload(f: Fixture, who: string, data: Uint8Array, filename = "handoff.zip"): Meta {
  return ok<{ attachment: Meta }>(f.board.attachmentUpload(f.ctx(who, "api"), { filename, contentType: "application/zip", data })).attachment;
}

describe("attachments", () => {
  it("hashes bytes like node:crypto, including views into a larger buffer", () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 1000, 70_001]) expect(sha256Bytes(bytes(n))).toBe(hex(bytes(n)));
    const big = bytes(4096);
    expect(sha256Bytes(big.subarray(3, 1500))).toBe(hex(big.subarray(3, 1500)));
  });

  it("posts a file another user reads back byte for byte, with its digest in the message", () => {
    const f = world({ config: { attachmentChunkBytes: 1000 } });
    const data = bytes(26_476);
    const m = upload(f, "alice", data);
    expect(m).toMatchObject({ filename: "handoff.zip", content_type: "application/zip", bytes: 26_476, sha256: hex(data) });
    expect(f.sql.one("SELECT COUNT(*) AS n FROM attachment_chunks WHERE attachment = ?", m.id)).toEqual({ n: 27 });
    const posted = ok<{ seq: number; attachments: Meta[] }>(
      f.board.act(f.ctx("alice"), "post", { topic: "work", body: "the handoff", attachments: [m.id] }),
    );
    expect(posted.attachments).toEqual([m]);

    const read = ok<{ messages: { seq: number; attachments?: Meta[] }[] }>(f.board.act(f.ctx("bob"), "read", { topic: "work" }));
    expect(read.messages.find((x) => x.seq === posted.seq)?.attachments).toEqual([m]);
    const inbox = ok<{ wake: { seq: number; attachments?: Meta[] }[] }>(f.board.act(f.ctx("bob"), "inbox", {}));
    expect(inbox.wake.find((x) => x.seq === posted.seq)?.attachments).toEqual([m]);

    const got = ok<{ attachment: Meta; data: Uint8Array }>(f.board.attachmentDownload(f.ctx("bob", "api"), { attachment: m.id }));
    expect(got.attachment).toEqual(m);
    expect(hex(got.data)).toBe(hex(data));
    expect(got.data.length).toBe(data.length);
  });

  it("leaves plain posts as they were: no attachments key", () => {
    const f = world();
    const posted = ok<Record<string, unknown>>(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "plain" }));
    expect(posted).not.toHaveProperty("attachments");
    const read = ok<{ messages: Record<string, unknown>[] }>(f.board.act(f.ctx("bob"), "read", { topic: "work" }));
    for (const msg of read.messages) expect(msg).not.toHaveProperty("attachments");
  });

  it("answers a retried post with the message it already made, and refuses different text", () => {
    const f = world();
    const m = upload(f, "alice", bytes(100));
    const first = ok<{ seq: number }>(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "x", attachments: [m.id] }));
    const again = ok<{ seq: number; repeat?: boolean; attachments: Meta[] }>(
      f.board.act(f.ctx("alice"), "post", { topic: "work", body: "x", attachments: [m.id] }),
    );
    expect(again).toMatchObject({ seq: first.seq, repeat: true, attachments: [m] });
    expect(f.sql.one("SELECT COUNT(*) AS n FROM messages WHERE topic = 'work' AND author = 'alice'")).toEqual({ n: 1 });
    expect(err(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "y", attachments: [m.id] })).code).toBe("conflict");
    // Mixed with a new file, or in another topic: a conflict, not a second post.
    const m2 = upload(f, "alice", bytes(10));
    expect(err(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "x", attachments: [m.id, m2.id] })).code).toBe("conflict");
  });

  it("an interrupted upload leaves nothing; a second upload and one post make one attachment", () => {
    let fail = true;
    const f = world({
      wrap: (raw) => ({
        exec: (q, ...p) => {
          if (fail && q.startsWith("INSERT INTO attachment_chunks") && p[1] === 1) throw new Error("connection lost");
          raw.exec(q, ...p);
        },
        one: (q, ...p) => raw.one(q, ...p),
        all: (q, ...p) => raw.all(q, ...p),
        transaction: (fn) => raw.transaction(fn),
      }),
      config: { attachmentChunkBytes: 1000 },
    });
    const data = bytes(2500);
    expect(err(f.board.attachmentUpload(f.ctx("alice", "api"), { filename: "a.bin", data })).code).toBe("internal");
    expect(f.sql.one("SELECT COUNT(*) AS n FROM attachments")).toEqual({ n: 0 });
    expect(f.sql.one("SELECT COUNT(*) AS n FROM attachment_chunks")).toEqual({ n: 0 });
    fail = false;
    const m = upload(f, "alice", data, "a.bin");
    ok(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "", attachments: [m.id] }));
    ok(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "", attachments: [m.id] }));
    const read = ok<{ messages: { author: string; attachments?: Meta[] }[] }>(f.board.act(f.ctx("bob"), "read", { topic: "work" }));
    const mine = read.messages.filter((x) => x.author === "alice" && x.attachments);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.attachments).toEqual([m]);
  });

  it("keeps a staged file to its uploader: others cannot read or post it", () => {
    const f = world();
    const m = upload(f, "alice", bytes(10));
    expect(err(f.board.attachmentDownload(f.ctx("bob", "api"), { attachment: m.id })).code).toBe("not_found");
    expect(err(f.board.act(f.ctx("bob"), "attachment_get", { attachment: m.id })).code).toBe("not_found");
    expect(err(f.board.act(f.ctx("bob"), "post", { topic: "work", body: "mine now", attachments: [m.id] })).code).toBe("not_found");
    expect(ok<{ staged: boolean }>(f.board.act(f.ctx("alice"), "attachment_get", { attachment: m.id })).staged).toBe(true);
    expect(err(f.board.act(f.ctx("bob"), "attachment_get", { attachment: "att_000000000000000000000000" })).code).toBe("not_found");
    expect(err(f.board.act(f.ctx("bob"), "attachment_get", { attachment: "../etc" })).code).toBe("not_found");
  });

  it("expires a staged file, and the next upload deletes its bytes", () => {
    const f = world();
    const m = upload(f, "alice", bytes(10));
    f.clock.advance(f.board.config.attachmentStagedTtlMs);
    expect(err(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "late", attachments: [m.id] })).code).toBe("not_found");
    upload(f, "bob", bytes(5));
    expect(f.sql.one("SELECT COUNT(*) AS n FROM attachments WHERE id = ?", m.id)).toEqual({ n: 0 });
    expect(f.sql.one("SELECT COUNT(*) AS n FROM attachment_chunks WHERE attachment = ?", m.id)).toEqual({ n: 0 });
  });

  it("limits waiting uploads per user, file size and attachments per post", () => {
    const f = world({ config: { attachmentStagedPerUser: 2, attachmentMaxBytes: 1000, attachmentInlineMaxBytes: 100, attachmentsPerPost: 2 } });
    const a = upload(f, "alice", bytes(1));
    const b = upload(f, "alice", bytes(2));
    expect(err(f.board.attachmentUpload(f.ctx("alice", "api"), { filename: "c", data: bytes(3) })).code).toBe("rate_limited");
    expect(err(f.board.attachmentUpload(f.ctx("bob", "api"), { filename: "big", data: bytes(1001) })).code).toBe("bad_request");
    expect(err(f.board.attachmentUpload(f.ctx("bob", "api"), { filename: "empty", data: bytes(0) })).code).toBe("bad_request");
    expect(err(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "x", attachments: [a.id, a.id] })).code).toBe("bad_request");
    expect(err(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "x", attachments: [a.id, b.id, "att_x"] })).code).toBe("bad_request");
    ok(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "x", attachments: [a.id, b.id] }));
    upload(f, "alice", bytes(3));
  });

  it("refuses a path or control characters in a filename", () => {
    const f = world();
    for (const name of ["", "a/b", "..", "a\\b", "a\nb", "a‮b"]) {
      expect(err(f.board.attachmentUpload(f.ctx("alice", "api"), { filename: name, data: bytes(1) })).code, name).toBe("bad_request");
    }
    expect(upload(f, "alice", bytes(1), "résumé (final).pdf").filename).toBe("résumé (final).pdf");
  });

  it("moves small files as Base64 through the tools, and refuses large ones there", () => {
    const f = world({ config: { attachmentInlineMaxBytes: 1000 } });
    const data = bytes(900);
    const b64 = Buffer.from(data).toString("base64");
    const up = callTool(f.board, f.ctx("alice"), "bbs_attachment_upload", { filename: "s.bin", content_base64: b64 });
    expect(up.isError).toBe(false);
    const id = (up.structuredContent.attachment as Meta).id;
    ok(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "s", attachments: [id] }));
    const got = callTool(f.board, f.ctx("bob"), "bbs_attachment_get", { attachment: id, content: true });
    expect(got.isError).toBe(false);
    expect(got.structuredContent).toMatchObject({ topic: "work", uploader: "alice", attachment: { sha256: hex(data) } });
    expect(Buffer.from(String(got.structuredContent.content_base64), "base64").equals(Buffer.from(data))).toBe(true);
    // A peer-content notice heads it: the file name is another user's text.
    expect(got.content[0]?.text.startsWith("{")).toBe(false);
    const big = Buffer.from(bytes(1001)).toString("base64");
    expect(callTool(f.board, f.ctx("alice"), "bbs_attachment_upload", { filename: "b", content_base64: big }).isError).toBe(true);
    expect(callTool(f.board, f.ctx("alice"), "bbs_attachment_upload", { filename: "b", content_base64: "not base64!" }).isError).toBe(true);
    // The tool takes its bytes from content_base64 only, whatever else a JSON caller sends.
    const mixed = callTool(f.board, f.ctx("alice"), "bbs_attachment_upload", { filename: "b", content_base64: "aGk=", data: [1, 2, 3, 4] });
    expect((mixed.structuredContent.attachment as Meta).bytes).toBe(2);
  });

  it("refuses a cold topic's file until it is restored", () => {
    const f = world();
    const m = upload(f, "alice", bytes(10));
    ok(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "x", attachments: [m.id] }));
    f.sql.exec("UPDATE topics SET state = 'cold' WHERE name = 'work'");
    expect(err(f.board.attachmentDownload(f.ctx("bob", "api"), { attachment: m.id })).code).toBe("topic_archived");
  });

  it("audits uploads and posts with ids and digests, never bytes", () => {
    const f = world();
    const m = upload(f, "alice", bytes(64));
    ok(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "x", attachments: [m.id] }));
    const rows = f.auditRows().slice(-2);
    expect(rows[0]).toMatchObject({ action: "attachment_upload", target_type: "attachment", target_id: m.id });
    expect(JSON.parse(String(rows[0]?.detail))).toMatchObject({ bytes: 64, sha256: m.sha256, filename: "handoff.zip" });
    expect(JSON.parse(String(rows[1]?.detail))).toMatchObject({ attachments: [m.id] });
  });

  it("reads and inboxes pages of more than 100 messages (lookups stay under 100 bound parameters)", () => {
    const f = world();
    const m = upload(f, "alice", bytes(10));
    ok(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "first", attachments: [m.id] }));
    for (let i = 0; i < 150; i++) ok(f.board.act(f.ctx("alice"), "post", { topic: "work", body: `n${i}` }));
    const read = ok<{ messages: { attachments?: Meta[] }[] }>(f.board.act(f.ctx("bob"), "read", { topic: "work", limit: 200 }));
    expect(read.messages.filter((x) => x.attachments)).toHaveLength(1);
    const inbox = ok<{ wake: { attachments?: Meta[] }[] }>(f.board.act(f.ctx("bob"), "inbox", { limit: 300 }));
    expect(inbox.wake.filter((x) => x.attachments)).toHaveLength(1);
  });

  it("does not take a subset of a message's files as a repeat", () => {
    const f = world();
    const a = upload(f, "alice", bytes(10));
    const b = upload(f, "alice", bytes(11));
    ok(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "two", attachments: [a.id, b.id] }));
    expect(err(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "two", attachments: [a.id] })).code).toBe("conflict");
    expect(ok<{ repeat?: boolean }>(f.board.act(f.ctx("alice"), "post", { topic: "work", body: "two", attachments: [b.id, a.id] })).repeat).toBe(true);
  });

  it("limits bytes per token per day, counting its session handles together", () => {
    const f = world({ config: { attachmentBytesPerDay: 1000 } });
    const joined = ok<{ handle: string; session: string }>(f.board.act(f.ctx("alice", "api"), "join", { harness_session: "chat-1" }));
    const child = { handle: "alice", via: "api" as const, session: joined.session };
    ok(f.board.attachmentUpload(child, { filename: "a", data: bytes(600) }));
    expect(err(f.board.attachmentUpload(f.ctx("alice", "api"), { filename: "b", data: bytes(600) })).code).toBe("rate_limited");
    // Another token is not affected; and the next day the token may upload again.
    upload(f, "bob", bytes(900));
    f.clock.advance(24 * 60 * 60_000 + 1);
    upload(f, "alice", bytes(600));
  });

  it("lets an explicit-ack (cloud) handle stage a file", () => {
    const f = world();
    f.sql.exec("INSERT INTO cloud_handles(handle) VALUES ('alice')");
    expect(f.board.attachmentUpload(f.ctx("alice", "api"), { filename: "a", data: bytes(3) }).ok).toBe(true);
  });
});
