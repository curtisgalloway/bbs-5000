// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { call as boardCall, describeError, download as boardDownload, SignedOut } from "./api.ts";
import type { CallFn, DownloadFn, ReadError } from "./api.ts";
import { EnvContext, useEnv } from "./env.tsx";
import type { Env } from "./env.tsx";
import { computeNeeds, hashOf, needsCount, onlineCount, parseRoute, screenOf, unfinishedCount } from "./logic.ts";
import type { Route } from "./logic.ts";
import { NeedsView } from "./NeedsView.tsx";
import { MainHead, Notice } from "./Pane.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { TaskSheet } from "./TaskSheet.tsx";
import { TasksView } from "./TasksView.tsx";
import { ToastProvider, useToast } from "./toast.tsx";
import { TopicView } from "./TopicView.tsx";
import { REFRESH_MS, usePoll } from "./usePoll.ts";
import { WhoView } from "./WhoView.tsx";
import type { Me, Message, Task, TaskMention, Topic, User } from "./types.ts";

export interface AppProps {
  /** The board's call; the real one posts to `/api`. Tests pass their own. */
  call?: CallFn;
  /** Leaving the app (`location.assign`); tests pass a recorder. */
  navigate?: (url: string) => void;
  /** Saving a posted file; the real one downloads from `/api/attachment/download`. */
  download?: DownloadFn;
}

const assign = (url: string): void => location.assign(url);

/** The view named by the location fragment, kept current as it changes. */
function useRoute(): Route {
  const [hash, setHash] = useState(() => location.hash);
  useEffect(() => {
    const onChange = () => setHash(location.hash);
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return useMemo(() => parseRoute(hash), [hash]);
}

interface BoardData {
  /** The person's pending @mentions (`bbs_mentions`), read with the rest. */
  mentions: Message[];
  /** Task comments that @mention the person (`bbs_mentions`'s `task_mentions`, task 38). */
  taskMentions: TaskMention[];
  topics: Topic[];
  tasks: Task[];
  users: User[];
}

/** How old the Online tile's count may get while the Who view is not open. */
const WHO_IDLE_MS = 30_000;
/** The poll ticks every `REFRESH_MS`; a tick a little early still counts as the one that is due. */
const WHO_SLACK_MS = REFRESH_MS / 5;

/** End the session on the board, then go to sign-in; a failure stays on the page and says so. */
function useSignOut(): () => Promise<void> {
  const env = useEnv();
  const toast = useToast();
  return useCallback(async () => {
    try {
      await env.call("bbs_web_sign_out", {});
    } catch (err) {
      if (!(err instanceof SignedOut)) {
        toast(`Not signed out: ${describeError(err)}`, "error");
        return;
      }
    }
    env.navigate("/signin");
  }, [env, toast]);
}

/** The signed-in app: the sidebar, the view the fragment names, and the task sheet. */
function Board({ me }: { me: Me }) {
  const env = useEnv();
  const route = useRoute();
  const signOut = useSignOut();
  // `bbs_who` lists every account and is the heaviest of the three reads: every refresh while the Who
  // view is open, otherwise only when the last read is old (the Online tile's count may be that old).
  const watchingWho = useRef(false);
  watchingWho.current = route.kind === "who";
  const lastWho = useRef<{ at: number; users: User[] } | null>(null);
  const board = usePoll<BoardData>(async () => {
    const last = lastWho.current;
    const whoDue = watchingWho.current || last === null || Date.now() - last.at >= WHO_IDLE_MS - WHO_SLACK_MS;
    const [t, k, w, m] = await Promise.all([
      env.call<{ topics: Topic[] }>("bbs_topics", {}),
      env.call<{ tasks: Task[] }>("bbs_task_list", { limit: 500 }),
      whoDue ? env.call<{ users: User[] }>("bbs_who", {}) : null,
      // The mentions are an extra: a board without the tool yet, or a failed read, must not
      // take the topics, tasks and people down with it, so it counts as none waiting.
      env
        .call<{ mentions: Message[]; task_mentions?: TaskMention[] }>("bbs_mentions", {})
        .catch(() => ({ mentions: [] as Message[], task_mentions: [] as TaskMention[] })),
    ]);
    if (w !== null) lastWho.current = { at: Date.now(), users: w.users };
    return {
      mentions: m.mentions ?? [],
      // Absent from a board older than task 38.
      taskMentions: m.task_mentions ?? [],
      topics: t.topics,
      tasks: k.tasks,
      users: lastWho.current?.users ?? [],
    };
  }, "board");
  const { reload, patch } = board;

  useEffect(() => {
    if (route.kind === "legacy") env.navigate(route.to);
  }, [route, env]);

  // Opening the Who view shows the people as of now, not as of the last slow read.
  const was = useRef(route.kind);
  useEffect(() => {
    if (route.kind === "who" && was.current !== "who") void reload();
    was.current = route.kind;
  }, [route.kind, reload]);

  // A task opens as a sheet over the view it was opened from, and closing it goes back there.
  // Loaded straight onto a task, there is no such view: the task board is behind it.
  const [behind, setBehind] = useState("#tasks");
  useEffect(() => {
    if (route.kind !== "task") setBehind(hashOf(route));
  }, [route]);
  const closeTo = useRef(behind);
  closeTo.current = behind;
  const shown = route.kind === "task" ? parseRoute(behind) : route;

  // A topic marked read clears its unread count (a topic the person is not in has none) and the
  // mentions in it up to the message marked, without waiting for the next refresh.
  const markedRead = useCallback(
    (name: string, through: number) =>
      patch((d) => ({
        ...d,
        mentions: d.mentions.filter((m) => !(m.topic === name && m.seq <= through)),
        topics: d.topics.map((t) => (t.name === name && t.unread ? { ...t, unread: 0 } : t)),
      })),
    [patch],
  );
  // A change of the person's own subscription shows at once: `off` has no unread count, a new follow starts at the newest message.
  // Their pending mentions are left alone.
  const followChanged = useCallback(
    (name: string, level: "digest" | "off") =>
      patch((d) => ({
        ...d,
        topics: d.topics.map((t) => (t.name === name ? { ...t, level, unread: level === "off" ? null : 0 } : t)),
      })),
    [patch],
  );
  // A task sheet that has shown the comments mentioning the person marks those mentions seen on the
  // board, and they leave "Needs you" at once (task 38). Only when every pending mention's comment is on
  // screen: one older than the sheet's comment window stays pending rather than clearing unseen. A
  // failure leaves them waiting; the next showing tries again.
  const pendingRef = useRef<TaskMention[]>([]);
  pendingRef.current = board.data?.taskMentions ?? [];
  const marking = useRef(new Set<number>());
  const taskShown = useCallback(
    (task: number, comments: ReadonlySet<number>) => {
      const pending = pendingRef.current.filter((m) => m.task === task);
      if (pending.length === 0 || marking.current.has(task) || !pending.every((m) => comments.has(m.comment))) return;
      marking.current.add(task);
      env
        .call("bbs_task_mentions_read", { task })
        .then(() => patch((d) => ({ ...d, taskMentions: d.taskMentions.filter((m) => m.task !== task) })))
        .catch(() => undefined)
        .finally(() => marking.current.delete(task));
    },
    [env, patch],
  );
  const closeSheet = useCallback(() => {
    location.hash = closeTo.current;
  }, []);

  const data = board.data;
  const needs = data ? computeNeeds(data.tasks, data.topics, me.handle, data.mentions, data.taskMentions) : null;
  const view = shown.kind === "topic" ? "topic" : shown.kind === "task" ? "tasks" : shown.kind === "root" ? "home" : shown.kind;
  const topic = shown.kind === "topic" ? (data?.topics.find((t) => t.name === shown.name) ?? null) : null;

  return (
    <div className="app" data-screen={screenOf(shown)} data-view={view}>
      <Sidebar
        me={me}
        route={shown}
        topics={data?.topics ?? null}
        needsCount={needs ? needsCount(needs) : null}
        taskCount={data ? unfinishedCount(data.tasks) : null}
        onlineCount={data ? onlineCount(data.users) : null}
        onSignOut={() => void signOut()}
      />
      <main className="main">
        {shown.kind === "root" || shown.kind === "home" ? <NeedsView needs={needs} error={board.error} /> : null}
        {shown.kind === "topic" && data ? <TopicView key={shown.name} name={shown.name} me={me.handle} topic={topic} pending={data.mentions.filter((m) => m.topic === shown.name).map((m) => m.seq)} onMarkedRead={markedRead} onFollowChanged={followChanged} /> : null}
        {shown.kind === "topic" && !data ? <TopicWaiting name={shown.name} error={board.error} /> : null}
        {shown.kind === "tasks" ? <TasksView tasks={data?.tasks ?? null} error={board.error} /> : null}
        {shown.kind === "who" ? <WhoView users={data?.users ?? null} error={board.error} /> : null}
      </main>
      {route.kind === "task" ? <TaskSheet id={route.id} onClose={closeSheet} onChanged={() => void reload()} onShown={taskShown} /> : null}
    </div>
  );
}

/** A topic's place while the board's own read, which carries the topic's row, has not come back. */
function TopicWaiting({ name, error }: { name: string; error: ReadError | null }) {
  return (
    <section className="pane">
      <MainHead title={`#${name}`} />
      <div className="scroll pad">
        <Notice error={error} hasData={false} />
        {error === null ? <p className="muted">Loading…</p> : null}
      </div>
    </section>
  );
}

type Boot = { state: "loading" } | { state: "ready"; me: Me } | { state: "not-a-person" } | { state: "failed"; message: string };

/** Ask whether the cookie holds a session, and who it is; anything but a signed-in person goes to sign-in. */
function Session() {
  const env = useEnv();
  const [boot, setBoot] = useState<Boot>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const signOut = useSignOut();

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        // A plain 200 either way (no 401, no audit row for a signed-out load).
        const s = await env.call<{ signed_in: boolean }>("web/session", {});
        if (!s.signed_in) {
          env.navigate("/signin");
          return;
        }
        const who = await env.call<Me>("bbs_whoami", {});
        if (who.kind !== "human") {
          // Design §4: only a person's own words are `human`; a web session is always a person's.
          // Sign-in would see this live session and send the page straight back, so stop here.
          if (live) setBoot({ state: "not-a-person" });
          return;
        }
        if (live) setBoot({ state: "ready", me: who });
      } catch (err) {
        if (live && !(err instanceof SignedOut)) setBoot({ state: "failed", message: describeError(err) });
      }
    })();
    return () => {
      live = false;
    };
  }, [env, attempt]);

  if (boot.state === "ready") return <Board me={boot.me} />;
  if (boot.state === "not-a-person") {
    return (
      <div className="pad">
        <p className="notice">The board did not answer as a person. Sign out and try again.</p>
        <button type="button" onClick={() => void signOut()}>Sign out</button>
      </div>
    );
  }
  if (boot.state === "failed") {
    return (
      <div className="pad">
        <p className="notice">The board could not be reached: {boot.message}</p>
        <button type="button" onClick={() => { setBoot({ state: "loading" }); setAttempt((n) => n + 1); }}>Try again</button>
      </div>
    );
  }
  return <p className="pad muted">Loading…</p>;
}

export function App({ call = boardCall, navigate = assign, download = boardDownload }: AppProps) {
  const busy = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const env = useMemo<Env>(
    () => ({
      call: (async (tool, args) => {
        try {
          return await call(tool, args);
        } catch (err) {
          // No session, or one the board no longer accepts: sign in again.
          if (err instanceof SignedOut) navigate("/signin");
          throw err;
        }
      }) as CallFn,
      download: async (attachment, sha256) => {
        try {
          await download(attachment, sha256);
        } catch (err) {
          if (err instanceof SignedOut) navigate("/signin");
          throw err;
        }
      },
      navigate,
      busy,
      opener,
    }),
    [call, navigate, download],
  );
  return (
    <EnvContext.Provider value={env}>
      <ToastProvider>
        <Session />
      </ToastProvider>
    </EnvContext.Provider>
  );
}
