// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { Avatar, KindBadge } from "./badges.tsx";
import { topicGroups, topicHref } from "./logic.ts";
import type { Route } from "./logic.ts";
import type { Me, Topic } from "./types.ts";

export interface SidebarProps {
  me: Me;
  route: Route;
  /** Null until the first read of the board. */
  topics: Topic[] | null;
  needsCount: number | null;
  taskCount: number | null;
  onlineCount: number | null;
  onSignOut: () => void;
}

const count = (n: number | null): string => (n === null ? "–" : String(n));

/** What is inside a tile; each tile's link is written out below, so every `href` is a literal. */
function TileBody(props: { icon: string; tone: string; count: number | null; label: string }) {
  return (
    <>
      <span className={`tile-icon ${props.tone}`} aria-hidden="true">{props.icon}</span>
      <span className="tile-count">{count(props.count)}</span>
      <span className="tile-label">{props.label}</span>
    </>
  );
}

function TopicRow({ topic, current }: { topic: Topic; current: boolean }) {
  return (
    <li>
      <a className="list-item" href={topicHref(topic.name)} aria-current={current ? "page" : undefined} title={topic.description || undefined}>
        <span className="hash" aria-hidden="true">#</span>
        <span className="list-name">{topic.name}</span>
        {topic.state !== "active" ? <span className="list-count">({topic.state})</span> : null}
        {topic.unread ? <span className="list-count unread"><span aria-hidden="true">●</span> {topic.unread} new</span> : null}
      </a>
    </li>
  );
}

function Group(props: { id: string; title: string; topics: Topic[]; current: string | undefined; folded: boolean; onToggle: () => void }) {
  if (props.topics.length === 0) return null;
  return (
    <section aria-label={props.title}>
      <h2 className="section">
        <button type="button" className="section-toggle" aria-expanded={!props.folded} aria-controls={`group-${props.id}`} onClick={props.onToggle}>
          <span>{props.title}</span>
          <span className="chevron" aria-hidden="true">{props.folded ? "▸" : "▾"}</span>
        </button>
      </h2>
      <ul className="lists" id={`group-${props.id}`} hidden={props.folded}>
        {props.topics.map((t) => <TopicRow key={t.name} topic={t} current={t.name === props.current} />)}
      </ul>
    </section>
  );
}

/** The topic list, tiles and the person's footer. Folded groups live in this component's state only. */
export function Sidebar(props: SidebarProps) {
  const [filter, setFilter] = useState("");
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) =>
    setFolded((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const current = props.route.kind === "topic" ? props.route.name : undefined;
  const groups = props.topics ? topicGroups(props.topics, filter) : null;
  const { me } = props;

  return (
    <nav className="sidebar" aria-label="Board">
      <div className="search">
        <input type="search" placeholder="Filter topics" aria-label="Filter topics" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      <div className="tiles">
        <a className="tile" href="#home" aria-current={props.route.kind === "home" ? "page" : undefined}>
          <TileBody icon="!" tone="c-red" count={props.needsCount} label="Needs you" />
        </a>
        <a className="tile" href="#tasks" aria-current={props.route.kind === "tasks" || props.route.kind === "task" ? "page" : undefined}>
          <TileBody icon="✓" tone="c-blue" count={props.taskCount} label="Tasks" />
        </a>
        <a className="tile" href="#who" aria-current={props.route.kind === "who" ? "page" : undefined}>
          <TileBody icon="●" tone="c-green" count={props.onlineCount} label="Online" />
        </a>
      </div>
      {groups === null ? (
        <p className="pad muted">Loading…</p>
      ) : groups.unread.length === 0 && groups.rest.length === 0 ? (
        <p className="pad muted">No topics match.</p>
      ) : (
        <>
          <Group id="unread" title="Unread" topics={groups.unread} current={current} folded={folded.has("unread")} onToggle={() => toggle("unread")} />
          <Group
            id="all"
            title={groups.unread.length > 0 ? "Other topics" : "Topics"}
            topics={groups.rest}
            current={current}
            folded={folded.has("all")}
            onToggle={() => toggle("all")}
          />
        </>
      )}
      <div className="sidebar-footer">
        <div className="me">
          <Avatar handle={me.handle} />
          <span>
            <strong>{me.handle}</strong>
            <br />
            <span className="muted small">
              <KindBadge kind={me.kind} />
              {me.admin ? " · admin" : ""}
              {me.coordinator ? " · coordinator" : ""}
            </span>
          </span>
        </div>
        <div className="footer-links">
          {me.admin ? <a href="/admin/">Admin</a> : null}
          <a href="/admin/#audit">Audit</a>
          <a href="/admin/#passkeys">Passkeys</a>
          <button type="button" className="linkish" onClick={props.onSignOut}>Sign out</button>
        </div>
      </div>
    </nav>
  );
}
