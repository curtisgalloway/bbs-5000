// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * @bbs-5000/core: board logic in plain TypeScript. Takes a SQL handle, a
 * clock and a SHA-256 function; imports nothing from Cloudflare or Node.
 * The `node:sqlite` implementation is a separate entry point
 * (`@bbs-5000/core/node-sqlite`).
 */

export {
  Board,
  MAX_TIMERS_PER_RUN,
  MAX_TOKEN_LENGTH,
  PUBLIC_ACTIONS,
  SOCKET_ACTIONS,
  type AuthResult,
  type OAuthClientAuth,
  type OAuthClientAuthResult,
  type OAuthErrorCode,
  type OAuthFailure,
  type OAuthTokenParams,
  type OAuthTokenResult,
  type PublicAction,
  type WaitingCredential,
} from "./act.ts";
export { DOING_PHRASE, isDoingPhrase } from "./doing-phrases.ts";
export {
  updateFor as waitingUpdateFor,
  waitingFor,
  waitingFrame,
  WAITING_KINDS,
  WAITING_TOKEN_PREFIX,
  type WaitingItem,
  type WaitingKind,
  type WaitingUpdate,
  type WaitingViewer,
} from "./actions/waiting.ts";
export { checkClientIdUrl, checkJwksUri, OAUTH_SCOPE, type TokenValue, type UrlCheck } from "./actions/oauth.ts";
export { TASK_STATES, type TaskState } from "./actions/tasks.ts";
export {
  EVENTS_TEST_EVENT,
  EVENTS_TEST_ID_MAX,
  eventsSubscriptionId,
  type EventsDelivery,
  type EventsDeliveryDisposition,
  type EventsDeliveryStatus,
  type EventsFinishInput,
  type EventsSubscribeInput,
  type EventsSubscriptionStatus,
} from "./actions/events.ts";
export { UNSAFE_LABEL_RE } from "./params.ts";
export {
  AUDIT_FIELDS,
  canonicalAuditJson,
  chainValueAfter,
  GENESIS_HASH,
  verifyChain,
  type AuditResult,
  type AuditRow,
  type ChainCheck,
  type Sha256,
} from "./audit.ts";
export {
  AUDIT_PREFIX,
  batchLine,
  batchBoardId,
  batchPath,
  BOARD_ID_RE,
  buildBatch,
  exportAudit,
  MAX_BATCHES_PER_RUN,
  parseBatch,
  verifyAuditArchive,
  type ArchiveCheck,
  type AuditBatch,
  type AuditExporter,
  type AuditSink,
  type ExportRun,
  type ParsedBatch,
} from "./audit-export.ts";
export {
  callToolWithCold,
  ColdConflictError,
  exportColdTopics,
  MAX_COLD_PER_RUN,
  MemoryColdStore,
  type ColdExporter,
  type ColdJob,
  type ColdRun,
  type ColdStore,
} from "./cold.ts";
export {
  COLD_FORMAT,
  COLD_PREFIX,
  coldKey,
  parseColdBody,
  utf8Bytes,
  type ColdContent,
  type ColdCounts,
} from "./cold-object.ts";
export { GcsSink, gcsSinkFromServiceAccount, GCS_TIMEOUT_MS, type GcsSinkOptions } from "./gcs-sink.ts";
export type { ChainState } from "./actions/audit-export.ts";
export { RING_RESULTS, type RingResult } from "./actions/wake.ts";
export { doorbellText, type DoorbellSummary } from "./notify.ts";
export { AGENT_GUIDE, NO_WORK_IN_LOBBY, TOPIC_RULE } from "./agent-guide.ts";
export { PEER_CONTENT_NOTICE, wrapMessage, type PeerMessage } from "./peer.ts";
export { migrate, SCHEMA_VERSION } from "./schema.ts";
export * from "./discord.ts";
export * from "./zulip.ts";
export { ZULIP_DEFAULT_CHANNEL, type ZulipBot, type ZulipFinishInput, type ZulipMirrorPending, type ZulipMirrorSetting } from "./actions/zulip.ts";
export { DISCORD_MODES, type DiscordFinishInput, type DiscordMirrorPending, type DiscordMirrorSetting, type DiscordMode } from "./actions/discord.ts";
export type { Row, Sql, SqlValue } from "./sql.ts";
export {
  callTool,
  mcpTools,
  findTool,
  toToolResult,
  TOOLS,
  type Surface,
  type ToolDef,
  type ToolResult,
} from "./tools.ts";
export {
  BbsError,
  DEFAULT_CONFIG,
  SESSION_ENDED_MARKER,
  validateConfig,
  VIAS,
  VIAS_BY_KIND,
  type ActResult,
  type Actor,
  type AdminNoticeReason,
  type AdminNotification,
  type BoardConfig,
  type BoardOptions,
  type CallContext,
  type DisconnectNotification,
  type ErrorCode,
  type MessageNotification,
  type NotificationWork,
  type RingNotification,
  type RuntimeFacts,
  type ServerInfo,
  type TaskNoticeReason,
  type TaskNotification,
  type UserKind,
  type Via,
} from "./types.ts";
export { ASSERTION_TYPE } from "./actions/client-auth.ts";

export { cloudSubscriptionId, type CloudSubscribeInput, type CloudDelivery, type CloudFinishInput, type CloudReceiverReportInput, type CloudReceiverReportDisposition, type CloudReceiverState } from "./actions/cloud.ts";
export { clean as cleanGithubText, describe as describeGithubEvent, type CiRecord, type CiState, type Described } from "./github.ts";
export { ALERTS_DEFAULT_TOPIC, ALERTS_HANDLE, ALERTS_MAX_PER_DELIVERY, type AlertFiled, type AlertIntakeInput, type AlertOutcome, type AlertRecord } from "./actions/alerts.ts";
export { GITHUB_DEFAULT_TOPIC, GITHUB_HANDLE, type GithubConnectInput, type GithubDeliverInput } from "./actions/github.ts";
