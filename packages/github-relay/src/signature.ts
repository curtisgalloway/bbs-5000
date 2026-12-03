// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * GitHub's webhook signature: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of
 * the raw body under the webhook secret>`. `crypto.subtle.verify` compares in
 * constant time.
 */

export const SIGNATURE_HEADER = "x-hub-signature-256";

function hexBytes(hex: string): Uint8Array | undefined {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return undefined;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function key(secret: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

export async function verifyGithubSignature(secret: string, header: string | null, body: Uint8Array): Promise<boolean> {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const sig = hexBytes(header.slice(7));
  if (!sig) return false;
  return crypto.subtle.verify("HMAC", await key(secret, "verify"), sig as Uint8Array<ArrayBuffer>, body as Uint8Array<ArrayBuffer>);
}

/** For tests and local checks: the header GitHub would send. */
export async function signGithubBody(secret: string, body: Uint8Array): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await key(secret, "sign"), body as Uint8Array<ArrayBuffer>));
  return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
