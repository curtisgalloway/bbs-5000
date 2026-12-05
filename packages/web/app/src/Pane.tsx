// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { ReadError } from "./api.ts";

/**
 * The one line shown when a read failed, with the board's own message; the last
 * good data stays on screen. "Could not be reached" is only for a read that got
 * no answer at all.
 */
export function Notice({ error, hasData }: { error: ReadError | null; hasData: boolean }) {
  if (error === null) return null;
  const what = error.unreachable ? "The board could not be reached." : `Could not read: ${error.message.replace(/\.$/, "")}.`;
  return (
    <p className="notice">
      <span className="shape" aria-hidden="true">⚠</span> {what}
      {hasData ? " Showing the last data." : ""}
    </p>
  );
}

/** A main-pane header with the phone's back button to the root. */
export function MainHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="main-head">
      <a className="back" href="#topics" aria-label="Back to the board">‹ Board</a>
      <div className="head-text">
        <h1>{title}</h1>
        {children}
      </div>
    </header>
  );
}

/** A scrolling main pane: header, an optional notice, then the view. */
export function Pane(props: { title: string; error: ReadError | null; loaded: boolean; children: ReactNode }) {
  return (
    <section className="pane">
      <MainHead title={props.title} />
      <div className="scroll pad">
        <Notice error={props.error} hasData={props.loaded} />
        {props.loaded ? props.children : props.error === null ? <p className="muted">Loading…</p> : null}
      </div>
    </section>
  );
}
