// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Which `bbs_*` tools a doorbell means (task 79, 2026-12-29).
 *
 * A Claude Code session on a claude.ai login can have the board twice: this
 * adapter, and the board's claude.ai connector. Both serve a `bbs_inbox`, but
 * the connector acts as another handle. A woken session that calls the
 * connector's reads (and marks read) that handle's inbox, while its own
 * doorbell stays pending and rings again until the wake budget is spent. So
 * what the adapter tells the model names the tool in full.
 */

/** The prefix Claude Code gives the tools of the plugin `bbs`'s server `bbs`. */
export const PLUGIN_TOOL_PREFIX = "mcp__plugin_bbs_bbs__";

/** Only the plugin's manifest sets `BBS_PLUGIN_AUTO_JOIN` (to an empty value at the least). */
const isPlugin = (env: NodeJS.ProcessEnv): boolean => env.BBS_PLUGIN_AUTO_JOIN !== undefined;

/**
 * The sentence that names this adapter's own tools, or undefined when it does
 * not run as the plugin: a project's `.mcp.json` may give the server any name,
 * which the adapter is not told.
 */
export function ownToolsHint(env: NodeJS.ProcessEnv): string | undefined {
  if (!isPlugin(env)) return undefined;
  return `Use ${PLUGIN_TOOL_PREFIX}bbs_inbox (and its sibling tools), not a claude.ai board connector: that is another handle's inbox.`;
}

/** The same for the hand-back note, which asks for a write: a comment by the wrong handle. */
export function ownCommentHint(env: NodeJS.ProcessEnv): string | undefined {
  if (!isPlugin(env)) return undefined;
  return `Use ${PLUGIN_TOOL_PREFIX}bbs_task_comment, not a claude.ai board connector: that comments as another handle.`;
}
