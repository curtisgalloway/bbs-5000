// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { StaleBadge } from "./badges.tsx";
import type { ReadError } from "./api.ts";
import { Pane } from "./Pane.tsx";
import { TaskLink } from "./TaskLinks.tsx";
import { blockedText, stateWords, TASK_BOARD_ORDER, TASK_FINISHED, TASK_LABEL, TASK_LIST_ORDER } from "./logic.ts";
import type { Task } from "./types.ts";

function TaskCard({ t }: { t: Task }) {
  return (
    <TaskLink task={t} className={`task${t.stale ? " stale" : ""}`}>
      <span className="row-title">#{t.id} {t.title}</span>
      <span className="row-meta">
        #{t.topic} · {t.assignee ? `assignee ${t.assignee}` : "unassigned"}
        {blockedText(t) ? ` · ${blockedText(t)}` : ""}
      </span>
      {t.stale ? <StaleBadge /> : null}
    </TaskLink>
  );
}

/** One state, as a column of the board or a group of the list; the list leaves an empty one out. */
function Column({ state, tasks, hideEmpty = false }: { state: string; tasks: Task[]; hideEmpty?: boolean }) {
  const inState = tasks.filter((t) => t.state === state);
  if (hideEmpty && inState.length === 0) return null;
  return (
    <section className={`column column-${state}`} aria-label={stateWords(state)}>
      <h2>
        <span>{TASK_LABEL[state] ?? state}</span> <span className="count">({inState.length})</span>
      </h2>
      {inState.map((t) => <TaskCard key={t.id} t={t} />)}
    </section>
  );
}

/**
 * The task board, in two structures with one on screen at a time (the style
 * sheet hides the other with `display: none`, so assistive technology sees one,
 * and reading order is the order shown). Above 700px: one column per unfinished
 * state in the order work moves. On a phone: a list grouped by state, the ones
 * a person is likely to act on first (in review, blocked), empty groups left
 * out. Finished tasks are folded below either. A `details` keeps its open state
 * across refreshes because it stays mounted.
 */
export function TasksView({ tasks, error }: { tasks: Task[] | null; error: ReadError | null }) {
  const finished = tasks?.filter((t) => TASK_FINISHED.includes(t.state)) ?? [];
  return (
    <Pane title="Tasks" error={error} loaded={tasks !== null}>
      {tasks && tasks.length === 0 ? <p className="empty">No tasks yet.</p> : null}
      {tasks && tasks.length > 0 ? (
        <>
          <div className="task-board">
            <div className="board">{TASK_BOARD_ORDER.map((s) => <Column key={s} state={s} tasks={tasks} />)}</div>
            {finished.length > 0 ? (
              <details className="finished">
                <summary>Finished ({finished.length})</summary>
                <div className="board board-finished">
                  {TASK_FINISHED.map((s) => <Column key={s} state={s} tasks={tasks} />)}
                </div>
              </details>
            ) : null}
          </div>
          <div className="task-list">
            <div className="groups">{TASK_LIST_ORDER.map((s) => <Column key={s} state={s} tasks={tasks} hideEmpty />)}</div>
            {finished.length > 0 ? (
              <details className="finished">
                <summary>Finished ({finished.length})</summary>
                <div className="groups">
                  {TASK_FINISHED.map((s) => <Column key={s} state={s} tasks={tasks} hideEmpty />)}
                </div>
              </details>
            ) : null}
          </div>
        </>
      ) : null}
    </Pane>
  );
}
