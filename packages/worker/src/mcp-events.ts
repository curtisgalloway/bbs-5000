// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { readCapped } from "./http.ts";

export const MCP_TEST_EVENT_NAME = "bbs.test_requested";
export const MCP_INBOX_EVENT_NAME = "bbs.inbox_ready";

export const MCP_INBOX_EVENT_DEFINITION = {
  name: MCP_INBOX_EVENT_NAME,
  description: "Your board inbox has something new. The event is a pointer, not the messages, and receiving it acknowledges nothing. If it has an attempt_id, claim that attempt with bbs_inbox_claim, handle its batch and acknowledge it; otherwise call bbs_inbox. Subscribe right after bbs_join, with the session it returned.",
  delivery: ["webhook", "push"],
  inputSchema: {
    type: "object",
    properties: { session: { type: "string", minLength: 1, maxLength: 128, description: "The session returned by bbs_join in this chat or session." } },
    required: ["session"],
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: {
      handle: { type: "string" },
      doorbell_id: { type: "string" },
      attempt_id: { type: "string", description: "Present when the handle uses explicit acknowledgment: claim this attempt." },
      summary: { type: "string", description: "Push only: how much is new and where, never message text." },
    },
    required: ["handle", "doorbell_id"],
    additionalProperties: false,
  },
} as const;

/** What a caller signed in with its own token sees: a webhook subscription belongs to an OAuth grant. */
export const MCP_INBOX_PUSH_DEFINITION = { ...MCP_INBOX_EVENT_DEFINITION, delivery: ["push"] } as const;

const MAX_TEST_ID_LENGTH = 128;
const TEST_ID_SCHEMA = {
  type: "object",
  properties: {
    test_id: { type: "string", description: "The exact test ID to match.", minLength: 1, maxLength: MAX_TEST_ID_LENGTH },
  },
  required: ["test_id"],
  additionalProperties: false,
} as const;

export const MCP_TEST_EVENT_DEFINITION = {
  name: MCP_TEST_EVENT_NAME,
  description: "A BBS operator requested a test delivery for the specified test ID.",
  delivery: ["webhook"],
  inputSchema: TEST_ID_SCHEMA,
  payloadSchema: TEST_ID_SCHEMA,
} as const;

export interface McpEventDelivery {
  url: string;
  secret: string;
}

export interface McpTestEvent {
  eventId: string;
  name: typeof MCP_TEST_EVENT_NAME;
  timestamp: string;
  data: { test_id: string };
  cursor: null;
}

export interface McpInboxEvent {
  eventId: string;
  name: typeof MCP_INBOX_EVENT_NAME;
  timestamp: string;
  data: { handle: string; doorbell_id: string; attempt_id: string };
  cursor: null;
}

export type McpEvent = McpTestEvent | McpInboxEvent;

export interface McpEventWebhookOptions {
  callbackHosts: string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Recheck subscription authorization after signing, before sending an event. */
  beforeSend?: () => boolean;
}

export interface McpEventDeliveryResult {
  accepted: boolean;
  retryable: boolean;
  status?: number;
}

export class McpEventInputError extends Error {}

type CallbackFailure = "invalid_url" | "challenge_failed" | "timeout" | "connection_failed";

const CALLBACK_FAILURE_MESSAGES: Record<CallbackFailure, string> = {
  invalid_url: "The callback URL is not permitted.",
  challenge_failed: "The callback did not echo the verification challenge successfully.",
  timeout: "The callback took too long to respond.",
  connection_failed: "The callback could not be reached.",
};

export class McpEventCallbackError extends Error {
  constructor(readonly reason: CallbackFailure, callbackHost?: string) {
    super(callbackHost ? `Callback host is not allowed: ${callbackHost}` : CALLBACK_FAILURE_MESSAGES[reason]);
  }
}

const MAX_CALLBACK_URL_LENGTH = 4096;
const MAX_ENCRYPTED_LENGTH = 8192;
const MAX_VERIFICATION_RESPONSE_BYTES = 4096;
const VERIFICATION_CACHE_TTL_MS = 60_000;
const VERIFICATION_CACHE_MAX_ENTRIES = 128;
const MAX_EVENT_BYTES = 256 * 1024;
const WEBHOOK_TIMEOUT_MS = 10_000;
const DELIVERY_FORMAT = "v1";
const encoder = new TextEncoder();
type WebCryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** The subscription ID already binds the authenticated grant and filter. */
const verifiedCallbacks = new Map<string, number>();

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** Shape checks also used for unsubscribe, which never opens a connection. */
function callbackUrl(value: unknown): URL {
  const invalid = () => new McpEventCallbackError("invalid_url");
  if (typeof value !== "string" || value.length > MAX_CALLBACK_URL_LENGTH || /[\u0000-\u0020\u007f\\#]/.test(value)) {
    throw invalid();
  }
  const authority = /^https:\/\/([^/?]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@")) throw invalid();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  // WHATWG URL resolves alternate spellings of IPv4 and drops the default port.
  const hostname = url.hostname;
  const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (url.port || url.href.length > MAX_CALLBACK_URL_LENGTH || hostname.length > 253 || !dnsName.test(hostname) ||
      /\.(?:localhost|local|internal|home\.arpa)$/.test(hostname)) {
    throw invalid();
  }
  return url;
}

/**
 * Controlled test receiver policy. Only the operator names trusted public DNS
 * hosts, by exact name. Workers fetch does not provide public-address checking
 * and DNS pinning for arbitrary HTTPS destinations with the original TLS name.
 */
export function validateMcpEventCallbackUrl(value: unknown, callbackHosts: string | undefined): string {
  const url = callbackUrl(value);
  const allowed = callbackHosts?.split(",").some((host) => host.trim().toLowerCase() === url.hostname);
  if (!allowed) throw new McpEventCallbackError("invalid_url", url.hostname);
  return url.href;
}

function eventParameters(value: unknown) {
  const params = record(value);
  if (params?.name !== MCP_TEST_EVENT_NAME) throw new McpEventInputError("Unknown MCP event name.");
  const args = record(params.arguments);
  const testId = args?.test_id;
  const unsafeLabel = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
  if (!args || Object.keys(args).length !== 1 || typeof testId !== "string" ||
      testId.length < 1 || testId.length > MAX_TEST_ID_LENGTH || unsafeLabel.test(testId)) {
    throw new McpEventInputError("Event arguments must contain only a valid test_id.");
  }
  const delivery = record(params.delivery);
  if (delivery?.mode !== "webhook") throw new McpEventInputError("Only webhook delivery is supported.");
  return { params, testId, delivery };
}

export function parseMcpEventSubscribe(
  input: unknown,
  callbackHosts: string | undefined,
): { testId: string; delivery: McpEventDelivery; ttlMs?: number | null } {
  const { params, testId, delivery } = eventParameters(input);
  if (params.cursor !== undefined && params.cursor !== null) {
    throw new McpEventInputError("This event does not support replay cursors.");
  }
  const ttlMs = params.ttlMs;
  if (ttlMs !== undefined && ttlMs !== null && (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs < 0)) {
    throw new McpEventInputError("ttlMs must be null or a nonnegative integer.");
  }
  const { secret } = delivery;
  if (typeof secret !== "string" || !signingKeyBytes(secret)) {
    throw new McpEventInputError("The webhook signing secret must be whsec_ followed by 24 to 64 base64-encoded bytes.");
  }
  const url = validateMcpEventCallbackUrl(delivery.url, callbackHosts);
  return { testId, delivery: { url, secret }, ...(ttlMs === undefined ? {} : { ttlMs }) };
}

export function parseMcpEventUnsubscribe(input: unknown): { testId: string; url: string } {
  const { testId, delivery } = eventParameters(input);
  return { testId, url: callbackUrl(delivery.url).href };
}

/** Bind the designated joined chat as well as its authenticated handle and grant. */
function inboxParameters(input: unknown): { params: Record<string, unknown>; ownerSessionId: string } {
  const p = record(input);
  const args = record(p?.arguments);
  const session = args?.session;
  if (p?.name !== MCP_INBOX_EVENT_NAME || !args || Object.keys(args).length !== 1 ||
      typeof session !== "string" || session.length < 1 || session.length > 128 || !/^[A-Za-z0-9_-]+$/.test(session)) {
    throw new McpEventInputError("Inbox event arguments must contain only the session returned by bbs_join.");
  }
  return { params: p, ownerSessionId: session };
}

export function parseMcpInboxSubscribe(input: unknown, callbackHosts: string | undefined): {
  ownerSessionId: string; delivery: McpEventDelivery; ttlMs?: number | null;
} {
  const { params: p, ownerSessionId } = inboxParameters(input);
  // Share exactly the delivery, TTL and cursor validation of the test event.
  const { delivery, ttlMs } = parseMcpEventSubscribe({ ...p, name: MCP_TEST_EVENT_NAME, arguments: { test_id: "inbox" } }, callbackHosts);
  return { ownerSessionId, delivery, ...(ttlMs === undefined ? {} : { ttlMs }) };
}

/** `events/stream`: the session, and the heartbeat the client suggests. There is no history to replay. */
export function parseMcpInboxStream(input: unknown): { ownerSessionId: string; heartbeatMs?: number } {
  const { params: p, ownerSessionId } = inboxParameters(input);
  if (p.cursor !== undefined && p.cursor !== null) throw new McpEventInputError("This event does not support replay cursors.");
  const { heartbeatMs } = p;
  if (heartbeatMs === undefined || heartbeatMs === null) return { ownerSessionId };
  if (typeof heartbeatMs !== "number" || !Number.isFinite(heartbeatMs) || heartbeatMs <= 0) {
    throw new McpEventInputError("heartbeatMs must be a positive number.");
  }
  return { ownerSessionId, heartbeatMs };
}

export function parseMcpInboxUnsubscribe(input: unknown): { ownerSessionId: string; url: string } {
  const { params: p, ownerSessionId } = inboxParameters(input);
  const { url } = parseMcpEventUnsubscribe({ ...p, name: MCP_TEST_EVENT_NAME, arguments: { test_id: "inbox" } });
  return { ownerSessionId, url };
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined;
  try {
    const binary = atob(value);
    const padded = btoa(binary);
    if (value !== padded && value !== padded.replace(/=+$/, "")) return undefined;
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
}

function signingKeyBytes(secret: string): Uint8Array<ArrayBuffer> | undefined {
  if (!secret.startsWith("whsec_") || secret.length > 94) return undefined;
  const bytes = decodeBase64(secret.slice(6));
  return bytes && bytes.byteLength >= 24 && bytes.byteLength <= 64 ? bytes : undefined;
}

function encryptionKeyBytes(value: string | undefined): Uint8Array<ArrayBuffer> | undefined {
  if (!value || value.length < 43 || value.length > 44) return undefined;
  const bytes = decodeBase64(value);
  return bytes?.byteLength === 32 ? bytes : undefined;
}

export function validateMcpEventEncryptionKey(value: string | undefined): boolean {
  return encryptionKeyBytes(value) !== undefined;
}

function encryptionKey(value: string, usage: "encrypt" | "decrypt"): Promise<WebCryptoKey> {
  const bytes = encryptionKeyBytes(value);
  if (!bytes) throw new Error("Invalid MCP Events encryption key.");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [usage]);
}

function deliveryCipher(iv: Uint8Array<ArrayBuffer>, subscriptionId: string) {
  return {
    name: "AES-GCM",
    iv,
    additionalData: encoder.encode(`bbs.mcp-event-delivery.${DELIVERY_FORMAT}:${subscriptionId}`),
  };
}

export async function encryptMcpEventDelivery(
  delivery: McpEventDelivery,
  subscriptionId: string,
  key: string,
): Promise<string> {
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const body = encoder.encode(JSON.stringify({ url: delivery.url, secret: delivery.secret }));
    const ciphertext = await crypto.subtle.encrypt(deliveryCipher(iv, subscriptionId), await encryptionKey(key, "encrypt"), body);
    const sealed = `${DELIVERY_FORMAT}.${encodeBase64(iv)}.${encodeBase64(new Uint8Array(ciphertext))}`;
    if (sealed.length > MAX_ENCRYPTED_LENGTH) throw new Error();
    return sealed;
  } catch {
    throw new Error("MCP Events delivery could not be encrypted.");
  }
}

export async function decryptMcpEventDelivery(
  encrypted: string,
  subscriptionId: string,
  key: string,
): Promise<McpEventDelivery> {
  return decryptDeliveryEnvelope(encrypted, subscriptionId, key, (secret) => !!signingKeyBytes(secret));
}

/** Shared encrypted callback envelope; the transport validates its own secret format. */
export async function decryptDeliveryEnvelope(
  encrypted: string,
  subscriptionId: string,
  key: string,
  validSecret: (secret: string) => boolean,
): Promise<McpEventDelivery> {
  try {
    if (encrypted.length > MAX_ENCRYPTED_LENGTH) throw new Error();
    const [version, encodedIv, encodedCiphertext, extra] = encrypted.split(".");
    if (version !== DELIVERY_FORMAT || !encodedIv || !encodedCiphertext || extra !== undefined) throw new Error();
    const iv = decodeBase64(encodedIv);
    const ciphertext = decodeBase64(encodedCiphertext);
    if (iv?.byteLength !== 12 || !ciphertext) throw new Error();
    const body = await crypto.subtle.decrypt(deliveryCipher(iv, subscriptionId), await encryptionKey(key, "decrypt"), ciphertext);
    const delivery = record(JSON.parse(new TextDecoder().decode(body)));
    if (typeof delivery?.url !== "string" || typeof delivery.secret !== "string" || !validSecret(delivery.secret)) {
      throw new Error();
    }
    return { url: delivery.url, secret: delivery.secret };
  } catch {
    throw new Error("MCP Events delivery could not be decrypted.");
  }
}

async function signWebhook(
  secret: string,
  subscriptionId: string,
  webhookId: string,
  body: Uint8Array,
  now: number,
): Promise<{ headers: Headers; key: WebCryptoKey }> {
  const secretBytes = signingKeyBytes(secret);
  if (!secretBytes) throw new McpEventInputError("Invalid webhook signing secret.");
  const timestamp = String(Math.floor(now / 1000));
  const prefix = encoder.encode(`${webhookId}.${timestamp}.`);
  const message = new Uint8Array(prefix.byteLength + body.byteLength);
  message.set(prefix);
  message.set(body, prefix.byteLength);
  const key = await crypto.subtle.importKey("raw", secretBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
  const headers = new Headers({
    "Content-Type": "application/json",
    "webhook-id": webhookId,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${encodeBase64(signature)}`,
    "X-MCP-Subscription-Id": subscriptionId,
  });
  return { headers, key };
}

async function withWebhookDeadline<T>(options: McpEventWebhookOptions, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new McpEventCallbackError("timeout");
      reject(error);
      controller.abort(error);
    }, options.timeoutMs ?? WEBHOOK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([deadline, run(controller.signal)]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function discard(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

function isRedirect(response: Response): boolean {
  return response.redirected || (response.status >= 300 && response.status < 400);
}

export async function verifyMcpEventCallback(
  delivery: McpEventDelivery,
  subscriptionId: string,
  options: McpEventWebhookOptions,
): Promise<void> {
  const url = validateMcpEventCallbackUrl(delivery.url, options.callbackHosts);
  const now = options.now ?? Date.now;
  const verificationIdentity = encoder.encode(JSON.stringify([subscriptionId, url, delivery.secret]));
  const digest = await crypto.subtle.digest("SHA-256", verificationIdentity);
  const cacheKey = encodeBase64(new Uint8Array(digest));
  const cachedUntil = verifiedCallbacks.get(cacheKey);
  if (cachedUntil !== undefined && cachedUntil > now()) return;

  const challenge = encodeBase64(crypto.getRandomValues(new Uint8Array(32)));
  const webhookId = `msg_verification_${crypto.randomUUID()}`;
  const body = encoder.encode(JSON.stringify({ type: "verification", challenge }));
  const { headers, key } = await signWebhook(delivery.secret, subscriptionId, webhookId, body, now());
  const doFetch = options.fetch ?? fetch;
  let reply: { ok: true; text: string } | { ok: false };
  try {
    reply = await withWebhookDeadline(options, async (signal) => {
      const response = await doFetch(url, { method: "POST", redirect: "manual", signal, headers, body });
      const declaredLength = Number(response.headers.get("content-length"));
      if (signal.aborted || !response.ok || isRedirect(response) || declaredLength > MAX_VERIFICATION_RESPONSE_BYTES) {
        discard(response);
        return { ok: false };
      }
      return readCapped(response.body, MAX_VERIFICATION_RESPONSE_BYTES);
    });
  } catch (error) {
    if (error instanceof McpEventCallbackError) throw error;
    throw new McpEventCallbackError("connection_failed");
  }
  if (!reply.ok) throw new McpEventCallbackError("challenge_failed");
  let echoed: unknown;
  try {
    echoed = record(JSON.parse(reply.text))?.challenge;
  } catch {
    throw new McpEventCallbackError("challenge_failed");
  }
  if (typeof echoed !== "string") throw new McpEventCallbackError("challenge_failed");
  // Let native Web Crypto compare the MACs in constant time. This works both
  // in Workers and in runtimes without Workers' timingSafeEqual extension.
  const expected = await crypto.subtle.sign("HMAC", key, encoder.encode(challenge));
  if (!(await crypto.subtle.verify("HMAC", key, expected, encoder.encode(echoed)))) {
    throw new McpEventCallbackError("challenge_failed");
  }

  // Store only the digest and expiry, with refreshed entries at the end.
  verifiedCallbacks.delete(cacheKey);
  verifiedCallbacks.set(cacheKey, now() + VERIFICATION_CACHE_TTL_MS);
  if (verifiedCallbacks.size > VERIFICATION_CACHE_MAX_ENTRIES) {
    const oldest = verifiedCallbacks.keys().next();
    if (!oldest.done) verifiedCallbacks.delete(oldest.value);
  }
}

export async function sendMcpEvent(
  delivery: McpEventDelivery,
  subscriptionId: string,
  event: McpEvent,
  options: McpEventWebhookOptions,
): Promise<McpEventDeliveryResult> {
  let url: string;
  let body: ReturnType<typeof encoder.encode>;
  let headers: Headers;
  try {
    url = validateMcpEventCallbackUrl(delivery.url, options.callbackHosts);
    body = encoder.encode(JSON.stringify(event));
    if (body.byteLength > MAX_EVENT_BYTES) return { accepted: false, retryable: false };
    ({ headers } = await signWebhook(delivery.secret, subscriptionId, event.eventId, body, (options.now ?? Date.now)()));
  } catch {
    return { accepted: false, retryable: false };
  }
  const doFetch = options.fetch ?? fetch;
  try {
    return await withWebhookDeadline(options, async (signal) => {
      if (options.beforeSend && !options.beforeSend()) return { accepted: false, retryable: true };
      const response = await doFetch(url, { method: "POST", redirect: "manual", signal, headers, body });
      discard(response);
      const { status } = response;
      if (isRedirect(response)) return { accepted: false, retryable: false, status };
      // A receiver can answer 425 while the new subscription is still propagating.
      const retryable = status === 408 || status === 425 || status === 429 || (status >= 500 && status < 600);
      return { accepted: response.ok, retryable, status };
    });
  } catch {
    return { accepted: false, retryable: true };
  }
}
