// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useEnv } from "./env.tsx";
import { StaleBadge } from "./badges.tsx";
import { blockedText, taskHref, TASK_LABEL } from "./logic.ts";
import type { Task } from "./types.ts";

/** A link to a task's sheet; it remembers itself so focus can return to it when the sheet closes. */
export function TaskLink({ task, className, children }: { task: Task | { id: number }; className?: string; children: ReactNode }) {
  const env = useEnv();
  return (
    <a className={className} href={taskHref(task.id)} onClick={(e) => { env.opener.current = e.currentTarget; }}>
      {children}
    </a>
  );
}

/** A task's line under its title: state, assignee, topic, blockers. Words and shapes, never color alone. */
export function taskMeta(t: Task): string {
  return [
    TASK_LABEL[t.state] ?? t.state,
    t.assignee ? `assignee ${t.assignee}` : "unassigned",
    `#${t.topic}`,
    blockedText(t),
  ].filter(Boolean).join(" · ");
}

/** One task as a 44px row (Needs you). */
export function TaskRow({ task }: { task: Task }) {
  return (
    <li>
      <TaskLink task={task} className="row">
        <span className="row-main">
          <span className="row-title">#{task.id} {task.title}</span>
          <span className="row-meta">{taskMeta(task)}</span>
          {task.stale ? <span className="row-meta"><StaleBadge /></span> : null}
        </span>
        <span className="chev" aria-hidden="true">›</span>
      </TaskLink>
    </li>
  );
}
