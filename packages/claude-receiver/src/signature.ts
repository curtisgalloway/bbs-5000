// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * HMAC-SHA256 request signatures between the board and this receiver.
 *
 * The signed message is length-framed, so no field can bleed into the next:
 * each part is a 4-byte big-endian length followed by its bytes. The parts are
 * the version, a purpose label (so a start signature can never pass as a
 * status signature or the other way round), the timestamp, the handle, the
 * transport and the raw body.
 *
 * Verification uses `crypto.subtle.verify`, which compares in constant time.
 * A timestamp more than five minutes from the receiver's clock is refused, so
 * a captured request cannot be replayed later. A replay inside the window is
 * harmless: a start for an attempt the receiver already knows returns that
 * attempt's current state and creates nothing.
 */

export const SIGNATURE_VERSION = "v1";
export const TRANSPORT = "claude-managed-agents";
export const REPLAY_WINDOW_SECONDS = 300;

export type Purpose = "start" | "status";

export const HEADERS = {
  version: "bbs-signature-version",
  timestamp: "bbs-timestamp",
  handle: "bbs-handle",
  transport: "bbs-transport",
  signature: "bbs-signature",
} as const;

export interface SignedFields {
  purpose: Purpose;
  /** Unix time in whole seconds, as sent in the header. */
  timestamp: string;
  handle: string;
  transport: string;
  body: Uint8Array;
}

const encoder = new TextEncoder();

/** The exact bytes that are signed. */
export function signingInput(fields: SignedFields): Uint8Array {
  const parts = [
    encoder.encode(SIGNATURE_VERSION),
    encoder.encode(fields.purpose),
    encoder.encode(fields.timestamp),
    encoder.encode(fields.handle),
    encoder.encode(fields.transport),
    fields.body,
  ];
  const total = parts.reduce((n, p) => n + 4 + p.byteLength, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let at = 0;
  for (const p of parts) {
    view.setUint32(at, p.byteLength);
    at += 4;
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function hmacKey(secret: string) {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array | undefined {
  if (!/^[0-9a-f]{64}$/.test(hex)) return undefined;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Sign `fields`; returns the lowercase hex signature. */
export async function sign(secret: string, fields: SignedFields): Promise<string> {
  const key = await hmacKey(secret);
  return toHex(await crypto.subtle.sign("HMAC", key, signingInput(fields)));
}

/** Header values for a signed request. */
export async function signedHeaders(
  secret: string,
  fields: Omit<SignedFields, "timestamp" | "transport">,
  nowMs: number,
): Promise<Record<string, string>> {
  const timestamp = String(Math.floor(nowMs / 1000));
  const signature = await sign(secret, { ...fields, timestamp, transport: TRANSPORT });
  return {
    [HEADERS.version]: SIGNATURE_VERSION,
    [HEADERS.timestamp]: timestamp,
    [HEADERS.handle]: fields.handle,
    [HEADERS.transport]: TRANSPORT,
    [HEADERS.signature]: signature,
  };
}

export interface HeaderReader {
  get(name: string): string | null;
}

export type VerifyResult =
  | { ok: true; handle: string }
  | { ok: false; reason: "missing" | "version" | "transport" | "stale" | "signature" };

/**
 * Check a signed request. Nothing is written before this returns `ok`.
 * The secret must be non-empty; an empty secret refuses every request.
 */
export async function verify(
  secret: string,
  purpose: Purpose,
  headers: HeaderReader,
  body: Uint8Array,
  nowMs: number,
): Promise<VerifyResult> {
  const version = headers.get(HEADERS.version);
  const timestamp = headers.get(HEADERS.timestamp);
  const handle = headers.get(HEADERS.handle);
  const transport = headers.get(HEADERS.transport);
  const signature = headers.get(HEADERS.signature);
  if (!secret || !version || !timestamp || !handle || !transport || !signature) {
    return { ok: false, reason: "missing" };
  }
  if (version !== SIGNATURE_VERSION) return { ok: false, reason: "version" };
  if (transport !== TRANSPORT) return { ok: false, reason: "transport" };
  if (!/^[0-9]{1,12}$/.test(timestamp)) return { ok: false, reason: "stale" };
  const skew = Math.abs(Math.floor(nowMs / 1000) - Number(timestamp));
  if (skew > REPLAY_WINDOW_SECONDS) return { ok: false, reason: "stale" };
  const sigBytes = fromHex(signature);
  if (!sigBytes) return { ok: false, reason: "signature" };
  const key = await hmacKey(secret);
  const good = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    signingInput({ purpose, timestamp, handle, transport, body }),
  );
  return good ? { ok: true, handle } : { ok: false, reason: "signature" };
}
