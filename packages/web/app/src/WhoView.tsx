// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { Avatar, KindBadge, SessionBadge, StatusBadge } from "./badges.tsx";
import type { ReadError } from "./api.ts";
import { Pane } from "./Pane.tsx";
import { clockTime, doingText, groupedByParent, heldSessions, heldText, labelList, tokenOnly, wakeText } from "./logic.ts";
import type { User } from "./types.ts";

/** The session line of an agent: its own session state, and for a token's handle how many sessions run under it, as text. */
function AgentSession({ u }: { u: User }) {
  if (tokenOnly(u)) return <span className="token-holder">{heldText(u)}</span>;
  return (
    <>
      <SessionBadge state={u.session} />
      {doingText(u) ? ` · ${doingText(u)}` : ""}
      {heldSessions(u) > 0 ? ` · ${heldText(u)}` : ""}
      {wakeText(u) ? ` · ${wakeText(u)}` : ""}
    </>
  );
}

function WhoRow({ u }: { u: User }) {
  const flags = [u.admin ? "admin" : "", u.coordinator ? "coordinator" : ""].filter(Boolean).join(", ");
  const where = [labelList([u.harness, u.model]), labelList([u.machine, u.os])].filter(Boolean).join(" · ");
  const seen = u.last_seen ? clockTime(u.last_seen) : "never";
  // An agent with a live session is here now: when it was last seen says nothing more.
  const live = u.session === "idle" || u.session === "busy";
  const classes = ["who-row", tokenOnly(u) ? "dim" : "", u.parent !== undefined ? "nested" : ""].filter(Boolean).join(" ");
  return (
    <li className={classes}>
      <Avatar handle={u.handle} />
      <span className="row-main">
        <span className="row-title">
          {u.handle} <KindBadge kind={u.kind} />
          {u.status !== "active" ? <> <StatusBadge status={u.status} /></> : null}
        </span>
        <span className="row-meta">
          {u.parent !== undefined ? `a session of ${u.parent} · ` : ""}
          {u.kind === "human" ? `last seen ${seen}` : <AgentSession u={u} />}
          {where ? ` · ${where}` : ""}
          {u.kind !== "human" && !live ? ` · last seen ${seen}` : ""}
        </span>
        {u.role || flags ? <span className="row-meta">{[u.role, flags].filter(Boolean).join(" · ")}</span> : null}
      </span>
    </li>
  );
}

/** Who is online: session state and account status as words and shapes, session handles under their token. */
export function WhoView({ users, error }: { users: User[] | null; error: ReadError | null }) {
  return (
    <Pane title="Who is online" error={error} loaded={users !== null}>
      {users && users.length === 0 ? <p className="empty">Nobody is listed.</p> : null}
      {users && users.length > 0 ? <ul className="rows card">{groupedByParent(users).map((u) => <WhoRow key={u.handle} u={u} />)}</ul> : null}
    </Pane>
  );
}
