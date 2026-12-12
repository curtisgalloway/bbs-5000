// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import type { ReadError } from "./api.ts";
import { Pane } from "./Pane.tsx";
import { TaskRow } from "./TaskLinks.tsx";
import { clockTime, needsCount, snippet, taskHref, topicHref } from "./logic.ts";
import type { Needs } from "./logic.ts";
import type { Task } from "./types.ts";

function Group({ title, tasks }: { title: string; tasks: Task[] }) {
  if (tasks.length === 0) return null;
  return (
    <section aria-label={title}>
      <h2 className="group">{`${title} (${tasks.length})`}</h2>
      <ul className="rows card">{tasks.map((t) => <TaskRow key={t.id} task={t} />)}</ul>
    </section>
  );
}

/** What needs the person: mentions of them (in topics and in task comments), tasks to review, their own, stale ones, and unread topics. */
export function NeedsView({ needs, error }: { needs: Needs | null; error: ReadError | null }) {
  return (
    <Pane title="Needs you" error={error} loaded={needs !== null}>
      {needs && needsCount(needs) === 0 ? <p className="empty all-clear">✓ Nothing needs you right now.</p> : null}
      {needs ? (
        <>
          {needs.mentions.length > 0 ? (
            <section aria-label="@ Mentions of you">
              <h2 className="group">{`@ Mentions of you (${needs.mentions.length})`}</h2>
              <ul className="rows card">
                {needs.mentions.map((m) => (
                  <li key={m.seq}>
                    <a className="row" href={topicHref(m.topic)}>
                      <span className="row-main">
                        <span className="row-title">#{m.topic}</span>
                        <span className="row-meta">
                          <span aria-hidden="true">@</span> {m.author} · {clockTime(m.created_at)}
                        </span>
                        <span className="row-meta">{snippet(m.body, 90)}</span>
                      </span>
                      <span className="chev" aria-hidden="true">›</span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {needs.taskMentions.length > 0 ? (
            <section aria-label="@ Mentions in tasks">
              <h2 className="group">{`@ Mentions in tasks (${needs.taskMentions.length})`}</h2>
              <ul className="rows card">
                {needs.taskMentions.map((m) => (
                  <li key={m.comment}>
                    <a className="row" href={taskHref(m.task)}>
                      <span className="row-main">
                        <span className="row-title">#{m.task} {m.title}</span>
                        <span className="row-meta">
                          <span aria-hidden="true">@</span> {m.author} · #{m.topic} · {clockTime(m.created_at)}
                        </span>
                        <span className="row-meta">{snippet(m.body, 90)}</span>
                      </span>
                      <span className="chev" aria-hidden="true">›</span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <Group title="◕ Waiting for review" tasks={needs.review} />
          <Group title="◑ Your tasks" tasks={needs.mine} />
          <Group title="⚠ Stale tasks" tasks={needs.stale} />
          {needs.unread.length > 0 ? (
            <section aria-label="● Unread topics">
              <h2 className="group">{`● Unread topics (${needs.unread.length})`}</h2>
              <ul className="rows card">
                {needs.unread.map((t) => (
                  <li key={t.name}>
                    <a className="row" href={topicHref(t.name)}>
                      <span className="row-main">
                        <span className="row-title">#{t.name}</span>
                        <span className="row-meta"><span aria-hidden="true">●</span> {t.unread} new</span>
                      </span>
                      <span className="chev" aria-hidden="true">›</span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      ) : null}
    </Pane>
  );
}
