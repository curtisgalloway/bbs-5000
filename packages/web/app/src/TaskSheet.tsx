// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { KindBadge, StaleBadge } from "./badges.tsx";
import { useEnv, useReport } from "./env.tsx";
import { Notice } from "./Pane.tsx";
import { ago, CLOSER_LABEL, clockTime, stateChangeText, outsideHref, stateWords, taskHref, TASK_LABEL, topicHref } from "./logic.ts";
import { useToast } from "./toast.tsx";
import { usePoll } from "./usePoll.ts";
import type { TaskDetail } from "./types.ts";

const FOCUSABLE = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Told the comment ids a task's sheet has shown, once it has loaded them. */
export type OnShown = (task: number, comments: ReadonlySet<number>) => void;

function TaskBody({ id, titleId, onChanged, onShown }: { id: number; titleId: string; onChanged: () => void; onShown?: OnShown | undefined }) {
  const env = useEnv();
  const toast = useToast();
  const report = useReport();
  const poll = usePoll(async () => {
    const { tasks } = await env.call<{ tasks: TaskDetail[] }>("bbs_task_list", { task: id });
    return { task: tasks[0] ?? null };
  }, `task-${id}`);
  const [working, setWorking] = useState(false);
  const [comment, setComment] = useState("");
  // Tell the app which comments are on screen, so a mention of the person clears only once it was shown (task 38).
  const shown = poll.data?.task ?? null;
  const shownRef = useRef(onShown);
  shownRef.current = onShown;
  useEffect(() => {
    if (shown !== null) shownRef.current?.(shown.id, new Set((shown.comments ?? []).map((c) => c.id)));
  }, [shown]);

  /** Run one action (a state change or a comment), one at a time; the board judges whether this person may. */
  const act = async (tool: string, args: Record<string, unknown>, failed: string, done: string): Promise<boolean> => {
    if (env.busy.current) return false;
    env.busy.current = true;
    setWorking(true);
    try {
      await env.call(tool, args);
      toast(done);
      await poll.reload();
      onChanged();
      return true;
    } catch (err) {
      report(failed, err);
      return false;
    } finally {
      env.busy.current = false;
      setWorking(false);
    }
  };

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    const body = comment.trim();
    if (!body) return;
    if (await act("bbs_task_comment", { task: id, body }, "Not commented", `Comment added to task #${id}`)) setComment("");
  };

  if (poll.data === null) {
    return (
      <>
        <h2 id={titleId} className="sheet-title">Task #{id}</h2>
        {poll.error === null ? <p className="muted">Loading…</p> : <Notice error={poll.error} hasData={false} />}
      </>
    );
  }
  const t = poll.data.task;
  if (t === null) {
    return (
      <>
        <h2 id={titleId} className="sheet-title">Task #{id}</h2>
        <p className="empty">No task #{id}.</p>
      </>
    );
  }
  const comments = t.comments ?? [];
  const blocks = t.blocks ?? [];
  const discovered = t.discovered ?? [];
  return (
    <>
      <h2 id={titleId} className="sheet-title">#{t.id} {t.title}</h2>
      <Notice error={poll.error} hasData />
      <dl className="facts">
        <dt>State</dt>
        <dd>{TASK_LABEL[t.state] ?? t.state}{t.stale ? <> <StaleBadge /></> : null}</dd>
        <dt>Assignee</dt>
        <dd>{t.assignee ?? "unassigned"}</dd>
        <dt>Topic</dt>
        <dd><a href={topicHref(t.topic)}>#{t.topic}</a></dd>
        <dt>Created</dt>
        <dd>by {t.created_by} · {clockTime(t.created_at)}</dd>
        {t.updated_at ? <><dt>Changed</dt><dd>{ago(Date.now(), t.updated_at)}</dd></> : null}
        {t.blocked_by.length > 0 ? (
          <>
            <dt>Blocked by</dt>
            <dd>
              {t.blocked_by.map((b, i) => (
                <span key={b.id}>{i > 0 ? ", " : ""}<a href={taskHref(b.id)}>#{b.id}</a> ({stateWords(b.state)})</span>
              ))}
            </dd>
          </>
        ) : null}
        {t.fixed_by && t.fixed_by.length > 0 ? (
          <>
            <dt>Fixed by</dt>
            <dd>
              <ul className="fixed-by">
                {t.fixed_by.map((u) => (
                  <li key={u}>
                    {outsideHref(u) !== null ? <a href={outsideHref(u) ?? undefined} target="_blank" rel="noopener noreferrer">{u}</a> : u}
                  </li>
                ))}
              </ul>
            </dd>
          </>
        ) : null}
        {t.state === "done" && t.verified_by ? (
          <>
            <dt>Verified</dt>
            <dd>by {t.verified_by}{t.verified_at ? <> · {clockTime(t.verified_at)}</> : null}</dd>
          </>
        ) : null}
        {blocks.length > 0 ? (
          <>
            <dt>Blocks</dt>
            <dd>{blocks.map((b, i) => <span key={b}>{i > 0 ? ", " : ""}<a href={taskHref(b)}>#{b}</a></span>)}</dd>
          </>
        ) : null}
        {t.discovered_from ? (
          <>
            <dt>Found from</dt>
            <dd><a href={taskHref(t.discovered_from)}>#{t.discovered_from}</a></dd>
          </>
        ) : null}
        {discovered.length > 0 ? (
          <>
            <dt>Led to</dt>
            <dd>{discovered.map((d, i) => <span key={d}>{i > 0 ? ", " : ""}<a href={taskHref(d)}>#{d}</a></span>)}</dd>
          </>
        ) : null}
      </dl>
      {t.description ? <p className="description">{t.description}</p> : null}
      {t.state === "in_review" ? (
        <section className="review" aria-label="Review">
          <p><strong>Waiting for review.</strong></p>
          {t.review ? <p className="muted small">Who may close it: {t.review.closers.map((c) => CLOSER_LABEL[c] ?? c).join(", ")}.</p> : null}
          <div className="inline">
            <button type="button" className="primary" disabled={working} onClick={() => void act("bbs_task_update", { task: t.id, state: "done" }, "Not changed", `Task #${t.id} marked done`)}>
              Approve: mark done
            </button>
            <button type="button" disabled={working} onClick={() => void act("bbs_task_update", { task: t.id, state: "in_progress" }, "Not changed", `Task #${t.id} sent back for rework`)}>
              Send back for rework
            </button>
          </div>
        </section>
      ) : null}
      {t.state === "done" && t.verified_by === null ? (
        <section className="review" aria-label="Verification">
          <p><strong>Done, not verified yet.</strong></p>
          <div className="inline">
            <button type="button" className="primary" disabled={working} onClick={() => void act("bbs_task_verify", { task: t.id }, "Not verified", `Task #${t.id} verified`)}>
              Verify
            </button>
          </div>
        </section>
      ) : null}
      <h3>Comments ({comments.length})</h3>
      {comments.length === 0 ? (
        <p className="empty">No comments yet.</p>
      ) : (
        <ul className="log">
          {comments.map((c) => (
            <li key={c.id} className={c.state_change ? "state" : undefined}>
              <KindBadge kind={c.kind} /> <strong>{c.author}</strong> <span className="muted small">{clockTime(c.created_at)}</span>
              {c.state_change ? <> <em>{stateChangeText(c.state_change)}</em></> : null}
              {c.body ? <p className="log-body">{c.body}</p> : null}
            </li>
          ))}
        </ul>
      )}
      <form className="composer in-sheet" onSubmit={(ev) => void submit(ev)}>
        <textarea rows={1} placeholder="Comment on this task" aria-label="Comment on this task" value={comment} onChange={(e) => setComment(e.target.value)} />
        <button type="submit" className="primary" disabled={working || comment.trim() === ""}>Comment</button>
      </form>
    </>
  );
}

/**
 * One task in a sheet over the view it was opened from (a `div` with `role="dialog"`).
 * Focus moves into it, and back into it when a link opens another task, Escape
 * and a click on the backdrop close it, and focus goes back to the link that
 * opened it.
 */
export function TaskSheet({ id, onClose, onChanged, onShown }: { id: number; onClose: () => void; onChanged: () => void; onShown?: OnShown | undefined }) {
  const env = useEnv();
  const titleId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  // Opening: remember what had focus, and give it back when the sheet closes. Only the first
  // open counts; following a link to another task inside the sheet is not an opening.
  useEffect(() => {
    const active = document.activeElement;
    const opener = env.opener.current ?? (active instanceof HTMLElement && active !== document.body ? active : null);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !ev.defaultPrevented) close.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      env.opener.current = null;
      if (opener?.isConnected) opener.focus();
    };
  }, [env]);

  // Every task the sheet shows starts with focus in the dialog: the link just followed is gone with the old task.
  useEffect(() => {
    dialog.current?.focus();
  }, [id]);

  /** Keep Tab inside the sheet while it is open. */
  const trap = (ev: ReactKeyboardEvent) => {
    if (ev.key !== "Tab" || !dialog.current) return;
    const items = [...dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const first = items[0];
    const last = items.at(-1);
    if (!first || !last) return;
    if (ev.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="backdrop" onClick={(ev) => { if (ev.target === ev.currentTarget) onClose(); }}>
      <div className="sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} ref={dialog} onKeyDown={trap}>
        <div className="sheet-head">
          <span className="sheet-kind muted small">Task</span>
          <button type="button" className="ghost" aria-label="Close" onClick={onClose}>✕</button>
        </div>
        <TaskBody key={id} id={id} titleId={titleId} onChanged={onChanged} onShown={onShown} />
      </div>
    </div>
  );
}
