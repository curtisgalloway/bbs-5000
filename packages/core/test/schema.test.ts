// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { NodeSqliteSql } from "../src/node-sqlite.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import {
  ADMIN_LOG,
  migrate,
  SCHEMA_VERSION,
  SPEC_SCHEMA,
  V2_INDEXES,
  V3_TABLES,
  V4_STATEMENTS,
  V5_STATEMENTS,
  V6_STATEMENTS,
  V7_STATEMENTS,
  V8_STATEMENTS,
  V9_STATEMENTS,
  V10_STATEMENTS,
  V11_STATEMENTS,
  V12_STATEMENTS,
  V13_STATEMENTS,
  V14_STATEMENTS,
  V15_STATEMENTS,
  V16_STATEMENTS,
  V17_STATEMENTS,
  V18_STATEMENTS,
  V19_STATEMENTS,
  V29_STATEMENTS,
  V31_STATEMENTS,
} from "../src/schema.ts";

/** Undo version 43 (where a task was found, board task 2) on a fresh database. */
function downToV42(sql: NodeSqliteSql): void {
  sql.exec("DROP INDEX tasks_discovered_from");
  sql.exec("ALTER TABLE tasks DROP COLUMN discovered_from");
  sql.exec("UPDATE meta SET value = '42' WHERE key = 'schema_version'");
}

/** Undo version 42 (approvals may be a task's step) on a fresh database. */
function downToV41(sql: NodeSqliteSql): void {
  downToV42(sql);
  const { sql: ddl } = sql.one<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'approvals'") as { sql: string };
  const indexes = sql.all<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'approvals' AND sql IS NOT NULL");
  sql.exec("DROP TABLE approvals");
  sql.exec(ddl.replace(",'task_approval'", ""));
  for (const i of indexes) sql.exec(i.sql);
  sql.exec("UPDATE meta SET value = '41' WHERE key = 'schema_version'");
}

/** Undo version 41 (a done task's verification stamp) on a fresh database. */
function downToV40(sql: NodeSqliteSql): void {
  downToV41(sql);
  for (const column of ["verified_by", "verified_at"]) sql.exec(`ALTER TABLE tasks DROP COLUMN ${column}`);
  sql.exec("UPDATE meta SET value = '40' WHERE key = 'schema_version'");
}

/** Undo version 40 (the worker pool and its starts, issue #83) on a fresh database. */
function downToV39(sql: NodeSqliteSql): void {
  downToV40(sql);
  sql.exec("DROP TABLE worker_starts");
  sql.exec("ALTER TABLE users DROP COLUMN worker_topic");
  sql.exec("UPDATE meta SET value = '39' WHERE key = 'schema_version'");
}

/** Undo version 39 (a session's "now doing" status) on a fresh database. */
function downToV38(sql: NodeSqliteSql): void {
  downToV39(sql);
  for (const column of ["doing", "doing_at"]) sql.exec(`ALTER TABLE sessions DROP COLUMN ${column}`);
  sql.exec("UPDATE meta SET value = '38' WHERE key = 'schema_version'");
}

/** Undo version 38 (the waiting list, issue #14) on a fresh database. */
function downToV37(sql: NodeSqliteSql): void {
  downToV38(sql);
  sql.exec("DROP TABLE waiting_tokens");
  for (const column of ["waiting", "waiting_since"]) sql.exec(`ALTER TABLE sessions DROP COLUMN ${column}`);
  sql.exec("UPDATE meta SET value = '37' WHERE key = 'schema_version'");
}

/** Undo version 37 (agents' admin requests: who asked, why, the relay's id) on a fresh database. */
function downToV36(sql: NodeSqliteSql): void {
  downToV37(sql);
  sql.exec("DROP INDEX approvals_requested");
  for (const column of ["requested_by", "request_reason", "attest_id"]) sql.exec(`ALTER TABLE approvals DROP COLUMN ${column}`);
  sql.exec("UPDATE meta SET value = '36' WHERE key = 'schema_version'");
}

/** Undo version 36 (task-comment mentions, board task 38) on a fresh database. */
function downToV35(sql: NodeSqliteSql): void {
  downToV36(sql);
  sql.exec("DROP TABLE task_mentions");
  sql.exec("UPDATE meta SET value = '35' WHERE key = 'schema_version'");
}

/** Undo version 35 (the alert intake's tables) on a fresh database. */
function downToV34(sql: NodeSqliteSql): void {
  downToV35(sql);
  sql.exec("DROP TABLE alert_tasks");
  sql.exec("DROP TABLE alert_floods");
  sql.exec("UPDATE meta SET value = '34' WHERE key = 'schema_version'");
}

/** Undo version 34 (`message_mentions.handed_to`) on a fresh database. */
function downToV33(sql: NodeSqliteSql): void {
  downToV34(sql);
  sql.exec("ALTER TABLE message_mentions DROP COLUMN handed_to");
  sql.exec("UPDATE meta SET value = '33' WHERE key = 'schema_version'");
}

/** Undo version 33 (topic guides and moderator; the moderator action in `approvals.action`) on a fresh database: the table back with its version 31 shape. */
function downToV32(sql: NodeSqliteSql): void {
  downToV33(sql);
  for (const column of ["moderator", "guide", "moderator_guide"]) sql.exec(`ALTER TABLE topics DROP COLUMN ${column}`);
  sql.exec("DROP TABLE approvals");
  for (const i of [0, 3, 4, 5]) sql.exec(V31_STATEMENTS[i] as string);
  sql.exec("UPDATE meta SET value = '32' WHERE key = 'schema_version'");
}

/** Undo version 32 (task links) on a fresh database. */
function downToV31(sql: NodeSqliteSql): void {
  downToV32(sql);
  sql.exec("DROP TABLE task_links");
  sql.exec("UPDATE meta SET value = '31' WHERE key = 'schema_version'");
}

/** Undo version 31 (the admin actions in `approvals.action`, and `redeemed_at`) on a fresh database: the table back with its version 29 shape. */
function downToV30(sql: NodeSqliteSql): void {
  downToV31(sql);
  sql.exec("DROP TABLE approvals");
  for (const i of [0, 3, 4, 5]) sql.exec((V29_STATEMENTS[i] as string));
  sql.exec("UPDATE meta SET value = '30' WHERE key = 'schema_version'");
}

/** Undo version 30 (a topic's standing) on a fresh database. */
function downToV29(sql: NodeSqliteSql): void {
  downToV30(sql);
  for (const column of ["standing", "standing_by", "standing_at"]) sql.exec(`ALTER TABLE topics DROP COLUMN ${column}`);
  sql.exec("UPDATE meta SET value = '29' WHERE key = 'schema_version'");
}

/** Undo version 29 (the declined approval state) on a fresh database: the table back with its version 16 CHECK. */
function downToV28(sql: NodeSqliteSql): void {
  downToV29(sql);
  sql.exec("DROP TABLE approvals");
  for (const statement of V16_STATEMENTS.slice(0, 3)) sql.exec(statement);
  sql.exec("UPDATE meta SET value = '28' WHERE key = 'schema_version'");
}

/** Undo version 28 (`topics.purge_at`) on a fresh database. */
function downToV27(sql: NodeSqliteSql): void {
  downToV28(sql);
  sql.exec("ALTER TABLE topics DROP COLUMN purge_at");
  sql.exec("UPDATE meta SET value = '27' WHERE key = 'schema_version'");
}

/** Undo version 27 (the CI run attempt) on a fresh database. */
function downToV26(sql: NodeSqliteSql): void {
  downToV27(sql);
  sql.exec("ALTER TABLE github_ci DROP COLUMN attempt");
  sql.exec("UPDATE meta SET value = '26' WHERE key = 'schema_version'");
}

/** Undo version 26 (attachments) on a fresh database. */
function downToV25(sql: NodeSqliteSql): void {
  downToV26(sql);
  for (const table of ["attachments", "attachment_chunks"]) sql.exec(`DROP TABLE ${table}`);
  sql.exec("UPDATE meta SET value = '25' WHERE key = 'schema_version'");
}

/** Undo version 25 (the GitHub relay) on a fresh database. */
function downToV24(sql: NodeSqliteSql): void {
  downToV25(sql);
  for (const table of ["github_relay", "github_setup", "github_deliveries", "github_ci"]) sql.exec(`DROP TABLE ${table}`);
  sql.exec("UPDATE meta SET value = '24' WHERE key = 'schema_version'");
}

/** Undo version 24 (the Zulip mirror) on a fresh database. */
function downToV23(sql: NodeSqliteSql): void {
  downToV24(sql);
  for (const table of ["zulip_bots", "zulip_cursors", "zulip_mirror"]) sql.exec(`DROP TABLE ${table}`);
  sql.exec("UPDATE meta SET value = '23' WHERE key = 'schema_version'");
}

/** Undo version 23 (the Discord mirror) on a fresh database. */
function downToV22(sql: NodeSqliteSql): void {
  downToV23(sql);
  for (const table of ["discord_threads", "discord_cursors", "discord_mirror"]) sql.exec(`DROP TABLE ${table}`);
  sql.exec("UPDATE meta SET value = '22' WHERE key = 'schema_version'");
}

/** Undo version 22 (per-topic closers and review prompt) on a fresh database. */
function downToV21(sql: NodeSqliteSql): void {
  downToV22(sql);
  sql.exec("ALTER TABLE topics DROP COLUMN closers");
  sql.exec("ALTER TABLE topics DROP COLUMN review_prompt");
  sql.exec("UPDATE meta SET value = '21' WHERE key = 'schema_version'");
}

/** Undo the MCP Events tables on a fresh database. */
function downToV19(sql: NodeSqliteSql): void {
  downToV21(sql);
  for (const table of ["cloud_dispositions", "cloud_operations", "cloud_batches", "cloud_attempts", "cloud_subscriptions", "cloud_handles"]) sql.exec(`DROP TABLE ${table}`);
  sql.exec("DROP TABLE events_deliveries");
  sql.exec("DROP TABLE events_trigger_receipts");
  sql.exec("DROP TABLE events_subscriptions");
  sql.exec("UPDATE meta SET value = '19' WHERE key = 'schema_version'");
}

/** Undo schema version 19 (issue #98, session handles) on a fresh database: the users parent, harness_session and retired_at columns and their indexes. */
function downToV18(sql: NodeSqliteSql): void {
  downToV19(sql);
  for (const ddl of [...V19_STATEMENTS].reverse()) {
    const t = /CREATE (?:UNIQUE )?(TABLE|INDEX) (\w+)/.exec(ddl);
    if (t) sql.exec(`DROP ${t[1]} ${t[2]}`);
    const c = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(ddl);
    if (c) sql.exec(`ALTER TABLE ${c[1]} DROP COLUMN ${c[2]}`);
  }
  sql.exec("UPDATE meta SET value = '18' WHERE key = 'schema_version'");
}

/** Undo schema version 18 (issue #86, the grant of a connector session) on a fresh database: the sessions grant_id column. */
function downToV17(sql: NodeSqliteSql): void {
  downToV18(sql);
  for (const ddl of [...V18_STATEMENTS].reverse()) {
    const c = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(ddl);
    if (c) sql.exec(`ALTER TABLE ${c[1]} DROP COLUMN ${c[2]}`);
  }
  sql.exec("UPDATE meta SET value = '17' WHERE key = 'schema_version'");
}

/** Undo schema version 17 (issue #90, case-insensitive handles) on a fresh database: the users handle index. */
function downToV16(sql: NodeSqliteSql): void {
  downToV17(sql);
  for (const ddl of [...V17_STATEMENTS].reverse()) {
    const t = /CREATE (TABLE|INDEX) (\w+)/.exec(ddl);
    if (t) sql.exec(`DROP ${t[1]} ${t[2]}`);
  }
  sql.exec("UPDATE meta SET value = '16' WHERE key = 'schema_version'");
}

/** Undo schema version 16 (issue #54, approvers) on a fresh database: the approvals table and the pairing's approval_hash column. */
function downToV15(sql: NodeSqliteSql): void {
  downToV16(sql);
  for (const ddl of [...V16_STATEMENTS].reverse()) {
    const t = /CREATE (TABLE|INDEX) (\w+)/.exec(ddl);
    if (t) sql.exec(`DROP ${t[1]} ${t[2]}`);
    const c = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(ddl);
    if (c) sql.exec(`ALTER TABLE ${c[1]} DROP COLUMN ${c[2]}`);
  }
  sql.exec("UPDATE meta SET value = '15' WHERE key = 'schema_version'");
}

/** Undo schema version 15 (issue #80) on a fresh database: the topics' announce_pending column. */
function downToV14(sql: NodeSqliteSql): void {
  downToV15(sql);
  for (const ddl of [...V15_STATEMENTS].reverse()) {
    const c = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(ddl);
    if (c) sql.exec(`ALTER TABLE ${c[1]} DROP COLUMN ${c[2]}`);
  }
  sql.exec("UPDATE meta SET value = '14' WHERE key = 'schema_version'");
}

/** Undo schema version 14 (issue #54) on a fresh database: the passkey tables and the session method and passkey columns. */
function downToV13(sql: NodeSqliteSql): void {
  downToV14(sql);
  for (const ddl of [...V14_STATEMENTS].reverse()) {
    const t = /CREATE (TABLE|INDEX) (\w+)/.exec(ddl);
    if (t) sql.exec(`DROP ${t[1]} ${t[2]}`);
    const c = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(ddl);
    if (c) sql.exec(`ALTER TABLE ${c[1]} DROP COLUMN ${c[2]}`);
  }
  sql.exec("UPDATE meta SET value = '13' WHERE key = 'schema_version'");
}

/** Undo schema version 13 (connector sessions) on a fresh database: two session columns and two indexes. */
function downToV12(sql: NodeSqliteSql): void {
  downToV13(sql);
  for (const ddl of [...V13_STATEMENTS].reverse()) {
    const t = /CREATE (TABLE|INDEX) (\w+)/.exec(ddl);
    if (t) sql.exec(`DROP ${t[1]} ${t[2]}`);
    const c = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(ddl);
    if (c) sql.exec(`ALTER TABLE ${c[1]} DROP COLUMN ${c[2]}`);
  }
  sql.exec("UPDATE meta SET value = '12' WHERE key = 'schema_version'");
}

/** Undo schema version 12 (issues #45, #43) on a fresh database: the audit and session indexes. */
function downToV11(sql: NodeSqliteSql): void {
  downToV12(sql);
  for (const ddl of [...V12_STATEMENTS].reverse()) {
    const t = /CREATE (TABLE|INDEX) (\w+)/.exec(ddl);
    if (t) sql.exec(`DROP ${t[1]} ${t[2]}`);
  }
  sql.exec("UPDATE meta SET value = '11' WHERE key = 'schema_version'");
}

/** Undo schema version 11 (session labels) on a fresh database: the sessions' os and model columns. */
function downToV10(sql: NodeSqliteSql): void {
  downToV11(sql);
  for (const ddl of [...V11_STATEMENTS].reverse()) {
    const c = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(ddl);
    if (c) sql.exec(`ALTER TABLE ${c[1]} DROP COLUMN ${c[2]}`);
  }
  sql.exec("UPDATE meta SET value = '10' WHERE key = 'schema_version'");
}

/** Undo schema version 10 (issue #55) on a fresh database: the client authentication columns and the assertion table. */
function downToV9(sql: NodeSqliteSql): void {
  downToV10(sql);
  for (const ddl of [...V10_STATEMENTS].reverse()) {
    const t = /CREATE (TABLE|INDEX) (\w+)/.exec(ddl);
    if (t) sql.exec(`DROP ${t[1]} ${t[2]}`);
    const c = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(ddl);
    if (c) sql.exec(`ALTER TABLE ${c[1]} DROP COLUMN ${c[2]}`);
  }
  sql.exec("UPDATE meta SET value = '9' WHERE key = 'schema_version'");
}

/** Undo schema version 9 (issue #55) on a fresh database: the OAuth tables and indexes. */
function downToV8(sql: NodeSqliteSql): void {
  downToV9(sql);
  for (const ddl of [...V9_STATEMENTS].reverse()) {
    const t = /CREATE (TABLE|INDEX) (\w+)/.exec(ddl);
    if (t) sql.exec(`DROP ${t[1]} ${t[2]}`);
  }
  sql.exec("UPDATE meta SET value = '8' WHERE key = 'schema_version'");
}

/** Undo schema version 8 (issue #47) on a fresh database: the web pairing and session tables. */
function downToV7(sql: NodeSqliteSql): void {
  downToV8(sql);
  for (const ddl of [...V8_STATEMENTS].reverse()) {
    const t = /CREATE (TABLE|INDEX) (\w+)/.exec(ddl);
    if (t) sql.exec(`DROP ${t[1]} ${t[2]}`);
  }
  sql.exec("UPDATE meta SET value = '7' WHERE key = 'schema_version'");
}

/** Undo schema version 7 (G1, B34) on a fresh database: the `admin_events.step` column. */
function downToV6(sql: NodeSqliteSql): void {
  downToV7(sql);
  for (const ddl of [...V7_STATEMENTS].reverse()) {
    const c = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(ddl);
    if (c) sql.exec(`ALTER TABLE ${c[1]} DROP COLUMN ${c[2]}`);
  }
  sql.exec("UPDATE meta SET value = '6' WHERE key = 'schema_version'");
}

/** Undo schema version 6 (B56) on a fresh database: the doorbell `confirmed` column. */
function downToV5(sql: NodeSqliteSql): void {
  downToV6(sql);
  for (const ddl of [...V6_STATEMENTS].reverse()) {
    const c = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(ddl);
    if (c) sql.exec(`ALTER TABLE ${c[1]} DROP COLUMN ${c[2]}`);
  }
  sql.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
}

/** Undo schema version 5 (M6b) on a fresh database: the topics columns and the task index. */
function downToV4(sql: NodeSqliteSql): void {
  downToV5(sql);
  for (const ddl of [...V5_STATEMENTS].reverse()) {
    const t = /CREATE (TABLE|INDEX) (\w+)/.exec(ddl);
    if (t) sql.exec(`DROP ${t[1]} ${t[2]}`);
    const c = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(ddl);
    if (c) sql.exec(`ALTER TABLE ${c[1]} DROP COLUMN ${c[2]}`);
  }
  sql.exec("UPDATE meta SET value = '4' WHERE key = 'schema_version'");
}

/** Undo schema version 4 (M2) on a fresh database: the notices table and added columns. */
function downToV3(sql: NodeSqliteSql): void {
  downToV4(sql);
  for (const ddl of [...V4_STATEMENTS].reverse()) {
    const t = /CREATE (TABLE|INDEX) (\w+)/.exec(ddl);
    if (t) sql.exec(`DROP ${t[1]} ${t[2]}`);
    const c = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(ddl);
    if (c) sql.exec(`ALTER TABLE ${c[1]} DROP COLUMN ${c[2]}`);
  }
  sql.exec("UPDATE meta SET value = '3' WHERE key = 'schema_version'");
}

/** Undo schema version 3 (M4a) on a fresh database: its tables, index and #admin-log. */
function downToV2(sql: NodeSqliteSql): void {
  downToV3(sql);
  for (const ddl of [...V3_TABLES].reverse()) {
    const m = /CREATE (TABLE|INDEX) (\w+)/.exec(ddl);
    if (m) sql.exec(`DROP ${m[1]} ${m[2]}`);
  }
  sql.exec("DELETE FROM topics WHERE name = 'admin-log'");
  sql.exec("UPDATE meta SET value = '2' WHERE key = 'schema_version'");
}

/** Columns of every spec §3 table, in order, as the spec lists them. */
const SPEC_COLUMNS: Record<string, string[]> = {
  users: [
    "handle", "kind", "harness", "role", "role_set_by", "is_coordinator", "is_admin",
    "status", "token_hash", "created_at", "last_seen",
  ],
  sessions: [
    "id", "handle", "machine", "harness_session", "state", "attached_at", "detached_at",
  ],
  topics: [
    "name", "description", "created_by", "state", "keep", "last_activity_at",
    "archived_at", "archived_by", "archive_reason",
  ],
  subscriptions: ["handle", "topic", "level", "last_read_seq"],
  messages: [
    "seq", "topic", "author", "author_kind", "via", "body", "reply_to", "mentions",
    "is_system", "created_at",
  ],
  tasks: [
    "id", "topic", "title", "description", "state", "prior_state", "is_stale",
    "assignee", "created_by", "lease_expires_at", "created_at", "updated_at",
  ],
  task_blocks: ["task", "blocked_by", "created_by", "created_at"],
  task_comments: ["id", "task", "author", "body", "state_change", "created_at"],
  doorbells: ["handle", "first_event_at", "summary", "sent_at", "acked_at"],
  timers: ["id", "due_at", "kind", "ref"],
  audit: [
    "seq", "ts", "actor", "actor_kind", "via", "session", "action", "target_type",
    "target_id", "topic", "result", "detail", "request_id", "prev_hash", "exported",
  ],
};

/** Columns schema version 4 (M2) adds to spec tables, recorded in the pre-publication M2 notes. */
const V4_ADDED: Record<string, string[]> = {
  doorbells: ["id", "due_at", "held_at", "session", "retries", "confirmed"],
  // Schema version 19 (issue #98): the session handle columns.
  users: ["parent", "harness_session", "retired_at", "worker_topic"],
  // Schema version 41: a done task's verification stamp; version 43: the task it was found from.
  tasks: ["verified_by", "verified_at", "discovered_from"],
  // Schema version 11 adds the session labels os and model; version 13 the connector columns; version 38 the waiting list; version 39 the "now doing" status.
  sessions: ["ws_open", "busy_since", "os", "model", "mcp_session_hash", "via_grant", "grant_id", "waiting", "waiting_since", "doing", "doing_at"],
  // Schema version 5 (M6b): archive notice and cold-storage stub columns.
  topics: [
    "archive_notice_at", "cold_key", "cold_sha256", "cold_bytes", "cold_at", "cold_last_seq",
    "cold_attempt_at", "cold_pending", "cold_conflict_at",
    // Schema version 15 (issue #80): marks a topic for the next new-topic announcement batch.
    "announce_pending",
    // Schema version 22: who may close reviewed tasks, and the topic's review prompt.
    "closers", "review_prompt",
    // Schema version 28 (issue #6): the time a purge of the cold topic was started.
    "purge_at",
    // Schema version 30 (issue #22): a topic's standing, who set it and when.
    "standing", "standing_by", "standing_at",
    // Schema version 33: the topic's moderator, its guide (AGENTS.md) and its moderator guide (MODERATOR.md).
    "moderator", "guide", "moderator_guide",
  ],
};

describe("schema", () => {
  it("creates every spec §3 table with the spec's columns", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    for (const [table, columns] of Object.entries(SPEC_COLUMNS)) {
      const info = sql.all<{ name: string }>(`PRAGMA table_info(${table})`);
      // The spec's columns first, in order, then any added in a later
      // schema version (M2 adds columns to doorbells and sessions, V4_ADDED).
      expect(info.map((c) => c.name), table).toEqual([...columns, ...(V4_ADDED[table] ?? [])]);
    }
    expect(SPEC_SCHEMA.filter((s) => s.startsWith("CREATE TABLE"))).toHaveLength(11);
    const idx = sql.one("SELECT name FROM sqlite_master WHERE name = 'timers_due'");
    expect(idx).toBeDefined();
  });

  it("records the schema version and is idempotent", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    migrate(sql, 0);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({
      value: String(SCHEMA_VERSION),
    });
  });

  it("upgrades a version 1 database (M1) stepwise: task indexes, then the M4a tables", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    // Rebuild the version 1 state: drop what versions 2 and 3 added.
    downToV2(sql);
    for (const ddl of V2_INDEXES) {
      const name = /CREATE INDEX (\w+)/.exec(ddl)?.[1] ?? "";
      sql.exec(`DROP INDEX ${name}`);
    }
    sql.exec("UPDATE meta SET value = '1' WHERE key = 'schema_version'");
    migrate(sql, 0);
    expect(SCHEMA_VERSION).toBe(43);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    for (const t of ["admin_events", "revoked_tokens"]) {
      expect(sql.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t), t).toBeDefined();
    }
    expect(sql.one("SELECT created_by FROM topics WHERE name = ?", ADMIN_LOG)).toEqual({ created_by: "system" });
    const names = sql
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
      .map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "tasks_assignee_state",
        "task_blocks_blocked_by",
        "task_comments_task",
        "timers_kind_ref",
      ]),
    );
    expect(V2_INDEXES).toHaveLength(4);
    migrate(sql, 0);
  });

  it("creates #admin-log on a fresh board, with the same text the upgrade uses", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 5);
    const upgraded = new NodeSqliteSql();
    migrate(upgraded, 5);
    downToV2(upgraded);
    migrate(upgraded, 5);
    const pick = "SELECT name, description, created_by, state FROM topics WHERE name = 'admin-log'";
    expect(upgraded.one(pick)).toEqual(fresh.one(pick));
    expect(fresh.one(pick)).toMatchObject({ created_by: "system", state: "active" });
  });

  it("renames user topics that look like #admin-log when upgrading from version 2 (review m4)", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV2(sql);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 0)");
    for (const name of ["admin-log", "Admin-Log", "user-admin-log"]) {
      sql.exec(
        "INSERT INTO topics (name, description, created_by, last_activity_at) VALUES (?, 'mine', 'alice', 1)",
        name,
      );
    }
    sql.exec(
      `INSERT INTO messages (topic, author, author_kind, via, body, created_at)
       VALUES ('Admin-Log', 'alice', 'agent', 'mcp', 'hello', 1)`,
    );
    sql.exec("INSERT INTO subscriptions (handle, topic, level) VALUES ('alice', 'admin-log', 'wake')");
    sql.exec(
      `INSERT INTO tasks (topic, title, state, created_by, created_at, updated_at)
       VALUES ('admin-log', 't', 'open', 'alice', 1, 1)`,
    );
    migrate(sql, 1_234_567);
    const topics = sql
      .all<{ name: string; created_by: string; last_activity_at: number }>(
        "SELECT name, created_by, last_activity_at FROM topics WHERE lower(name) LIKE '%admin-log%' ORDER BY name",
      )
      .map((t) => [t.name, t.created_by, Number(t.last_activity_at)]);
    expect(topics).toEqual([
      ["admin-log", "system", 1_234_567],
      // New names are unique without regard to case, like topic_create.
      ["user-Admin-Log-2", "alice", 1],
      ["user-admin-log", "alice", 1],
      ["user-admin-log-3", "alice", 1],
    ]);
    expect(sql.one("SELECT topic FROM messages WHERE body = 'hello'")).toEqual({ topic: "user-Admin-Log-2" });
    expect(sql.one("SELECT topic FROM subscriptions WHERE handle = 'alice'")).toEqual({ topic: "user-admin-log-3" });
    expect(sql.one("SELECT topic FROM tasks")).toEqual({ topic: "user-admin-log-3" });
    expect(JSON.parse(String(sql.one<{ value: string }>("SELECT value FROM meta WHERE key = 'v3_renamed_topics'")?.value))).toEqual([
      { from: "Admin-Log", to: "user-Admin-Log-2" },
      { from: "admin-log", to: "user-admin-log-3" },
    ]);
  });

  it("refuses a version below 1 or above the current one", () => {
    for (const v of ["0", "abc", String(SCHEMA_VERSION + 1)]) {
      const sql = new NodeSqliteSql();
      migrate(sql, 0);
      sql.exec("UPDATE meta SET value = ? WHERE key = 'schema_version'", v);
      expect(() => migrate(sql, 0)).toThrow(/unsupported schema version/);
    }
  });

  it("refuses a database with another schema version", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    sql.exec("UPDATE meta SET value = '99' WHERE key = 'schema_version'");
    expect(() => migrate(sql, 0)).toThrow(/unsupported schema version 99/);
  });

  it("enforces the spec's CHECK constraints", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    expect(() =>
      sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('x', 'robot', 0)"),
    ).toThrow();
    expect(() =>
      sql.exec(
        "INSERT INTO audit (ts, actor, actor_kind, via, action, result) " +
          "VALUES (0, 'a', 'agent', 'mcp', 'x', 'maybe')",
      ),
    ).toThrow();
  });

  it("rolls back a failed transaction and refuses nesting", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    expect(() =>
      sql.transaction(() => {
        sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('a', 'agent', 0)");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(sql.one("SELECT handle FROM users")).toBeUndefined();
    expect(() => sql.transaction(() => sql.transaction(() => 1))).toThrow(/nested/);
  });
});

describe("NodeSqliteSql parity with Durable Object SQL (B8)", () => {
  it("binds at most 100 parameters per statement", () => {
    const sql = new NodeSqliteSql();
    const q = (n: number) => `SELECT 1 IN (${Array.from({ length: n }, () => "?").join(", ")}) AS hit`;
    const vals = (n: number) => Array.from({ length: n }, (_, i) => i);
    expect(sql.one(q(100), ...vals(100))).toEqual({ hit: 1 });
    expect(() => sql.one(q(101), ...vals(101))).toThrow("too many SQL variables");
    expect(() => sql.all(q(101), ...vals(101))).toThrow("too many SQL variables");
    expect(() => sql.exec(q(101), ...vals(101))).toThrow("too many SQL variables");
  });
});

describe("schema version 4 (M2)", () => {
  it("upgrades a version 3 database: notices table, doorbell and session columns", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV3(sql);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 0)");
    sql.exec("INSERT INTO sessions (id, handle, state, attached_at) VALUES ('s1', 'alice', 'idle', 0)");
    sql.exec("INSERT INTO sessions (id, handle, state, attached_at) VALUES ('s2', 'alice', 'busy', 0)");
    migrate(sql, 1234);
    // Busy sessions get busy_since = the upgrade time (M2 security review).
    // Users past the new subscription cap are counted, not trimmed.
    expect(sql.one("SELECT value FROM meta WHERE key = 'v4_users_over_subscription_cap'")).toEqual({ value: "0" });
    expect(sql.all("SELECT id, busy_since FROM sessions ORDER BY id")).toEqual([
      { id: "s1", busy_since: null },
      { id: "s2", busy_since: 1234 },
    ]);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT ws_open FROM sessions WHERE id = 's1'")).toEqual({ ws_open: 0 });
    expect(sql.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notices'")).toBeDefined();
    const cols = sql.all<{ name: string }>("PRAGMA table_info(doorbells)").map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["id", "due_at", "held_at", "session"]));
  });

  it("counts users past the subscription cap, not those at it, and keeps every subscription (F review N08)", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV3(sql);
    const cap = DEFAULT_CONFIG.maxSubscriptionsPerUser;
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('at', 'agent', 0), ('over', 'agent', 0), ('offs', 'agent', 0)");
    for (let i = 0; i <= cap; i++) {
      sql.exec("INSERT INTO topics (name, created_by, last_activity_at) VALUES (?, 'at', 0)", `t${i}`);
      if (i < cap) sql.exec("INSERT INTO subscriptions (handle, topic, level) VALUES ('at', ?, 'wake')", `t${i}`);
      sql.exec("INSERT INTO subscriptions (handle, topic, level) VALUES ('over', ?, 'digest')", `t${i}`);
      // `off` subscriptions do not count toward the cap.
      sql.exec("INSERT INTO subscriptions (handle, topic, level) VALUES ('offs', ?, ?)", `t${i}`, i === 0 ? "wake" : "off");
    }
    migrate(sql, 0);
    expect(sql.one("SELECT value FROM meta WHERE key = 'v4_users_over_subscription_cap'")).toEqual({ value: "1" });
    expect(sql.one("SELECT COUNT(*) AS n FROM subscriptions WHERE handle = 'over'")).toEqual({ n: cap + 1 });
  });

  it("fills message_mentions from the messages already on the board", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV3(sql);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 0), ('bob', 'agent', 0)");
    sql.exec(
      `INSERT INTO messages (topic, author, author_kind, via, body, mentions, is_system, created_at)
       VALUES ('Lobby', 'alice', 'agent', 'api', '@bob hi', '["bob"]', 0, 0),
              ('Lobby', 'bob', 'agent', 'api', 'plain', '[]', 0, 0)`,
    );
    migrate(sql, 0);
    expect(sql.all("SELECT handle, seq FROM message_mentions")).toEqual([
      { handle: "bob", seq: expect.any(Number) },
    ]);
  });
});

describe("schema version 5 (M6b)", () => {
  it("upgrades a version 4 database: topic archive and cold columns, task topic index; rows kept", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV4(sql);
    sql.exec("INSERT INTO topics (name, created_by, last_activity_at) VALUES ('t', 'alice', 5)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT name, state, archive_notice_at, cold_key FROM topics WHERE name = 't'")).toEqual({
      name: "t",
      state: "active",
      archive_notice_at: null,
      cold_key: null,
    });
    expect(sql.one("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'tasks_topic_updated'")).toBeDefined();
  });
});

describe("schema version 6 (B56)", () => {
  it("upgrades a version 5 database: doorbells.confirmed added, doorbell rows kept", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV5(sql);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 0)");
    sql.exec(
      `INSERT INTO doorbells (handle, first_event_at, summary, sent_at, acked_at, id, session)
       VALUES ('alice', 7, '{}', 8, 9, 'd_1', 's_1')`,
    );
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT handle, first_event_at, sent_at, acked_at, id, session, confirmed FROM doorbells")).toEqual({
      handle: "alice",
      first_event_at: 7,
      sent_at: 8,
      acked_at: 9,
      id: "d_1",
      session: "s_1",
      confirmed: null,
    });
  });
});

describe("schema version 7 (G1, B34)", () => {
  it("upgrades a version 6 database: admin_events.step added, offense rows kept with step NULL", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV6(sql);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 0)");
    sql.exec("INSERT INTO admin_events (kind, handle, topic, at) VALUES ('lobby_flood', 'alice', 'Lobby', 5)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT kind, handle, topic, at, step FROM admin_events")).toEqual({
      kind: "lobby_flood",
      handle: "alice",
      topic: "Lobby",
      at: 5,
      step: null,
    });
  });
});

describe("schema version 8 (issue #47, web sign-in by pairing code)", () => {
  it("upgrades a version 7 database: the pairing and session tables are added, existing rows kept", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV7(sql);
    expect(sql.one("SELECT name FROM sqlite_master WHERE name = 'web_pairings'")).toBeUndefined();
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 0)");
    sql.exec("INSERT INTO admin_events (kind, handle, topic, at, step) VALUES ('lobby_flood', 'alice', 'Lobby', 5, 2)");
    migrate(sql, 1234);
    expect(SCHEMA_VERSION).toBe(43);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT handle, step FROM admin_events")).toEqual({ handle: "alice", step: 2 });
    for (const t of ["web_pairings", "web_sessions"]) {
      expect(sql.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t), t).toBeDefined();
    }
    sql.exec(
      `INSERT INTO web_sessions (id, handle, token_hash, label, created_at, renewed_at, expires_at)
       VALUES ('ws_1', 'alice', 'h', 'l', 1, 1, 2)`,
    );
    migrate(sql, 1234);
  });

  it("a fresh database and an upgraded one have the same web tables", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const upgraded = new NodeSqliteSql();
    migrate(upgraded, 0);
    downToV7(upgraded);
    migrate(upgraded, 0);
    const pick = "SELECT name, sql FROM sqlite_master WHERE name LIKE 'web_%' ORDER BY name";
    expect(upgraded.all(pick)).toEqual(fresh.all(pick));
    // web_pairings, web_sessions, its handle index, and (version 14) its passkey index.
    expect(fresh.all(pick)).toHaveLength(4);
  });
});

describe("schema version 9 (issue #55, OAuth on /mcp for remote connectors)", () => {
  const OAUTH_TABLES = ["oauth_clients", "oauth_requests", "oauth_grants", "oauth_codes", "oauth_tokens"];

  it("upgrades a version 8 database: the OAuth tables are added, existing rows kept", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV8(sql);
    for (const t of OAUTH_TABLES) {
      expect(sql.one("SELECT name FROM sqlite_master WHERE name = ?", t), t).toBeUndefined();
    }
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 0)");
    sql.exec(
      `INSERT INTO web_sessions (id, handle, token_hash, label, created_at, renewed_at, expires_at)
       VALUES ('ws_1', 'alice', 'h', 'l', 1, 1, 2)`,
    );
    migrate(sql, 1234);
    expect(SCHEMA_VERSION).toBe(43);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT handle FROM web_sessions")).toEqual({ handle: "alice" });
    for (const t of OAUTH_TABLES) {
      expect(sql.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t), t).toBeDefined();
    }
    sql.exec(
      `INSERT INTO oauth_grants (id, client_id, client_name, client_host, handle, approved_by, created_at, renewed_at, expires_at)
       VALUES ('og_1', 'https://c.example/id', 'C', 'c.example', 'alice', 'alice', 1, 1, 2)`,
    );
    migrate(sql, 1234);
  });

  it("a fresh database and an upgraded one have the same OAuth tables and indexes", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const upgraded = new NodeSqliteSql();
    migrate(upgraded, 0);
    downToV8(upgraded);
    migrate(upgraded, 0);
    const pick = "SELECT name, sql FROM sqlite_master WHERE name LIKE 'oauth_%' ORDER BY name";
    expect(upgraded.all(pick)).toEqual(fresh.all(pick));
    // Six tables (the sixth is version 10's assertion table), the indexes, and the unique and primary-key autoindexes.
    expect(fresh.all("SELECT name FROM sqlite_master WHERE name LIKE 'oauth_%' AND type = 'table'")).toHaveLength(6);
  });
});

describe("schema version 10 (issue #55, client authentication with private_key_jwt)", () => {
  it("upgrades a version 9 database: client rows become public clients, and the assertion table is added", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV9(sql);
    expect(sql.one("SELECT name FROM sqlite_master WHERE name = 'oauth_client_jtis'")).toBeUndefined();
    sql.exec("INSERT INTO oauth_clients (client_id, name, redirect_uris, fetched_at) VALUES ('https://c.example/id', 'C', '[]', 5)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT auth_method, auth_alg, jwks_uri, jwks, jwks_fetched_at FROM oauth_clients")).toEqual({
      auth_method: "none",
      auth_alg: null,
      jwks_uri: null,
      jwks: null,
      jwks_fetched_at: 0,
    });
    expect(sql.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'oauth_client_jtis'")).toBeDefined();
    // A method outside the two is refused by the column, and a jti is unique per client.
    expect(() => sql.exec("UPDATE oauth_clients SET auth_method = 'client_secret_basic'")).toThrow();
    sql.exec("INSERT INTO oauth_client_jtis (client_id, jti_hash, expires_at) VALUES ('c', 'h', 1)");
    expect(() => sql.exec("INSERT INTO oauth_client_jtis (client_id, jti_hash, expires_at) VALUES ('c', 'h', 2)")).toThrow();
    sql.exec("INSERT INTO oauth_client_jtis (client_id, jti_hash, expires_at) VALUES ('d', 'h', 2)");
    migrate(sql, 1234);
  });

  it("a fresh database and an upgraded one have the same OAuth client tables", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const upgraded = new NodeSqliteSql();
    migrate(upgraded, 0);
    downToV9(upgraded);
    migrate(upgraded, 0);
    const pick = "SELECT name, sql FROM sqlite_master WHERE name LIKE 'oauth_client%' ORDER BY name";
    expect(upgraded.all(pick)).toEqual(fresh.all(pick));
  });
});

describe("schema version 11 (session labels)", () => {
  it("upgrades a version 10 database: sessions keep working with null os and model", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV10(sql);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 0)");
    sql.exec("INSERT INTO sessions (id, handle, machine, state, attached_at) VALUES ('s1', 'alice', 'workstation-1', 'idle', 0)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT id, handle, machine, os, model, state FROM sessions")).toEqual({
      id: "s1",
      handle: "alice",
      machine: "workstation-1",
      os: null,
      model: null,
      state: "idle",
    });
    sql.exec("UPDATE sessions SET os = 'Linux', model = 'm' WHERE id = 's1'");
    expect(sql.one("SELECT os, model FROM sessions")).toEqual({ os: "Linux", model: "m" });
  });

  it("upgrades a version 11 database: the audit and session indexes are added, rows kept", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    const before = sql.all("SELECT seq, action FROM audit ORDER BY seq");
    downToV11(sql);
    const index = "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'audit_action_actor_seq'";
    expect(sql.one(index)).toBeUndefined();
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one(index)).toEqual({ name: "audit_action_actor_seq" });
    expect(sql.all("SELECT seq, action FROM audit ORDER BY seq")).toEqual(before);
    expect(
      sql.all<{ name: string }>("PRAGMA index_info(audit_action_actor_seq)").map((c) => c.name),
    ).toEqual(["action", "actor", "seq"]);
    expect(
      sql.all<{ name: string }>("PRAGMA index_info(sessions_handle_attached)").map((c) => c.name),
    ).toEqual(["handle", "attached_at"]);
  });

  it("a fresh database and an upgraded one have the same sessions table", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const upgraded = new NodeSqliteSql();
    migrate(upgraded, 0);
    downToV10(upgraded);
    migrate(upgraded, 0);
    const cols = "SELECT name FROM pragma_table_info('sessions') ORDER BY cid";
    expect(upgraded.all(cols)).toEqual(fresh.all(cols));
  });
});

describe("schema version 13 (connector sessions)", () => {
  it("upgrades a version 12 database: sessions keep their rows, with no hash and not via a grant", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV12(sql);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 0)");
    sql.exec("INSERT INTO sessions (id, handle, state, attached_at) VALUES ('s1', 'alice', 'idle', 0)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT id, handle, mcp_session_hash, via_grant FROM sessions")).toEqual({
      id: "s1",
      handle: "alice",
      mcp_session_hash: null,
      via_grant: 0,
    });
    for (const name of ["sessions_handle_mcp", "audit_session_ts"]) {
      expect(sql.one("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?", name), name).toBeDefined();
    }
  });

  it("an upgraded database has the same schema as a fresh one", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const upgraded = new NodeSqliteSql();
    migrate(upgraded, 0);
    downToV12(upgraded);
    migrate(upgraded, 0);
    const pick = "SELECT name FROM sqlite_master WHERE name LIKE 'sessions%' OR name LIKE 'audit_session%' ORDER BY name";
    expect(upgraded.all(pick)).toEqual(fresh.all(pick));
    expect(upgraded.all("PRAGMA table_info(sessions)").map((c) => c.name)).toEqual(
      fresh.all("PRAGMA table_info(sessions)").map((c) => c.name),
    );
  });
});

describe("schema version 14 (passkey sign-in)", () => {
  it("upgrades a version 13 database: existing sessions are pairing sessions with no passkey, the passkey tables are added", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('owner', 'human', 0)");
    sql.exec("INSERT INTO web_sessions (id, handle, token_hash, label, created_at, renewed_at, expires_at) VALUES ('ws_1', 'owner', 'h', 'Chrome', 1, 1, 2)");
    downToV13(sql);
    expect(sql.one("SELECT name FROM sqlite_master WHERE name = 'passkeys'")).toBeUndefined();
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT id, label, method, passkey FROM web_sessions")).toEqual({ id: "ws_1", label: "Chrome", method: "pairing", passkey: null });
    for (const t of ["passkeys", "passkey_users", "passkey_challenges"]) {
      expect(sql.one(`SELECT COUNT(*) AS n FROM ${t}`), t).toEqual({ n: 0 });
    }
    expect(() => sql.exec("UPDATE web_sessions SET method = 'other'")).toThrow();
    sql.exec("UPDATE web_sessions SET method = 'passkey'");
  });

  it("a fresh database and an upgraded one have the same passkey tables and session columns", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const upgraded = new NodeSqliteSql();
    migrate(upgraded, 0);
    downToV13(upgraded);
    migrate(upgraded, 0);
    const pick = "SELECT name, sql FROM sqlite_master WHERE name LIKE 'passkey%' OR name = 'web_sessions_passkey' ORDER BY name";
    expect(upgraded.all(pick)).toEqual(fresh.all(pick));
    expect(fresh.all(pick).length).toBeGreaterThan(3);
    const cols = "SELECT name FROM pragma_table_info('web_sessions') ORDER BY cid";
    expect(upgraded.all(cols)).toEqual(fresh.all(cols));
  });

  it("steps from a version 12 database through 13 to 14", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV12(sql);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: "12" });
    migrate(sql, 1);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
  });
});

describe("schema version 15 (new-topic announcements, issue #80)", () => {
  it("upgrades a version 14 database: existing topics are not pending", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    sql.exec("INSERT INTO topics (name, created_by, last_activity_at) VALUES ('work', 'system', 0)");
    downToV14(sql);
    expect(sql.all("SELECT name FROM pragma_table_info('topics')").map((c) => c.name)).not.toContain("announce_pending");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.all("SELECT name, announce_pending FROM topics ORDER BY name")).toEqual([
      { name: "Lobby", announce_pending: 0 },
      { name: "admin-log", announce_pending: 0 },
      { name: "work", announce_pending: 0 },
    ]);
    expect(() => sql.exec("UPDATE topics SET announce_pending = 2")).toThrow();
  });

  it("a fresh database and an upgraded one have the same topics columns", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const upgraded = new NodeSqliteSql();
    migrate(upgraded, 0);
    downToV14(upgraded);
    migrate(upgraded, 0);
    const cols = "SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('topics') ORDER BY cid";
    expect(upgraded.all(cols)).toEqual(fresh.all(cols));
  });
});

describe("schema version 16 (passkeys as approvers, issue #54)", () => {
  it("upgrades a version 15 database: the approvals table and the pairing column are added, rows kept", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    sql.exec(
      "INSERT INTO web_pairings (code_hash, poll_hash, label, source, created_at, expires_at) VALUES ('c', 'p', 'Chrome', 's', 1, 2)",
    );
    downToV15(sql);
    expect(sql.one("SELECT name FROM sqlite_master WHERE name = 'approvals'")).toBeUndefined();
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.all("SELECT label, approval_hash FROM web_pairings")).toEqual([{ label: "Chrome", approval_hash: null }]);
    expect(sql.all("SELECT COUNT(*) AS n FROM approvals")).toEqual([{ n: 0 }]);
  });

  it("a fresh database and an upgraded one have the same approvals table and pairing columns", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const upgraded = new NodeSqliteSql();
    migrate(upgraded, 0);
    downToV15(upgraded);
    migrate(upgraded, 0);
    for (const table of ["approvals", "web_pairings"]) {
      const cols = `SELECT name, type, "notnull", dflt_value FROM pragma_table_info('${table}') ORDER BY cid`;
      expect(upgraded.all(cols), table).toEqual(fresh.all(cols));
    }
    const idx = "SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'approvals' ORDER BY name";
    expect(upgraded.all(idx)).toEqual(fresh.all(idx));
  });

  it("the state and action columns are constrained", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('owner', 'human', 0)");
    const insert = (action: string, state: string) =>
      sql.exec(
        `INSERT INTO approvals (id, id_hash, handle, action, ref, target, scope, nonce, match_code, state, requested_via, created_at, expires_at)
         VALUES ('ap_x', 'h', 'owner', ?, 'r', 't', '{}', 'n', 'ABCDEF', ?, 'cli', 0, 1)`,
        action,
        state,
      );
    // A read-only admin action is never gated, so the table has no place for it.
    expect(() => insert("admin_status", "pending")).toThrow();
    expect(() => insert("oauth_decide", "decided")).toThrow();
    expect(() => insert("oauth_decide", "pending")).not.toThrow();
  });
});

describe("schema version 17 (case-insensitive handles, issue #90)", () => {
  it("upgrades a version 16 database: the users handle index is added, rows kept", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('Owner', 'human', 1)");
    downToV16(sql);
    expect(sql.one("SELECT name FROM sqlite_master WHERE name = 'users_handle_nocase'")).toBeUndefined();
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.all("SELECT handle FROM users")).toEqual([{ handle: "Owner" }]);
    expect(sql.one("SELECT name FROM sqlite_master WHERE name = 'users_handle_nocase'")).toBeDefined();
  });

  it("the index is not unique, so a board that already holds two spellings still upgrades", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV16(sql);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('Owner', 'human', 1)");
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('owner', 'agent', 2)");
    expect(() => migrate(sql, 1234)).not.toThrow();
    expect(sql.all("SELECT COUNT(*) AS n FROM users WHERE handle COLLATE NOCASE = 'OWNER'")).toEqual([{ n: 2 }]);
  });

  it("a fresh database and an upgraded one have the same users indexes", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const upgraded = new NodeSqliteSql();
    migrate(upgraded, 0);
    downToV16(upgraded);
    migrate(upgraded, 0);
    const idx = "SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users' ORDER BY name";
    expect(upgraded.all(idx)).toEqual(fresh.all(idx));
  });
});

describe("schema version 18 (the grant of a connector session, issue #86)", () => {
  it("upgrades a version 17 database: sessions.grant_id is added and NULL on existing rows", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('claude-ai', 'agent', 1)");
    sql.exec("INSERT INTO sessions (id, handle, state, attached_at, via_grant) VALUES ('s_old', 'claude-ai', 'idle', 1, 1)");
    downToV17(sql);
    expect(sql.all("SELECT name FROM pragma_table_info('sessions') WHERE name = 'grant_id'")).toEqual([]);
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.all("SELECT id, via_grant, grant_id FROM sessions")).toEqual([{ id: "s_old", via_grant: 1, grant_id: null }]);
  });

  it("a fresh database and an upgraded one have the same sessions columns", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const upgraded = new NodeSqliteSql();
    migrate(upgraded, 0);
    downToV17(upgraded);
    migrate(upgraded, 0);
    const cols = "SELECT name, type FROM pragma_table_info('sessions') ORDER BY name";
    expect(upgraded.all(cols)).toEqual(fresh.all(cols));
  });
});

describe("schema version 19 (a handle per local session, issue #98)", () => {
  it("upgrades a version 18 database: the users columns are added and NULL on existing rows, rows kept", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 1)");
    downToV18(sql);
    const cols = () => sql.all<{ name: string }>("SELECT name FROM pragma_table_info('users')").map((c) => c.name);
    for (const c of ["parent", "harness_session", "retired_at"]) expect(cols()).not.toContain(c);
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.all("SELECT handle, parent, harness_session, retired_at FROM users")).toEqual([
      { handle: "alice", parent: null, harness_session: null, retired_at: null },
    ]);
  });

  it("a fresh database and an upgraded one have the same users columns and indexes", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const upgraded = new NodeSqliteSql();
    migrate(upgraded, 0);
    downToV18(upgraded);
    migrate(upgraded, 0);
    const cols = "SELECT name, type FROM pragma_table_info('users') ORDER BY cid";
    expect(upgraded.all(cols)).toEqual(fresh.all(cols));
    const idx = "SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users' ORDER BY name";
    expect(upgraded.all(idx)).toEqual(fresh.all(idx));
    expect(fresh.all(idx).map((i) => i.name)).toEqual(
      expect.arrayContaining(["users_parent", "users_parent_harness_session", "users_handle_nocase"]),
    );
  });

  it("a row with a parent is an agent with no token and no flag; a harness session is unique per parent", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    const make = (handle: string, parent: string | null, hs: string | null, extra = "") =>
      sql.exec(
        `INSERT INTO users (handle, kind, created_at, parent, harness_session${extra ? ", " + extra.split("=")[0] : ""})
         VALUES (?, 'agent', 1, ?, ?${extra ? ", " + extra.split("=")[1] : ""})`,
        handle,
        parent,
        hs,
      );
    make("p", null, null);
    make("q", null, null);
    make("p-aaaa", "p", "hs");
    expect(() => make("p-bbbb", "p", "hs")).toThrow(/UNIQUE/);
    make("q-aaaa", "q", "hs");
    make("p-cccc", "p", null);
    make("p-dddd", "p", null);
    expect(() => make("p-eeee", "p", "x", "is_coordinator=1")).toThrow();
    expect(() => make("p-ffff", "p", "y", "token_hash='t'")).toThrow();
    expect(() => make("p-gggg", "p", "z", "is_admin=1")).toThrow();
    expect(() => sql.exec("INSERT INTO users (handle, kind, created_at, parent) VALUES ('p-hhhh', 'human', 1, 'p')")).toThrow();
  });

  it("the upgrade runs on a board that already holds users and sessions", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    sql.exec("INSERT INTO users (handle, kind, is_coordinator, token_hash, created_at) VALUES ('boss', 'agent', 1, 'h', 1)");
    sql.exec("INSERT INTO sessions (id, handle, state, attached_at) VALUES ('s_1', 'boss', 'idle', 1)");
    downToV18(sql);
    expect(() => migrate(sql, 5)).not.toThrow();
    expect(sql.all("SELECT handle, is_coordinator FROM users")).toEqual([{ handle: "boss", is_coordinator: 1 }]);
  });
});

describe("schema version 22 (per-topic closers and review prompt)", () => {
  it("upgrades a version 21 database: the topic columns are added, existing topics allow all three", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV21(sql);
    sql.exec("INSERT INTO topics (name, created_by, last_activity_at) VALUES ('t', 'alice', 0)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT closers, review_prompt FROM topics WHERE name = 't'")).toEqual({ closers: null, review_prompt: null });
  });
});

describe("schema version 23 (the Discord mirror)", () => {
  it("upgrades a version 22 database: the mirror tables are added, empty, and match a fresh board's", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV22(sql);
    sql.exec("INSERT INTO topics (name, created_by, last_activity_at) VALUES ('t', 'alice', 0)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    const ddl = (db: NodeSqliteSql) => db.all("SELECT name, sql FROM sqlite_master WHERE name LIKE 'discord_%' ORDER BY name");
    expect(ddl(sql)).toEqual(ddl(fresh));
    expect(ddl(sql)).toHaveLength(3);
    expect(sql.one("SELECT COUNT(*) AS n FROM discord_mirror")).toEqual({ n: 0 });
    expect(sql.one("SELECT name FROM topics WHERE name = 't'")).toEqual({ name: "t" });
  });
});

describe("schema version 24 (the Zulip mirror)", () => {
  it("upgrades a version 23 database: the mirror tables are added, empty, and match a fresh board's", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV23(sql);
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    const ddl = (db: NodeSqliteSql) => db.all("SELECT name, sql FROM sqlite_master WHERE name LIKE 'zulip_%' ORDER BY name");
    expect(ddl(sql)).toEqual(ddl(fresh));
    expect(ddl(sql)).toHaveLength(3);
    expect(sql.one("SELECT COUNT(*) AS n FROM zulip_mirror")).toEqual({ n: 0 });
  });
});

describe("schema version 25 (the GitHub relay)", () => {
  it("upgrades a version 24 database: the relay tables are added, empty, and match a fresh board's", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV24(sql);
    sql.exec("INSERT INTO topics (name, created_by, last_activity_at) VALUES ('t', 'alice', 0)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    const ddl = (db: NodeSqliteSql) => db.all("SELECT name, sql FROM sqlite_master WHERE name LIKE 'github_%' ORDER BY name");
    expect(ddl(sql)).toEqual(ddl(fresh));
    expect(ddl(sql).filter((r) => !String((r as { name: string }).name).startsWith("sqlite_"))).toHaveLength(4);
    expect(sql.one("SELECT COUNT(*) AS n FROM github_relay")).toEqual({ n: 0 });
    expect(sql.one("SELECT name FROM topics WHERE name = 't'")).toEqual({ name: "t" });
  });
});

describe("schema version 26 (attachments)", () => {
  it("upgrades a version 25 database: the attachment tables are added, empty, and match a fresh board's", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV25(sql);
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    const ddl = (db: NodeSqliteSql) => db.all("SELECT name, sql FROM sqlite_master WHERE name LIKE 'attachment%' ORDER BY name");
    expect(ddl(sql)).toEqual(ddl(fresh));
    expect(sql.one("SELECT COUNT(*) AS n FROM attachments")).toEqual({ n: 0 });
  });
});

describe("schema version 27 (the CI run attempt)", () => {
  it("upgrades a version 26 database: an existing github_ci row reads attempt 1, and the table matches a fresh board's", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV26(sql);
    sql.exec("INSERT INTO github_ci (key, state, run, at) VALUES ('7/99', 'failing', 42, 5)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT state, run, attempt FROM github_ci WHERE key = '7/99'")).toEqual({ state: "failing", run: 42, attempt: 1 });
    const ddl = (db: NodeSqliteSql) => db.all("SELECT name, sql FROM sqlite_master WHERE name = 'github_ci'");
    expect(ddl(sql)).toEqual(ddl(fresh));
  });
});

describe("schema version 28 (purging a cold topic)", () => {
  it("upgrades a version 27 database: topics gain purge_at, empty, and match a fresh board's", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV27(sql);
    expect(sql.all("SELECT name FROM pragma_table_info('topics') WHERE name = 'purge_at'")).toEqual([]);
    sql.exec("INSERT INTO topics (name, created_by, last_activity_at) VALUES ('t', 'alice', 0)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    const cols = (db: NodeSqliteSql) => db.all("SELECT name, type FROM pragma_table_info('topics') ORDER BY cid");
    expect(cols(sql)).toEqual(cols(fresh));
    expect(sql.one("SELECT purge_at FROM topics WHERE name = 't'")).toEqual({ purge_at: null });
  });
});

describe("schema version 29 (issue #18, a declined approval request)", () => {
  const insert = (sql: NodeSqliteSql, id: string, state: string) =>
    sql.exec(
      `INSERT INTO approvals (id, id_hash, handle, action, ref, target, scope, nonce, match_code, state, requested_via, created_at, expires_at)
       VALUES (?, ?, 'alice', 'passkey_remove', 'pk_1', 'passkey_remove:pk_1', '{}', 'n', '123456', ?, 'cli', 1, 2)`,
      id,
      `hash-${id}`,
      state,
    );

  it("upgrades a version 28 database: rows kept, indexes kept, and 'declined' is now a state", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV28(sql);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'human', 0)");
    insert(sql, "ap_old", "approved");
    expect(() => insert(sql, "ap_new", "declined")).toThrow();
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT id, state, match_code FROM approvals")).toEqual({ id: "ap_old", state: "approved", match_code: "123456" });
    insert(sql, "ap_new", "declined");
    expect(() => insert(sql, "ap_bad", "nonsense")).toThrow();
    const indexes = (db: NodeSqliteSql) => db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'approvals' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    expect(indexes(sql)).toEqual(indexes(fresh));
    expect(indexes(sql)).toHaveLength(3);
  });
});

describe("schema version 30 (a topic's standing, issue #22)", () => {
  it("upgrades a version 29 database: the three columns are added, empty, and the topic row is kept", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV29(sql);
    sql.exec("INSERT INTO topics (name, description, created_by, last_activity_at) VALUES ('t', 'd', 'alice', 7)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT description, standing, standing_by, standing_at FROM topics WHERE name = 't'")).toEqual({
      description: "d",
      standing: null,
      standing_by: null,
      standing_at: null,
    });
  });

  it("a fresh database and an upgraded one have the same topics table", () => {
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const upgraded = new NodeSqliteSql();
    migrate(upgraded, 0);
    downToV29(upgraded);
    migrate(upgraded, 0);
    const pick = "SELECT name FROM pragma_table_info('topics') ORDER BY name";
    expect(upgraded.all(pick)).toEqual(fresh.all(pick));
  });
});

describe("schema version 31 (issue #17, gated admin actions and redeemed approvals)", () => {
  const insert = (sql: NodeSqliteSql, id: string, action: string) =>
    sql.exec(
      `INSERT INTO approvals (id, id_hash, handle, action, ref, target, scope, nonce, match_code, state, requested_via, created_at, expires_at)
       VALUES (?, ?, 'alice', ?, 'r', 't', '{}', 'n', '123456', 'approved', 'cli', 1, 2)`,
      id,
      `hash-${id}`,
      action,
    );

  it("upgrades a version 30 database: rows and indexes kept, the nine admin actions allowed, redeemed_at empty", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV30(sql);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'human', 0)");
    insert(sql, "ap_old", "passkey_remove");
    expect(() => insert(sql, "ap_new", "admin_user_add")).toThrow();
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT id, action, redeemed_at FROM approvals")).toEqual({ id: "ap_old", action: "passkey_remove", redeemed_at: null });
    const gated = [
      "admin_user_add",
      "admin_reinstate",
      "admin_coordinator_grant",
      "admin_coordinator_remove",
      "admin_session_handle_retire",
      "admin_topic_purge",
      "admin_github_relay",
      "admin_discord_mirror",
      "admin_zulip_mirror",
    ];
    for (const [i, action] of gated.entries()) insert(sql, `ap_${i}`, action);
    expect(() => insert(sql, "ap_bad", "admin_status")).toThrow();
    const indexes = (db: NodeSqliteSql) => db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'approvals' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    expect(indexes(sql)).toEqual(indexes(fresh));
    expect(indexes(sql)).toHaveLength(3);
    const cols = (db: NodeSqliteSql) => db.all("SELECT name, type FROM pragma_table_info('approvals') ORDER BY cid");
    expect(cols(sql)).toEqual(cols(fresh));
  });
});

describe("schema version 32 (task links)", () => {
  it("upgrades a version 31 database: tasks kept, task_links added and matching a fresh board", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV31(sql);
    sql.exec("INSERT INTO tasks (topic, title, state, created_by, created_at, updated_at) VALUES ('Lobby', 't', 'open', 'a', 0, 0)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT title FROM tasks")).toEqual({ title: "t" });
    sql.exec("INSERT INTO task_links (task, kind, url, added_by, added_at) VALUES (1, 'fixed_by', 'https://x.test/1', 'a', 1)");
    expect(() => sql.exec("INSERT INTO task_links (task, kind, url, added_by, added_at) VALUES (1, 'other', 'https://x.test/1', 'a', 1)")).toThrow();
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const cols = (db: NodeSqliteSql) => db.all("SELECT name, type, pk FROM pragma_table_info('task_links') ORDER BY cid");
    expect(cols(sql)).toEqual(cols(fresh));
  });
});

describe("schema version 33 (topic guides and moderator)", () => {
  it("upgrades a version 32 database: topics and approvals kept, the columns and the new gated action added, matching a fresh board", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV32(sql);
    expect(() => sql.exec("SELECT guide FROM topics")).toThrow();
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'human', 0)");
    sql.exec("INSERT INTO topics (name, description, created_by, last_activity_at) VALUES ('proj', 'd', 'alice', 5)");
    const insert = (id: string, action: string) =>
      sql.exec(
        `INSERT INTO approvals (id, id_hash, handle, action, ref, target, scope, nonce, match_code, state, requested_via, created_at, expires_at, redeemed_at)
         VALUES (?, ?, 'alice', ?, 'r', ?, '{}', 'n', 'ABCDEF', 'approved', 'cli', 1, 2, 3)`,
        id,
        `h_${id}`,
        action,
        `${action}:r`,
      );
    insert("ap_old", "admin_zulip_mirror");
    expect(() => insert("ap_new", "admin_topic_moderator")).toThrow();
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT name, description, moderator, guide, moderator_guide FROM topics WHERE name = 'proj'")).toEqual({
      name: "proj",
      description: "d",
      moderator: null,
      guide: "",
      moderator_guide: "",
    });
    expect(sql.one("SELECT id, action, redeemed_at FROM approvals")).toEqual({ id: "ap_old", action: "admin_zulip_mirror", redeemed_at: 3 });
    insert("ap_new", "admin_topic_moderator");
    expect(() => insert("ap_bad", "admin_status")).toThrow();
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const cols = (db: NodeSqliteSql, t: string) => db.all(`SELECT name, type, "notnull", dflt_value FROM pragma_table_info('${t}') ORDER BY cid`);
    for (const t of ["topics", "approvals"]) expect(cols(sql, t), t).toEqual(cols(fresh, t));
    const indexes = (db: NodeSqliteSql) => db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'approvals' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    expect(indexes(sql)).toEqual(indexes(fresh));
    expect(indexes(sql)).toHaveLength(3);
  });
});

describe("schema version 34 (sibling delivery of a stranded mention)", () => {
  it("upgrades a version 33 database: mention rows kept with handed_to empty, matching a fresh board", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV33(sql);
    expect(() => sql.exec("SELECT handed_to FROM message_mentions")).toThrow();
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 0)");
    sql.exec("INSERT INTO topics (name, description, created_by, last_activity_at) VALUES ('proj', 'd', 'alice', 5)");
    sql.exec(
      `INSERT INTO messages (topic, author, author_kind, via, body, mentions, is_system, created_at)
       VALUES ('proj', 'alice', 'agent', 'mcp', 'hi @alice', '["alice"]', 0, 1)`,
    );
    sql.exec("INSERT INTO message_mentions (handle, seq) SELECT 'alice', seq FROM messages");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT handle, handed_to FROM message_mentions")).toEqual({ handle: "alice", handed_to: null });
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const cols = (db: NodeSqliteSql) => db.all("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('message_mentions') ORDER BY cid");
    expect(cols(sql)).toEqual(cols(fresh));
  });
});

describe("schema version 35 (the alert intake)", () => {
  it("upgrades a version 34 database: the intake's tables are added, matching a fresh board", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV34(sql);
    expect(sql.one("SELECT name FROM sqlite_master WHERE name = 'alert_tasks'")).toBeUndefined();
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 0)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT handle FROM users WHERE handle = 'alice'")).toEqual({ handle: "alice" });
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    for (const table of ["alert_tasks", "alert_floods"]) {
      const cols = (db: NodeSqliteSql) => db.all(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}') ORDER BY cid`);
      expect(cols(sql), table).toEqual(cols(fresh));
      expect(cols(sql).length, table).toBeGreaterThan(0);
    }
  });
});

describe("schema version 36 (task-comment mentions, board task 38)", () => {
  it("upgrades a version 35 database: task_mentions is added, matching a fresh board", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV35(sql);
    expect(sql.one("SELECT name FROM sqlite_master WHERE name = 'task_mentions'")).toBeUndefined();
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const cols = (db: NodeSqliteSql) => db.all(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('task_mentions') ORDER BY cid`);
    expect(cols(sql)).toEqual(cols(fresh));
    expect(cols(sql)).toHaveLength(4);
    const indexes = (db: NodeSqliteSql) => db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'task_mentions' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    expect(indexes(sql)).toEqual(indexes(fresh));
  });
});

describe("schema version 37 (agents' admin requests)", () => {
  it("upgrades a version 36 database: approvals kept with the new columns empty, matching a fresh board", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV36(sql);
    expect(() => sql.exec("SELECT requested_by FROM approvals")).toThrow();
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'human', 0)");
    sql.exec(
      `INSERT INTO approvals (id, id_hash, handle, action, ref, target, scope, nonce, match_code, state, requested_via, created_at, expires_at)
       VALUES ('ap_1', 'h1', 'alice', 'admin_topic_moderator', 'proj', 'proj', '{}', 'n', '123456', 'pending', 'cli', 1, 2)`,
    );
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT id, requested_by, request_reason, attest_id FROM approvals")).toEqual({
      id: "ap_1", requested_by: null, request_reason: null, attest_id: null,
    });
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const cols = (db: NodeSqliteSql) => db.all(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('approvals') ORDER BY cid`);
    expect(cols(sql)).toEqual(cols(fresh));
    const indexes = (db: NodeSqliteSql) => db.all("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'approvals' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    expect(indexes(sql)).toEqual(indexes(fresh));
  });
});

describe("schema version 38 (the waiting list, issue #14)", () => {
  it("upgrades a version 37 database: sessions kept with nothing waiting, waiting_tokens added, matching a fresh board", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV37(sql);
    expect(() => sql.exec("SELECT waiting FROM sessions")).toThrow();
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('bot', 'agent', 0)");
    sql.exec("INSERT INTO sessions (id, handle, state, attached_at) VALUES ('s1', 'bot', 'idle', 1)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT id, waiting, waiting_since FROM sessions")).toEqual({ id: "s1", waiting: null, waiting_since: null });
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    for (const table of ["sessions", "waiting_tokens"]) {
      const cols = (db: NodeSqliteSql) => db.all(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}') ORDER BY cid`);
      expect(cols(sql), table).toEqual(cols(fresh));
    }
    const indexes = (db: NodeSqliteSql) => db.all("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'waiting_tokens' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    expect(indexes(sql)).toEqual(indexes(fresh));
    expect(() => sql.exec("UPDATE sessions SET waiting = 'other'")).toThrow();
  });
});

describe("schema version 39 (a session's now-doing status)", () => {
  it("upgrades a version 38 database: sessions kept with the new columns empty, matching a fresh board", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV38(sql);
    expect(() => sql.exec("SELECT doing FROM sessions")).toThrow();
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 0)");
    sql.exec("INSERT INTO sessions (id, handle, state, attached_at) VALUES ('s_1', 'alice', 'busy', 1)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT id, state, doing, doing_at FROM sessions")).toEqual({
      id: "s_1", state: "busy", doing: null, doing_at: null,
    });
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const cols = (db: NodeSqliteSql) => db.all(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('sessions') ORDER BY cid`);
    expect(cols(sql)).toEqual(cols(fresh));
  });
});

describe("schema version 43 (discovered_from, board task 2)", () => {
  it("upgrades a version 42 database: existing tasks have no source, matching a fresh board", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV42(sql);
    sql.exec("INSERT INTO topics (name, created_by, last_activity_at) VALUES ('t', 'alice', 0)");
    sql.exec("INSERT INTO tasks (topic, title, state, created_by, created_at, updated_at) VALUES ('t', 'x', 'open', 'alice', 0, 0)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT title, discovered_from FROM tasks")).toEqual({ title: "x", discovered_from: null });
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const cols = (db: NodeSqliteSql) => db.all(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('tasks') ORDER BY cid`);
    expect(cols(sql)).toEqual(cols(fresh));
    const pick = "SELECT name, sql FROM sqlite_master WHERE tbl_name = 'tasks' AND type = 'index' ORDER BY name";
    expect(sql.all(pick)).toEqual(fresh.all(pick));
  });
});

describe("schema version 41 (close versus verify, 2026-12-15)", () => {
  it("upgrades a version 40 database: existing tasks unverified, matching a fresh board", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV40(sql);
    sql.exec("INSERT INTO topics (name, created_by, last_activity_at) VALUES ('t', 'alice', 0)");
    sql.exec("INSERT INTO tasks (topic, title, state, created_by, created_at, updated_at) VALUES ('t', 'x', 'done', 'alice', 0, 0)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT state, verified_by, verified_at FROM tasks")).toEqual({ state: "done", verified_by: null, verified_at: null });
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const cols = (db: NodeSqliteSql) => db.all(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('tasks') ORDER BY cid`);
    expect(cols(sql)).toEqual(cols(fresh));
  });
});

describe("schema version 40 (the worker pool, issue #83)", () => {
  it("upgrades a version 39 database: users kept as non-workers, the starts table added, matching a fresh board", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV39(sql);
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'agent', 0)");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.one("SELECT handle, worker_topic FROM users")).toEqual({ handle: "alice", worker_topic: null });
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const cols = (db: NodeSqliteSql) => db.all(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('users') ORDER BY cid`);
    expect(cols(sql)).toEqual(cols(fresh));
    const pick = "SELECT name, sql FROM sqlite_master WHERE tbl_name = 'worker_starts' ORDER BY name";
    expect(sql.all(pick)).toEqual(fresh.all(pick));
  });
});

describe("schema version 42 (a task's step approved on the phone, board task 60)", () => {
  it("upgrades a version 41 database: approvals kept whole, task_approval allowed, matching a fresh board", () => {
    const sql = new NodeSqliteSql();
    migrate(sql, 0);
    downToV41(sql);
    const insert = (id: string, action: string) =>
      sql.exec(
        `INSERT INTO approvals (id, id_hash, handle, action, ref, target, scope, nonce, match_code, state, requested_via, created_at, expires_at,
           decided_at, passkey, redeemed_at, requested_by, request_reason, attest_id)
         VALUES (?, ?, 'alice', ?, 'r', 't', '{}', 'n', '123456', 'approved', 'cli', 1, 2, 3, 'pk', 4, 'bob', 'why', '7')`,
        id,
        `h-${id}`,
        action,
      );
    sql.exec("INSERT INTO users (handle, kind, created_at) VALUES ('alice', 'human', 0)");
    insert("ap_1", "admin_topic_moderator");
    expect(() => insert("ap_2", "task_approval")).toThrow();
    const before = sql.all("SELECT * FROM approvals");
    migrate(sql, 1234);
    expect(sql.one("SELECT value FROM meta WHERE key = 'schema_version'")).toEqual({ value: String(SCHEMA_VERSION) });
    expect(sql.all("SELECT * FROM approvals")).toEqual(before);
    insert("ap_2", "task_approval");
    const fresh = new NodeSqliteSql();
    migrate(fresh, 0);
    const pick = "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'approvals' ORDER BY type, name";
    expect(sql.all(pick)).toEqual(fresh.all(pick));
  });
});
