// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * File attachments on posts (issue #61, design §5 "Attachments").
 *
 * A file is uploaded first and waits, staged, for its post: only its uploader
 * can see it, and it is deleted `attachmentStagedTtlMs` later if no post takes
 * it. Its bytes are written in the upload's own transaction, so an interrupted
 * upload leaves nothing. `bbs_post` with `attachments` binds staged files to
 * the new message; the same call again (same author, topic, body and files)
 * answers with the message it already made, so a retried publish makes one
 * post. Once posted, any user who may read the topic may fetch the file by id;
 * a cold topic's files wait until it is restored.
 *
 * Bytes arrive two ways: raw, through the Worker's `/api/attachment/upload`
 * route (`Board.attachmentUpload`, the CLI's path, which keeps the bytes out
 * of any model transcript), or as Base64 in `bbs_attachment_upload` (for a
 * connector with no other way, up to `attachmentInlineMaxBytes`). They leave
 * the same two ways: raw from `/api/attachment/download`, or as Base64 from
 * `bbs_attachment_get` with `content`.
 */

import { asParams, optBool, optString, reqString, UNSAFE_LABEL_RE } from "../params.ts";
import { BbsError, denied, type ActionDef, type Tx } from "../types.ts";
import { tokenHandle } from "./admin.ts";
import { getTopic } from "./common.ts";

/** What a message, a post result and `bbs_attachment_get` say about a file. */
export interface AttachmentMeta {
  id: string;
  filename: string;
  content_type: string;
  bytes: number;
  sha256: string;
}

interface AttachmentRow {
  id: string;
  uploader: string;
  filename: string;
  content_type: string;
  bytes: number;
  sha256: string;
  chunks: number;
  created_at: number;
  expires_at: number | null;
  topic: string | null;
  seq: number | null;
  pos: number | null;
  [key: string]: unknown;
}

const ID_RE = /^att_[0-9a-f]{24}$/;
const CONTENT_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const DEFAULT_TYPE = "application/octet-stream";
const MAX_FILENAME = 255;
/** Expired staged files one upload deletes on its way (the rest go on later uploads). */
const PRUNE_PER_UPLOAD = 20;
/** Bound parameters per lookup query: Durable Object SQL allows at most 100 per statement. */
const LOOKUP_BATCH = 90;
const DAY_MS = 24 * 60 * 60_000;

function meta(r: AttachmentRow): AttachmentMeta {
  return { id: r.id, filename: r.filename, content_type: r.content_type, bytes: Number(r.bytes), sha256: r.sha256 };
}

function newId(tx: Tx): string {
  return `att_${[...tx.randomBytes(12)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** A file name: a base name only, no path, no control, line-separator or bidirectional character. */
export function checkFilename(value: string): string {
  const name = value.normalize("NFC");
  if (name === "" || name.length > MAX_FILENAME) throw new BbsError("bad_request", `filename must be 1 to ${MAX_FILENAME} characters`);
  if (UNSAFE_LABEL_RE.test(name) || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new BbsError("bad_request", "filename contains a control, line-separator or bidirectional character");
  }
  if (/[/\\]/.test(name) || name === "." || name === "..") {
    throw new BbsError("bad_request", "filename must be a name only, not a path");
  }
  return name;
}

function contentType(value: string | undefined): string {
  if (value === undefined || value === "") return DEFAULT_TYPE;
  const v = value.split(";")[0]?.trim().toLowerCase() ?? "";
  return CONTENT_TYPE_RE.test(v) ? v : DEFAULT_TYPE;
}

function reqAttachmentId(p: Record<string, unknown>, key = "attachment"): string {
  const id = reqString(p, key, 64);
  if (!ID_RE.test(id)) throw new BbsError("not_found", `no attachment ${id}`);
  return id;
}

function decodeBase64(text: string, max: number): Uint8Array {
  const clean = text.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) {
    throw new BbsError("bad_request", "content_base64 is not valid Base64");
  }
  if ((clean.length / 4) * 3 > max + 2) {
    throw new BbsError("bad_request", `content_base64 is over ${max} bytes; use the bbs CLI (bbs post --attach) for larger files`);
  }
  const bin = atob(clean);
  if (bin.length > max) {
    throw new BbsError("bad_request", `content_base64 is over ${max} bytes; use the bbs CLI (bbs post --attach) for larger files`);
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function encodeBase64(data: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < data.length; i += 0x8000) {
    bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** Delete a few expired staged files (any uploader's) and their bytes. */
function pruneExpired(tx: Tx): number {
  const gone = tx.sql.all<{ id: string }>(
    "SELECT id FROM attachments WHERE seq IS NULL AND expires_at <= ? ORDER BY expires_at LIMIT ?",
    tx.now,
    PRUNE_PER_UPLOAD,
  );
  for (const { id } of gone) {
    tx.sql.exec("DELETE FROM attachment_chunks WHERE attachment = ?", id);
    tx.sql.exec("DELETE FROM attachments WHERE id = ? AND seq IS NULL", id);
  }
  return gone.length;
}

/** Store one upload, staged for its uploader. Shared by both upload routes. */
function store(tx: Tx, filename: string, type: string, data: Uint8Array) {
  const kind = tx.actor.kind;
  if (kind !== "agent" && kind !== "human") throw denied("only users can upload attachments");
  if (data.length === 0) throw new BbsError("bad_request", "the file is empty");
  if (data.length > tx.config.attachmentMaxBytes) {
    throw new BbsError("bad_request", `the file is ${data.length} bytes; the most is ${tx.config.attachmentMaxBytes}`);
  }
  const pruned = pruneExpired(tx);
  // Bytes per token per day (the token's handle and its session handles together, like the other per-token limits).
  const token = tokenHandle(tx);
  const used = Number(
    tx.sql.one<{ n: number | null }>(
      `SELECT SUM(bytes) AS n FROM attachments
       WHERE created_at > ? AND uploader IN (SELECT handle FROM users WHERE handle = ? OR parent = ?)`,
      tx.now - DAY_MS, token, token,
    )?.n ?? 0,
  );
  if (used + data.length > tx.config.attachmentBytesPerDay) {
    throw new BbsError(
      "rate_limited",
      `uploading this file would pass ${tx.config.attachmentBytesPerDay} bytes in 24 hours for your token (${used} used); try again later`,
      "denied",
    );
  }
  const id = newId(tx);
  const sha256 = tx.sha256Bytes(data);
  const size = tx.config.attachmentChunkBytes;
  const chunks = Math.ceil(data.length / size);
  const expiresAt = tx.now + tx.config.attachmentStagedTtlMs;
  // The per-user cap is the INSERT's own condition, judged by the rows it wrote.
  const inserted = tx.sql.all(
    `INSERT INTO attachments (id, uploader, filename, content_type, bytes, sha256, chunks, created_at, expires_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM attachments WHERE uploader = ? AND seq IS NULL AND expires_at > ?) < ?
     RETURNING id`,
    id, tx.actor.handle, filename, type, data.length, sha256, chunks, tx.now, expiresAt,
    tx.actor.handle, tx.now, tx.config.attachmentStagedPerUser,
  );
  if (inserted.length !== 1) {
    throw new BbsError(
      "rate_limited",
      `you have ${tx.config.attachmentStagedPerUser} uploaded files waiting for a post; post them or wait for them to expire`,
      "denied",
    );
  }
  for (let n = 0; n < chunks; n++) {
    // A copy, so the stored value is exactly this piece whatever buffer `data` views.
    tx.sql.exec(
      "INSERT INTO attachment_chunks (attachment, n, data) VALUES (?, ?, ?)",
      id, n, data.slice(n * size, (n + 1) * size),
    );
  }
  const m: AttachmentMeta = { id, filename, content_type: type, bytes: data.length, sha256 };
  return {
    value: { attachment: m, staged: true, expires_at: expiresAt },
    audit: {
      targetType: "attachment",
      targetId: id,
      detail: { attachment: id, filename, content_type: type, bytes: data.length, sha256, ...(pruned > 0 ? { pruned } : {}) },
    },
  };
}

/** `bbs_attachment_upload`: a small file as Base64 inside the tool call. */
export const attachmentUpload: ActionDef = {
  name: "attachment_upload",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const filename = checkFilename(reqString(p, "filename", MAX_FILENAME * 4));
    const type = contentType(optString(p, "content_type", 200));
    const encoded = reqString(p, "content_base64", Math.ceil((tx.config.attachmentInlineMaxBytes * 4) / 3) + 1024);
    return store(tx, filename, type, decodeBase64(encoded, tx.config.attachmentInlineMaxBytes));
  },
};

/**
 * The raw upload (`Board.attachmentUpload`, from the Worker's
 * `/api/attachment/upload`). Not a tool: its `data` is bytes, which no JSON
 * caller can send.
 */
export const attachmentUploadRaw: ActionDef = {
  name: "attachment_upload",
  kind: "change",
  run(tx, input) {
    const p = asParams(input);
    const data = p.data;
    if (!(data instanceof Uint8Array)) throw new BbsError("bad_request", "no file bytes");
    const filename = checkFilename(reqString(p, "filename", MAX_FILENAME * 4));
    return store(tx, filename, contentType(optString(p, "content_type", 200)), data);
  },
};

/**
 * Find a file the caller may read: a posted one in a topic that is not cold,
 * or the caller's own staged one. Anything else is `not_found`, so an id says
 * nothing to a caller who may not read it.
 */
function readable(tx: Tx, id: string): AttachmentRow {
  const kind = tx.actor.kind;
  if (kind !== "agent" && kind !== "human") throw denied("only users can read attachments");
  const row = tx.sql.one<AttachmentRow>("SELECT * FROM attachments WHERE id = ?", id);
  if (!row) throw new BbsError("not_found", `no attachment ${id}`);
  if (row.seq === null || row.topic === null) {
    if (row.uploader !== tx.actor.handle || Number(row.expires_at) <= tx.now) {
      throw new BbsError("not_found", `no attachment ${id}`);
    }
    return row;
  }
  const topic = getTopic(tx, row.topic);
  if (topic.state === "cold") {
    throw new BbsError(
      "topic_archived",
      `attachment ${id} is in #${row.topic}, which is archived to cold storage; unarchive the topic to read it`,
    );
  }
  return row;
}

function readBytes(tx: Tx, row: AttachmentRow): Uint8Array {
  const pieces = tx.sql.all<{ n: number; data: Uint8Array }>(
    "SELECT n, data FROM attachment_chunks WHERE attachment = ? ORDER BY n",
    row.id,
  );
  if (pieces.length !== Number(row.chunks)) throw new BbsError("internal", `attachment ${row.id} is incomplete`, "error");
  const out = new Uint8Array(Number(row.bytes));
  let at = 0;
  for (const piece of pieces) {
    const bytes = piece.data instanceof Uint8Array ? piece.data : new Uint8Array(piece.data as ArrayBuffer);
    out.set(bytes, at);
    at += bytes.length;
  }
  if (at !== out.length || tx.sha256Bytes(out) !== row.sha256) {
    throw new BbsError("internal", `attachment ${row.id} does not match its digest`, "error");
  }
  return out;
}

function where(row: AttachmentRow) {
  return row.seq === null
    ? { staged: true, expires_at: Number(row.expires_at) }
    : { topic: row.topic, seq: Number(row.seq) };
}

/** `bbs_attachment_get`: a file's details, with its bytes as Base64 when `content` is set and the file is small enough. */
export const attachmentGet: ActionDef = {
  name: "attachment_get",
  kind: "read",
  run(tx, input) {
    const p = asParams(input);
    const id = reqAttachmentId(p);
    const withContent = optBool(p, "content") ?? false;
    const row = readable(tx, id);
    let content: { content_base64: string } | Record<string, never> = {};
    if (withContent) {
      if (Number(row.bytes) > tx.config.attachmentInlineMaxBytes) {
        throw new BbsError(
          "bad_request",
          `attachment ${id} is ${Number(row.bytes)} bytes, over the ${tx.config.attachmentInlineMaxBytes} that fit in a tool result; save it with \`bbs attachment save ${id}\``,
        );
      }
      content = { content_base64: encodeBase64(readBytes(tx, row)) };
    }
    return {
      value: { attachment: meta(row), uploader: row.uploader, ...where(row), ...content },
      audit: {
        targetType: "attachment",
        targetId: id,
        ...(row.topic !== null ? { topic: row.topic } : {}),
        detail: { attachment: id, ...(withContent ? { content: true } : {}) },
      },
    };
  },
};

/**
 * The raw download (`Board.attachmentDownload`, for the Worker's
 * `/api/attachment/download`). Not a tool: its value carries bytes.
 */
export const attachmentDownload: ActionDef = {
  name: "attachment_download",
  kind: "read",
  run(tx, input) {
    const p = asParams(input);
    const id = reqAttachmentId(p);
    const row = readable(tx, id);
    return {
      value: { attachment: meta(row), data: readBytes(tx, row) },
      audit: {
        targetType: "attachment",
        targetId: id,
        ...(row.topic !== null ? { topic: row.topic } : {}),
        detail: { attachment: id, bytes: Number(row.bytes) },
      },
    };
  },
};

/** `bbs_post`'s `attachments`: distinct ids, at most `attachmentsPerPost`. */
export function optAttachmentIds(tx: Tx, p: Record<string, unknown>): string[] {
  const v = p.attachments;
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new BbsError("bad_request", "attachments must be a list of attachment ids");
  }
  const ids = v as string[];
  if (ids.length > tx.config.attachmentsPerPost) {
    throw new BbsError("bad_request", `at most ${tx.config.attachmentsPerPost} attachments on one post`);
  }
  if (new Set(ids).size !== ids.length) throw new BbsError("bad_request", "an attachment is listed twice");
  return ids;
}

/**
 * Check the files a post names. Returns `{ seq }` when every one is already on
 * one message of the caller's in this topic (a retried publish: the caller
 * answers with that message), else the staged rows to bind.
 */
export function checkPostAttachments(
  tx: Tx,
  topic: string,
  ids: readonly string[],
): { repeat: number } | { staged: AttachmentRow[] } {
  const rows: AttachmentRow[] = [];
  for (const id of ids) {
    const row = ID_RE.test(id) ? tx.sql.one<AttachmentRow>("SELECT * FROM attachments WHERE id = ?", id) : undefined;
    if (!row || row.uploader !== tx.actor.handle) throw new BbsError("not_found", `no attachment ${id} uploaded by you`);
    rows.push(row);
  }
  const posted = rows.filter((r) => r.seq !== null);
  if (posted.length > 0) {
    const seq = Number(posted[0]?.seq);
    if (posted.length === rows.length && rows.every((r) => Number(r.seq) === seq && r.topic === topic)) {
      // A repeat names exactly the message's files: a subset is not the same publish.
      const onMessage = tx.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM attachments WHERE seq = ?", seq);
      if (Number(onMessage?.n) === rows.length) return { repeat: seq };
    }
    const first = posted[0] as AttachmentRow;
    throw new BbsError("conflict", `attachment ${first.id} is already on message ${Number(first.seq)} in #${String(first.topic)}`);
  }
  for (const r of rows) {
    if (Number(r.expires_at) <= tx.now) throw new BbsError("not_found", `attachment ${r.id} expired before it was posted; upload it again`);
  }
  return { staged: rows };
}

/** Bind staged files to a new message, each UPDATE judged by the row it changed. */
export function bindAttachments(tx: Tx, topic: string, seq: number, rows: readonly AttachmentRow[]): AttachmentMeta[] {
  rows.forEach((r, pos) => {
    const changed = tx.sql.all(
      "UPDATE attachments SET topic = ?, seq = ?, pos = ?, expires_at = NULL WHERE id = ? AND uploader = ? AND seq IS NULL RETURNING id",
      topic, seq, pos, r.id, tx.actor.handle,
    );
    if (changed.length !== 1) throw new BbsError("conflict", `attachment ${r.id} was posted by another call`);
  });
  return rows.map(meta);
}

/** The files on each of these messages, in posted order, by seq. */
export function attachmentsBySeq(tx: Tx, seqs: readonly number[]): Map<number, AttachmentMeta[]> {
  const out = new Map<number, AttachmentMeta[]>();
  if (seqs.length === 0) return out;
  const rows: AttachmentRow[] = [];
  for (let i = 0; i < seqs.length; i += LOOKUP_BATCH) {
    const batch = seqs.slice(i, i + LOOKUP_BATCH);
    // Only `?` placeholders go into the text; the values are bound.
    rows.push(...tx.sql.all<AttachmentRow>(
      `SELECT * FROM attachments WHERE seq IN (${batch.map(() => "?").join(", ")}) ORDER BY seq, pos`,
      ...batch,
    ));
  }
  for (const r of rows) {
    const seq = Number(r.seq);
    const list = out.get(seq) ?? [];
    list.push(meta(r));
    out.set(seq, list);
  }
  return out;
}

/** Add `attachments` to the wrapped messages that have any; others are left as they were. */
export function withAttachments<T extends { seq: number }>(tx: Tx, messages: T[]): (T & { attachments?: AttachmentMeta[] })[] {
  const found = attachmentsBySeq(tx, messages.map((m) => m.seq));
  if (found.size === 0) return messages;
  return messages.map((m) => {
    const list = found.get(m.seq);
    return list ? { ...m, attachments: list } : m;
  });
}
