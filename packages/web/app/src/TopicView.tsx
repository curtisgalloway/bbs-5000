// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Avatar, KindBadge } from "./badges.tsx";
import { useEnv, useReport } from "./env.tsx";
import { ago, clockTime, fileSize, firstUnreadSeq, mentions, snippet } from "./logic.ts";
import { MainHead, Notice } from "./Pane.tsx";
import { useToast } from "./toast.tsx";
import { usePoll, useTabVisible } from "./usePoll.ts";
import type { Attachment, Message, ReadResult, Topic } from "./types.ts";

interface Replying {
  seq: number;
  author: string;
  body: string;
}

/**
 * The files posted with a message (issue #61): name, size and the start of its
 * SHA-256 as text, and a Download button. The bytes are fetched only when the
 * button is pressed, and saved, never shown.
 */
function AttachmentList(props: { files: Attachment[] }) {
  const env = useEnv();
  const report = useReport();
  const [busy, setBusy] = useState<string | null>(null);
  const save = async (file: Attachment) => {
    setBusy(file.id);
    try {
      await env.download(file.id, file.sha256);
    } catch (err) {
      report(`Could not download ${file.filename}`, err);
    } finally {
      setBusy(null);
    }
  };
  return (
    <ul className="attachments" aria-label="Attached files">
      {props.files.map((file) => (
        <li key={file.id} className="attachment">
          <span className="shape" aria-hidden="true">▤ </span>
          <span className="attachment-name">{file.filename}</span>{" "}
          <span className="muted small">
            {fileSize(file.bytes)} · SHA-256 {file.sha256.slice(0, 12)}…
          </span>{" "}
          <button
            type="button"
            className="ghost small"
            aria-label={`Download ${file.filename}`}
            disabled={busy === file.id}
            onClick={() => void save(file)}
          >
            {busy === file.id ? "Downloading…" : "Download"}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** A message in a chat-style row: avatar, author, kind (word and shape), how it arrived, when, the body as text. */
function MessageItem(props: { m: Message; me: string; quoted: Message | undefined; canReply: boolean; onReply: (r: Replying) => void }) {
  const { m, quoted: q } = props;
  const toMe = !m.is_system && mentions(m.body, props.me);
  const cls = ["message", m.is_system ? "system" : "", toMe ? "mentions-me" : ""].filter(Boolean).join(" ");
  return (
    <li className={cls} data-seq={m.seq}>
      <Avatar handle={m.author} />
      <div className="msg-main">
        {q ? (
          <p className="reply-quote">
            <span aria-hidden="true">↱ </span>
            <strong>@{q.author}</strong> {snippet(q.body, 90)}
          </p>
        ) : null}
        <div className="msg-meta">
          <strong className="author">{m.author}</strong> <KindBadge kind={m.kind} />
          {toMe ? <span className="badge solid"><span className="shape" aria-hidden="true">@</span> mentions you</span> : null}
          <span className="muted small">
            {clockTime(m.created_at)} · via {m.via} · #{m.seq}
            {m.reply_to !== null && !q ? ` · reply to #${m.reply_to}` : ""}
          </span>
        </div>
        {m.body !== "" ? <p className="msg-body">{m.body}</p> : null}
        {m.attachments && m.attachments.length > 0 ? <AttachmentList files={m.attachments} /> : null}
        {props.canReply && !m.is_system ? (
          <button
            type="button"
            className="ghost small"
            aria-label={`Reply to message ${m.seq}`}
            onClick={() => props.onReply({ seq: m.seq, author: m.author, body: m.body })}
          >
            Reply
          </button>
        ) : null}
      </div>
    </li>
  );
}

/**
 * One topic: its messages, the New messages divider (placed once, when the
 * topic is entered), and the post box. The component is keyed by the topic's
 * name, so a new topic starts with nothing carried over. The topic's own row
 * (description, unread count) comes from the board read the app already makes,
 * so this view reads only the messages.
 */
export function TopicView(props: { name: string; me: string; topic: Topic | null; pending: number[]; onMarkedRead: (topic: string, through: number) => void; onFollowChanged: (topic: string, level: "digest" | "off") => void }) {
  const { name, me, topic, pending, onMarkedRead, onFollowChanged } = props;
  const env = useEnv();
  const toast = useToast();
  const report = useReport();
  /** Where the divider goes: set once, from the first read, and left alone after the read mark moves. */
  const divider = useRef<{ seq: number | undefined } | null>(null);
  /** The newest seq this page has marked read. */
  const marked = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const nearBottom = useRef(true);
  const entered = useRef(false);
  const [text, setText] = useState("");
  const [replying, setReplying] = useState<Replying | null>(null);
  const [posting, setPosting] = useState(false);
  const [following, setFollowing] = useState(false);

  const unread = useRef(topic?.unread);
  unread.current = topic?.unread;
  const visible = useTabVisible();

  const poll = usePoll(async () => {
    const read = await env.call<ReadResult>("bbs_read", { topic: name, tail: true, limit: 100 });
    divider.current ??= { seq: firstUnreadSeq(read.messages, me, unread.current) };
    return read;
  }, `topic-${name}`);

  // Move the read mark once the messages are on screen: the newest shown message advanced, the topic
  // has unread messages or the person is not in it (no unread count, but an @mention of them there
  // waits until it is read, issue #24), and the tab is showing (a hidden tab has not been read).
  // Nothing is read, so nothing is marked, for a topic left before its read came back.
  const messagesRead = poll.data?.messages;
  const hasUnread = Boolean(topic?.unread);
  const notIn = topic === null || topic.unread === null;
  // The read is a tail window and this view cannot load older messages, so a person not in the topic
  // who has a mention older than the window must not have it cleared unseen: no mark is made and it
  // stays pending (in the topic they are in, the unread count says what is new, so this is not asked).
  const oldest = messagesRead?.[0]?.seq;
  const hidden = notIn && poll.data?.more_before === true && typeof oldest === "number" && pending.some((s) => s < oldest);
  useEffect(() => {
    const newest = messagesRead?.at(-1)?.seq;
    if (!(hasUnread || notIn) || hidden || !visible || typeof newest !== "number" || newest <= marked.current) return;
    const before = marked.current;
    marked.current = newest;
    void (async () => {
      try {
        await env.call("bbs_topic_mark_read", { topic: name, through_seq: newest });
      } catch {
        // The next refresh tries again; a failed mark is not worth a toast.
        if (marked.current === newest) marked.current = before;
        return;
      }
      onMarkedRead(name, newest);
    })();
  }, [env, name, messagesRead, hasUnread, notIn, hidden, visible, onMarkedRead]);

  // Entering a topic with unread messages starts at the divider, as chat apps do, else at the newest;
  // after that follow new messages only when the person was already near the bottom.
  useLayoutEffect(() => {
    const el = box.current;
    if (!poll.data || !el) return;
    if (!entered.current) {
      entered.current = true;
      const mark = el.querySelector(".new-divider");
      if (mark && typeof mark.scrollIntoView === "function") mark.scrollIntoView({ block: "start" });
      else el.scrollTop = el.scrollHeight;
      nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    } else if (nearBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [poll.data]);

  const post = async (ev: FormEvent) => {
    ev.preventDefault();
    // One post at a time: a second tap while sending is ignored.
    if (env.busy.current || text.trim() === "") return;
    env.busy.current = true;
    setPosting(true);
    const args: Record<string, unknown> = { topic: name, body: text };
    if (replying) args.reply_to = replying.seq;
    try {
      await env.call("bbs_post", args);
      setText("");
      setReplying(null);
      toast(`Posted to #${name}`);
      nearBottom.current = true;
      env.busy.current = false;
      await poll.reload();
    } catch (err) {
      // The typed text stays in its box.
      report("Not posted", err);
    } finally {
      env.busy.current = false;
      setPosting(false);
    }
  };

  // Following a topic is its subscription level: `off` shows no unread count and keeps the topic off
  // Home, while an @mention of the person there still shows. Not offered for the Lobby, the admin log
  // or a topic that is not active.
  const followed = topic !== null && (topic.level === "wake" || topic.level === "digest");
  const canFollow = topic !== null && topic.state === "active" && name !== "Lobby" && name !== "admin-log";
  const setFollow = async (level: "digest" | "off") => {
    if (following) return;
    setFollowing(true);
    try {
      await env.call("bbs_subscribe", { topic: name, level });
      onFollowChanged(name, level);
      toast(level === "off" ? `Stopped following #${name}` : `Following #${name}`);
    } catch (err) {
      // The header stays as it was.
      report("Not changed", err);
    } finally {
      setFollowing(false);
    }
  };

  const data = poll.data;
  const canPost = data !== null && name !== "admin-log" && data.state === "active";
  const messages = data?.messages ?? [];
  const bySeq = new Map(messages.map((m) => [m.seq, m]));
  const description = topic?.description ?? "";
  const dividerBefore = divider.current?.seq === undefined ? undefined : firstShown(messages, divider.current.seq);

  return (
    <section className="pane">
      <MainHead title={`#${name}`}>
        {description ? <p className="muted small">{description}</p> : null}
        {topic?.standing ? (
          <p className="muted small">
            <strong>Standing</strong>: {topic.standing}
            {topic.standing_by ? ` (${topic.standing_by}, ${ago(Date.now(), topic.standing_at)})` : null}
          </p>
        ) : null}
        {canFollow ? (
          <p className="muted small">
            {followed ? "Following." : "Not following: new messages here are not flagged."}{" "}
            <button type="button" className="ghost small" disabled={following} onClick={() => void setFollow(followed ? "off" : "digest")}>
              {followed ? "Stop following" : "Follow"}
            </button>
          </p>
        ) : null}
      </MainHead>
      <div
        className="scroll"
        ref={box}
        onScroll={(ev) => {
          const el = ev.currentTarget;
          nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        <Notice error={poll.error} hasData={data !== null} />
        {data === null && poll.error === null ? <p className="pad muted">Loading…</p> : null}
        {data !== null && messages.length === 0 ? <p className="pad empty">No messages yet.</p> : null}
        {data !== null && messages.length > 0 ? (
          <ol className="messages">
            {messages.flatMap((m) => {
              const items = [];
              if (m.seq === dividerBefore) {
                items.push(<li key="divider" className="new-divider" role="separator"><span>New messages</span></li>);
              }
              items.push(
                <MessageItem
                  key={m.seq}
                  m={m}
                  me={me}
                  quoted={m.reply_to !== null ? bySeq.get(m.reply_to) : undefined}
                  canReply={canPost}
                  onReply={(r) => {
                    setReplying(r);
                    area.current?.focus();
                  }}
                />,
              );
              return items;
            })}
          </ol>
        ) : null}
      </div>
      {data !== null && !canPost ? (
        <p className="composer-closed muted small">
          {name === "admin-log" ? "This topic is written by the board; nobody posts here." : `This topic is ${data.state}: posting is closed.`}
        </p>
      ) : null}
      {canPost ? (
        <form className="composer" onSubmit={(ev) => void post(ev)}>
          {replying ? (
            <div className="replying">
              <span>Replying to @{replying.author}: {snippet(replying.body, 60)}</span>
              <button type="button" className="ghost small" onClick={() => setReplying(null)}>Cancel reply</button>
            </div>
          ) : null}
          <textarea
            ref={area}
            rows={1}
            placeholder={`Message #${name}`}
            aria-label={`Message #${name}`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              // Cmd-Return or Ctrl-Return posts through the form's own submit; plain Return stays a newline.
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <button
            type="submit"
            className="primary"
            disabled={posting}
            title="Post (⌘Return or Ctrl+Return)"
            aria-keyshortcuts="Meta+Enter Control+Enter"
          >
            Post
          </button>
        </form>
      ) : null}
    </section>
  );
}

/** The seq of the first message at or after `from`: the divider goes before it, once. */
function firstShown(messages: Message[], from: number): number | undefined {
  return messages.find((m) => m.seq >= from)?.seq;
}
