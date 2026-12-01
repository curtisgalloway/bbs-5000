// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/** Thin delivery adapter: authorization and processing state remain in core. */
import {
  decryptMcpEventDelivery,
  MCP_INBOX_EVENT_NAME,
  sendMcpEvent,
  type McpEventWebhookOptions,
} from "./mcp-events.ts";

export interface InboxEventDelivery {
  subscriptionId: string;
  eventId: string;
  createdAt: number;
  handle: string;
  doorbellId: string;
  attemptId: string;
  encryptedDelivery: string;
}

export async function deliverInboxEvent(
  delivery: InboxEventDelivery,
  encryptionKey: string,
  options: McpEventWebhookOptions & { beforeSend: () => boolean },
): Promise<"delivered" | "retry" | "failed"> {
  try {
    if (!options.beforeSend()) return "retry";
    const target = await decryptMcpEventDelivery(delivery.encryptedDelivery, delivery.subscriptionId, encryptionKey);
    // Decryption and signing yield; ownership may change while either is pending.
    if (!options.beforeSend()) return "retry";
    const result = await sendMcpEvent(target, delivery.subscriptionId, {
      eventId: delivery.eventId,
      name: MCP_INBOX_EVENT_NAME,
      timestamp: new Date(delivery.createdAt).toISOString(),
      data: { handle: delivery.handle, doorbell_id: delivery.doorbellId, attempt_id: delivery.attemptId },
      cursor: null,
    }, options);
    // The finish action rechecks ownership too; never report an old response as current.
    if (!options.beforeSend()) return "retry";
    return result.accepted ? "delivered" : result.retryable ? "retry" : "failed";
  } catch {
    // Never log encrypted credentials, callback URLs, peer text or exception inputs.
    return "failed";
  }
}
