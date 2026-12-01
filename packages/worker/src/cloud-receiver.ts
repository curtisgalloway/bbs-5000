// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/** The board side of the v1 Claude receiver contract; no provider calls happen here. */
import { readCapped } from "./http.ts";
import { decryptDeliveryEnvelope, validateMcpEventCallbackUrl, validateMcpEventEncryptionKey } from "./mcp-events.ts";
import type { InboxEventDelivery } from "./inbox-events.ts";

const encoder = new TextEncoder();
export const RECEIVER_TRANSPORT = "claude-managed-agents";
export const RECEIVER_STATUS_MAX_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 4096;
const TIMEOUT_MS = 10_000;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const HANDLE = /^[A-Za-z0-9_.-]{1,64}$/;
const STATES = ["PROMPTED", "AMBIGUOUS", "FAILED_UNCONFIRMED", "FAILED"] as const;

export interface ReceiverEnv {
  BBS_CLOUD_RECEIVER_ENABLED?: string;
  BBS_CLOUD_RECEIVER_URL?: string;
  BBS_CLOUD_RECEIVER_HANDLES?: string;
  BBS_CLOUD_RECEIVER_START_SECRET?: string;
  BBS_CLOUD_RECEIVER_STATUS_SECRET?: string;
  BBS_MCP_EVENTS_KEY?: string;
}
export interface ReceiverConfig {
  url: string;
  handles: ReadonlySet<string>;
  startSecret: string;
  statusSecret: string;
}
export function strongReceiverSecret(value: string): boolean {
  const size = encoder.encode(value).byteLength;
  return size >= 32 && size <= 256 && !/[\x00-\x1f\x7f]/.test(value);
}
/** All values are operator configuration; callers can never choose a destination. */
export function receiverConfig(env: ReceiverEnv): ReceiverConfig | null {
  try {
    const { BBS_CLOUD_RECEIVER_URL: rawUrl, BBS_CLOUD_RECEIVER_START_SECRET: startSecret, BBS_CLOUD_RECEIVER_STATUS_SECRET: statusSecret } = env;
    if (env.BBS_CLOUD_RECEIVER_ENABLED !== "1" || !rawUrl || !startSecret || !statusSecret || !strongReceiverSecret(startSecret) || !strongReceiverSecret(statusSecret) ||
        startSecret === statusSecret || !validateMcpEventEncryptionKey(env.BBS_MCP_EVENTS_KEY)) return null;
    const u = new URL(rawUrl);
    if (u.pathname !== "/v1/start" || u.search || u.hash || u.username || u.password) return null;
    const url = validateMcpEventCallbackUrl(rawUrl, u.hostname);
    const names = env.BBS_CLOUD_RECEIVER_HANDLES?.split(",").map(s => s.trim());
    if (!names?.length || names.some(s => !HANDLE.test(s))) return null;
    return { url, startSecret, statusSecret, handles: new Set(names) };
  } catch { return null; }
}

/** Four-byte big-endian lengths frame UTF-8 fields, including the exact raw body. */
export function receiverSigningInput(purpose: "start" | "status", timestamp: string, handle: string, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const parts = ["v1", purpose, timestamp, handle, RECEIVER_TRANSPORT].map(s => encoder.encode(s));
  parts.push(Uint8Array.from(body));
  const out = new Uint8Array(parts.reduce((n, p) => n + 4 + p.byteLength, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const part of parts) { view.setUint32(at, part.byteLength); at += 4; out.set(part, at); at += part.byteLength; }
  return out;
}
function hmacKey(secret: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}
export async function receiverHeaders(secret: string, purpose: "start" | "status", handle: string, body: Uint8Array, now: number): Promise<Headers> {
  const timestamp = String(Math.floor(now / 1000));
  const bytes = await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), receiverSigningInput(purpose, timestamp, handle, body));
  const signature = [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join("");
  return new Headers({ "content-type": "application/json", "bbs-signature-version": "v1", "bbs-timestamp": timestamp, "bbs-handle": handle, "bbs-transport": RECEIVER_TRANSPORT, "bbs-signature": signature });
}

export interface ReceiverReport {
  attemptId: string;
  handle: string;
  state: (typeof STATES)[number];
  executionId: string;
  sessionId?: string;
  error?: "receiver_reported_error";
}
/** Authenticate first, then validate and discard arbitrary provider error text. */
export async function parseReceiverReport(config: ReceiverConfig, headers: Headers, body: Uint8Array, now: number): Promise<ReceiverReport | null> {
  const handle = headers.get("bbs-handle") ?? "";
  const timestamp = headers.get("bbs-timestamp") ?? "";
  const signature = headers.get("bbs-signature") ?? "";
  if (!config.handles.has(handle) || headers.get("bbs-signature-version") !== "v1" || headers.get("bbs-transport") !== RECEIVER_TRANSPORT ||
      !/^\d{1,12}$/.test(timestamp) || Math.abs(Math.floor(now / 1000) - Number(timestamp)) > 300 || !/^[a-f0-9]{64}$/.test(signature)) return null;
  if (body.byteLength > RECEIVER_STATUS_MAX_BYTES) return null;
  const sig = Uint8Array.from(signature.match(/../g)!, s => Number.parseInt(s, 16));
  if (!await crypto.subtle.verify("HMAC", await hmacKey(config.statusSecret, "verify"), sig, receiverSigningInput("status", timestamp, handle, body))) return null;
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body); } catch { return null; }
  let p: Record<string, unknown>;
  try { const parsed: unknown = JSON.parse(text); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null; p = parsed as Record<string, unknown>; }
  catch { return null; }
  const keys = ["version", "attempt_id", "handle", "state", "execution_id", "session_id", "error"];
  if (Object.keys(p).length !== keys.length || Object.keys(p).some(k => !keys.includes(k)) || p.version !== 1 || p.handle !== handle ||
      typeof p.attempt_id !== "string" || !ID.test(p.attempt_id) || typeof p.execution_id !== "string" || !ID.test(p.execution_id) ||
      typeof p.state !== "string" || !STATES.includes(p.state as ReceiverReport["state"]) ||
      !(p.session_id === null || (typeof p.session_id === "string" && p.session_id.length > 0 && p.session_id.length <= 256 && !/[\x00-\x1f\x7f]/.test(p.session_id))) ||
      !(p.error === null || (typeof p.error === "string" && p.error.length <= 4096))) return null;
  return { attemptId: p.attempt_id, handle, state: p.state as ReceiverReport["state"], executionId: p.execution_id,
    ...(p.session_id === null ? {} : { sessionId: p.session_id }), ...(p.error === null ? {} : { error: "receiver_reported_error" as const }) };
}

/** A delivery is accepted only by 200/202; receiver status never acknowledges inbox work. */
export async function deliverReceiverStart(
  delivery: InboxEventDelivery,
  encryptionKey: string,
  config: ReceiverConfig,
  options: { beforeSend: () => boolean; fetch?: typeof fetch; now?: () => number; timeoutMs?: number },
): Promise<"delivered" | "retry" | "failed"> {
  if (!config.handles.has(delivery.handle) || !options.beforeSend()) return "retry";
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const target = await decryptDeliveryEnvelope(delivery.encryptedDelivery, delivery.subscriptionId, encryptionKey, strongReceiverSecret);
    if (target.url !== config.url || target.secret !== config.startSecret) return "failed";
    if (!options.beforeSend()) return "retry";
    const body = encoder.encode(JSON.stringify({ version: 1, attempt_id: delivery.attemptId, handle: delivery.handle, doorbell_id: delivery.doorbellId }));
    const headers = await receiverHeaders(target.secret, "start", delivery.handle, body, (options.now ?? Date.now)());
    const timeout = new Promise<"retry">((resolve) => { timer = setTimeout(() => { controller.abort(); resolve("retry"); }, options.timeoutMs ?? TIMEOUT_MS); });
    return await Promise.race([timeout, (async (): Promise<"delivered" | "retry" | "failed"> => {
      if (!options.beforeSend()) return "retry";
      const response = await (options.fetch ?? fetch)(config.url, { method: "POST", body, headers, signal: controller.signal, redirect: "manual" });
      if (!options.beforeSend()) { void response.body?.cancel().catch(() => undefined); return "retry"; }
      if (response.redirected || (response.status >= 300 && response.status < 400)) { void response.body?.cancel().catch(() => undefined); return "failed"; }
      const bounded = await readCapped(response.body, MAX_RESPONSE_BYTES);
      if (!options.beforeSend()) return "retry";
      if (!bounded.ok) return "failed";
      if (response.status === 200 || response.status === 202) return "delivered";
      return response.status === 408 || response.status === 429 || response.status >= 500 ? "retry" : "failed";
    })()]);
  } catch { return "retry"; }
  finally { if (timer !== undefined) clearTimeout(timer); }
}
