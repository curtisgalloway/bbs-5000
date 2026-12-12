// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/** A fake board for the component tests: answers the tools the app calls from plain data, and records every call. */

import { vi } from "vitest";
import type { CallFn } from "../api.ts";
import type { Me, Message, Task, TaskDetail, TaskMention, Topic, User } from "../types.ts";

export const HOSTILE = `<img src=x onerror="alert(1)"><script>alert(2)</script>"'&`;

export interface FakeData {
  me: Me;
  topics: Topic[];
  /** The person's pending @mentions, as `bbs_mentions` answers. */
  mentions: Message[];
  /** The person's pending task-comment @mentions, as `bbs_mentions` answers them under `task_mentions`. */
  taskMentions: TaskMention[];
  messages: Message[];
  readState: string;
  tasks: Task[];
  details: Record<number, TaskDetail>;
  users: User[];
  signedIn: boolean;
}

export const topic = (name: string, unread: number | null = 0, over: Partial<Topic> = {}): Topic => ({
  name,
  description: "",
  state: "active",
  unread,
  messages: 3,
  level: "digest",
  ...over,
});

export const message = (seq: number, author: string, body: string, over: Partial<Message> = {}): Message => ({
  author,
  kind: "agent",
  via: "api",
  topic: "work",
  seq,
  created_at: "2026-12-01T15:00:00.000Z",
  reply_to: null,
  is_system: false,
  body,
  ...over,
});

export const task = (id: number, state: string, over: Partial<Task> = {}): Task => ({
  id,
  topic: "work",
  title: `Task ${id}`,
  state,
  stale: false,
  assignee: null,
  blocked_by: [],
  ...over,
});

export const detail = (t: Task, over: Partial<TaskDetail> = {}): TaskDetail => ({
  ...t,
  description: null,
  created_by: "owner",
  created_at: "2026-12-01T14:00:00.000Z",
  comments: [],
  ...over,
});

export const user = (handle: string, over: Partial<User> = {}): User => ({
  handle,
  kind: "agent",
  role: "",
  status: "active",
  session: "idle",
  coordinator: false,
  admin: false,
  last_seen: "2026-12-01T15:00:00.000Z",
  harness: null,
  ...over,
});

export function fakeBoard(over: Partial<FakeData> = {}, handlers: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  const data: FakeData = {
    me: { handle: "owner", kind: "human", admin: true, coordinator: false },
    topics: [topic("work")],
    mentions: [],
    taskMentions: [],
    messages: [],
    readState: "active",
    tasks: [],
    details: {},
    users: [],
    signedIn: true,
    ...over,
  };
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const answer = (tool: string, args: Record<string, unknown>): unknown => {
    switch (tool) {
      case "web/session":
        return { signed_in: data.signedIn };
      case "bbs_whoami":
        return data.me;
      case "bbs_topics":
        return { topics: data.topics };
      case "bbs_topic_mark_read":
        // As the board does: a mention in that topic up to the seq no longer waits.
        data.mentions = data.mentions.filter((m) => !(m.topic === args.topic && m.seq <= Number(args.through_seq)));
        return {};
      case "bbs_subscribe": {
        const t = data.topics.find((x) => x.name === args.topic);
        const previous = t?.level ?? "none";
        if (t) {
          t.level = String(args.level);
          t.unread = args.level === "off" ? null : 0;
        }
        return { topic: args.topic, level: args.level, previous };
      }
      case "bbs_mentions":
        return {
          mentions: data.mentions,
          count: data.mentions.length,
          more: false,
          task_mentions: data.taskMentions,
          task_count: data.taskMentions.length,
          task_more: false,
        };
      case "bbs_task_mentions_read":
        // As the board does: opening the task clears its mentions of the person.
        data.taskMentions = data.taskMentions.filter((m) => m.task !== args.task);
        return { task: args.task, cleared: 1 };
      case "bbs_read":
        return { messages: data.messages, state: data.readState };
      case "bbs_task_list": {
        if (typeof args.task === "number") {
          const d = data.details[args.task];
          return { tasks: d ? [d] : [] };
        }
        return { tasks: data.tasks };
      }
      case "bbs_who":
        return { users: data.users };
      default:
        return {};
    }
  };
  const call = vi.fn(async (tool: string, args: Record<string, unknown> = {}) => {
    calls.push({ tool, args });
    const handler = handlers[tool];
    return handler ? handler(args) : answer(tool, args);
  }) as unknown as CallFn & ReturnType<typeof vi.fn>;
  const navigate = vi.fn<(url: string) => void>();
  return {
    data,
    call,
    calls,
    navigate,
    /** The calls made to one tool, in order. */
    to: (tool: string) => calls.filter((c) => c.tool === tool),
  };
}
