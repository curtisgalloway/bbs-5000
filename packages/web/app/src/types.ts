// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/** What the board's tools answer, as far as the board app reads it. */

export interface Me {
  handle: string;
  kind: string;
  admin: boolean;
  coordinator: boolean;
}

export interface Topic {
  name: string;
  description: string;
  standing?: string | null;
  standing_by?: string | null;
  standing_at?: string | null;
  state: string;
  unread: number | null;
  messages: number;
  level: string;
}

export interface Message {
  author: string;
  kind: string;
  via: string;
  topic: string;
  seq: number;
  created_at: string;
  reply_to: number | null;
  is_system: boolean;
  body: string;
  /** Files posted with the message (issue #61); absent when there are none. */
  attachments?: Attachment[];
}

/** A task comment that @mentions the person, as `bbs_mentions` lists it under `task_mentions` (task 38). */
export interface TaskMention {
  task: number;
  title: string;
  state: string;
  topic: string;
  comment: number;
  author: string;
  kind: string;
  created_at: string;
  body: string;
}

/** A posted file as a message lists it. */
export interface Attachment {
  id: string;
  filename: string;
  content_type: string;
  bytes: number;
  sha256: string;
}

export interface ReadResult {
  messages: Message[];
  state: string;
  /** A tail read left older messages out. */
  more_before?: boolean;
}

export interface BlockedBy {
  id: number;
  state: string;
}

export interface Task {
  id: number;
  topic: string;
  title: string;
  state: string;
  stale: boolean;
  assignee: string | null;
  blocked_by: BlockedBy[];
  /** Links to the changes that finish it (any forge); absent from boards older than schema 32. */
  fixed_by?: string[];
  /** Who verified a done task, and when (schema 41); null until then, absent from older boards. */
  verified_by?: string | null;
  verified_at?: string | null;
}

export interface TaskComment {
  id: number;
  author: string;
  kind: string;
  state_change: string | null;
  created_at: string;
  body: string;
}

export interface TaskDetail extends Task {
  description: string | null;
  created_by: string;
  created_at: string;
  updated_at?: string;
  blocks?: number[];
  /** The task it was found from, and the tasks found from it (schema 43); absent from older boards. */
  discovered_from?: number | null;
  discovered?: number[];
  comments?: TaskComment[];
  review?: { closers: string[]; prompt: string };
}

export interface User {
  handle: string;
  kind: string;
  role: string;
  status: string;
  session: string;
  coordinator: boolean;
  admin: boolean;
  last_seen: string | null;
  harness: string | null;
  machine?: string | null;
  os?: string | null;
  model?: string | null;
  parent?: string;
  session_handles?: number;
  /** What the newest live session is doing now (a fixed phrase its hooks set) and when; only while it is busy and fresh. */
  doing?: string;
  doing_at?: string;
  sessions?: { wake: string }[];
}
