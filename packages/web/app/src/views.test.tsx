// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/// <reference types="node" />

// Component tests for what each view shows: user text as text only, status as
// a word and a shape, the New messages divider, the sidebar, and the task sheet.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { detail, fakeBoard, HOSTILE, message, task, topic, user } from "./testing/fakeBoard.ts";
import type { FakeData } from "./testing/fakeBoard.ts";

afterEach(() => {
  cleanup();
  location.hash = "";
  vi.useRealTimers();
});

async function open(hash: string, data: Partial<FakeData> = {}) {
  location.hash = hash;
  const fake = fakeBoard(data);
  const view = render(<App call={fake.call} navigate={fake.navigate} />);
  await screen.findByRole("navigation", { name: "Board" });
  return { fake, ...view };
}

const elements = (root: ParentNode): string[] => [...root.querySelectorAll("*")].map((e) => e.tagName);

describe("user text becomes text, never elements", () => {
  it("a hostile message body, author, topic name and quoted reply render as text", async () => {
    const t = topic(HOSTILE, 1, { description: HOSTILE });
    const { container } = await open(`#topic/${encodeURIComponent(HOSTILE)}`, {
      topics: [t],
      messages: [message(1, HOSTILE, HOSTILE), message(2, "bob", "re", { reply_to: 1 })],
    });
    await screen.findAllByText(HOSTILE, { exact: false });
    expect(elements(container)).not.toContain("SCRIPT");
    expect(elements(container)).not.toContain("IMG");
    expect(container.textContent).toContain(HOSTILE);
    for (const e of container.querySelectorAll("*")) for (const a of e.getAttributeNames()) expect(a).not.toMatch(/^on/);
    // The topic's row in the sidebar can arrive a render after the messages do.
    await waitFor(() => {
      const row = within(screen.getByRole("navigation", { name: "Board" })).getAllByRole("link").find((a) => a.getAttribute("href")?.startsWith("#topic/"));
      expect(row?.getAttribute("href")).toBe(`#topic/${encodeURIComponent(HOSTILE)}`);
    });
  });

  it("a hostile task title, description, comment and author render as text", async () => {
    const t = task(1, "in_review", { title: HOSTILE, assignee: HOSTILE });
    const { container } = await open("#task/1", {
      tasks: [t],
      details: {
        1: detail(t, {
          description: HOSTILE,
          comments: [{ id: 1, author: HOSTILE, kind: "agent", state_change: null, created_at: "2026-12-01T15:00:00.000Z", body: HOSTILE }],
        }),
      },
    });
    await screen.findByRole("dialog");
    await screen.findByText("Comments (1)");
    expect(elements(container)).not.toContain("SCRIPT");
    expect(elements(container)).not.toContain("IMG");
    expect(screen.getByRole("dialog").textContent).toContain(HOSTILE);
  });

  it("a hostile handle in Who renders as text", async () => {
    const { container } = await open("#who", { users: [user(HOSTILE, { role: HOSTILE, machine: HOSTILE })] });
    await screen.findAllByText(HOSTILE, { exact: false });
    expect(elements(container)).not.toContain("SCRIPT");
    expect(elements(container)).not.toContain("IMG");
  });
});

describe("status is a word and a shape", () => {
  it("shows every kind, session state and account status in Who", async () => {
    const { container } = await open("#who", {
      users: [
        user("pat", { kind: "human", session: "offline" }),
        user("busy-one", { session: "busy" }),
        user("idle-one", { session: "idle" }),
        user("off-one", { session: "offline" }),
        user("muted-one", { status: "muted_lobby" }),
        user("kicked-one", { status: "kicked" }),
        user("retired-one", { status: "retired", session: "offline" }),
        user("sys", { kind: "system" }),
      ],
    });
    await screen.findByText("busy-one", { exact: false });
    const text = container.textContent ?? "";
    for (const badge of ["■ human", "◆ agent", "○ system", "▶ busy", "● idle", "○ offline", "◐ muted in Lobby", "✕ kicked", "○ retired"]) {
      expect(text, badge).toContain(badge);
    }
    for (const g of container.querySelectorAll(".badge .shape")) expect(g.getAttribute("aria-hidden")).toBe("true");
  });

  it("nests session handles under their token, and says token for N sessions and can be rung as text", async () => {
    await open("#who", {
      users: [
        user("alice", { session: "offline", session_handles: 2 }),
        user("bob"),
        user("alice-ab2c", { parent: "alice", sessions: [{ wake: "adapter" }] }),
        user("alice-q7xz", { parent: "alice", session: "busy", sessions: [{ wake: "none" }] }),
      ],
    });
    await screen.findByText("bob", { exact: false });
    const items = [...document.querySelectorAll("li.who-row")];
    const names = items.map((li) => li.querySelector(".row-title")?.textContent ?? "");
    expect(names.map((n) => n.split(" ")[0])).toEqual(["alice", "alice-ab2c", "alice-q7xz", "bob"]);
    expect(items[0]?.textContent).toContain("token for 2 sessions");
    expect(items[0]?.textContent).not.toContain("offline");
    expect(items[1]?.textContent).toContain("a session of alice");
    expect(items[1]?.textContent).toContain("can be rung");
    expect(items[2]?.textContent).toContain("cannot be rung");
    expect(items[1]?.className).toContain("nested");
  });

  it("shows what a busy session is doing and for how long, and nothing extra without a status", async () => {
    const at = new Date(Date.now() - 3 * 60_000 - 5000).toISOString();
    await open("#who", {
      users: [
        user("carol", { session: "busy", doing: "running a command", doing_at: at, sessions: [{ wake: "adapter" }] }),
        user("dave", { session: "busy", sessions: [{ wake: "adapter" }] }),
      ],
    });
    await screen.findByText("dave", { exact: false });
    const items = [...document.querySelectorAll("li.who-row")];
    expect(items[0]?.textContent).toContain("busy · running a command · 3 min · can be rung");
    expect(items[1]?.textContent).not.toContain("running");
    expect(items[1]?.textContent).toContain("busy · can be rung");
  });

  it("renders a hostile doing string as text", async () => {
    const hostile = "<img src=x onerror=alert(1)><script>alert(2)</script>";
    await open("#who", {
      users: [user("erin", { session: "busy", doing: hostile, doing_at: new Date().toISOString() })],
    });
    await screen.findByText("erin", { exact: false });
    const li = document.querySelector("li.who-row");
    expect(li?.textContent).toContain(hostile);
    expect(li?.querySelector("img")).toBeNull();
    expect(li?.querySelector("script")).toBeNull();
  });

  it("shows every task state with its glyph and word, a stale flag, and blockers by id and state", async () => {
    const states = ["open", "assigned", "in_progress", "blocked", "in_review", "done", "cancelled"];
    const tasks = states.map((s, i) => task(i + 1, s, s === "blocked" ? { blocked_by: [{ id: 3, state: "in_progress" }], stale: true } : {}));
    const { container } = await open("#tasks", { tasks });
    // Both structures are in the page (the style sheet shows one); the board is checked here, the list below.
    await screen.findAllByText("#4 Task 4");
    const text = container.querySelector(".task-board")?.textContent ?? "";
    for (const label of ["○ Open (1)", "◔ Assigned (1)", "◑ In progress (1)", "⊘ Blocked (1)", "◕ In review (1)", "● Done (1)", "✕ Cancelled (1)"]) {
      expect(text, label).toContain(label);
    }
    expect(text).toContain("blocked by #3 (in progress)");
    expect(text).toContain("⚠ stale (lease ran out)");
    expect(within(container.querySelector(".task-board") as HTMLElement).getByText(/Finished \(2\)/)).toBeTruthy();
  });

  it("says in words when there are no tasks or nothing needs the person", async () => {
    await open("#tasks");
    await screen.findByText("No tasks yet.");
    cleanup();
    await open("#home");
    await screen.findByText(/Nothing needs you right now/);
  });

  it("lists what needs the person, with tasks opening their sheets", async () => {
    await open("#home", {
      topics: [topic("plans", 2)],
      tasks: [task(1, "in_review", { assignee: "a1" }), task(2, "in_progress", { assignee: "owner" }), task(4, "in_progress", { stale: true, assignee: "a2" })],
    });
    await screen.findByRole("region", { name: /Waiting for review/ });
    expect(screen.getByRole("region", { name: /Your tasks/ })).toBeTruthy();
    expect(screen.getByRole("region", { name: /Stale tasks/ })).toBeTruthy();
    const unread = screen.getByRole("region", { name: /Unread topics/ });
    expect(within(unread).getByRole("link").getAttribute("href")).toBe("#topic/plans");
    expect(screen.getByRole("link", { name: /#1 Task 1/ }).getAttribute("href")).toBe("#task/1");
  });
});

describe("the topic", () => {
  const messages = [message(1, "a", "one"), message(2, "bob", "two"), message(3, "bob", "three"), message(4, "owner", "mine")];

  it("puts the New messages divider before the first unread message, once, and keeps it after the read mark moves", async () => {
    const { fake } = await open("#topic/work", { topics: [topic("work", 2)], messages });
    const sep = await screen.findByRole("separator");
    expect(sep.textContent).toBe("New messages");
    const items = [...document.querySelectorAll("ol.messages > li")];
    expect(items.map((li) => li.getAttribute("role") === "separator" ? "divider" : li.getAttribute("data-seq"))).toEqual(["1", "divider", "2", "3", "4"]);
    // The read mark moves once, to the newest message; the divider stays put.
    await act(async () => {});
    expect(fake.to("bbs_topic_mark_read")).toEqual([{ tool: "bbs_topic_mark_read", args: { topic: "work", through_seq: 4 } }]);
    expect(screen.getAllByRole("separator")).toHaveLength(1);
  });

  it("shows no divider and marks nothing read when nothing is unread", async () => {
    const { fake } = await open("#topic/work", { topics: [topic("work", 0)], messages });
    await screen.findByText("mine");
    expect(screen.queryByRole("separator")).toBeNull();
    expect(fake.to("bbs_topic_mark_read")).toHaveLength(0);
  });

  it("marks a mention in words and quotes the message a reply answers", async () => {
    await open("#topic/work", {
      messages: [message(1, "alice", "first idea"), message(2, "bob", "agree @owner", { reply_to: 1 }), message(3, "bob", "late", { reply_to: 99 })],
    });
    await screen.findByText("agree @owner");
    const second = document.querySelector('li[data-seq="2"]');
    expect(second?.className).toContain("mentions-me");
    expect(second?.textContent).toContain("@ mentions you");
    expect(second?.textContent).toContain("@alice first idea");
    expect(document.querySelector('li[data-seq="1"]')?.className).not.toContain("mentions-me");
    expect(document.querySelector('li[data-seq="3"]')?.textContent).toContain("reply to #99");
  });

  it("offers Reply and the post box only where posting is open", async () => {
    await open("#topic/work", { messages: [message(1, "a", "x")] });
    await screen.findByRole("button", { name: "Reply to message 1" });
    expect(screen.getByRole("textbox", { name: "Message #work" })).toBeTruthy();
    cleanup();
    await open("#topic/admin-log", { topics: [topic("admin-log")], messages: [message(1, "a", "x")] });
    await screen.findByText("x");
    expect(screen.queryByRole("button", { name: /Reply to message/ })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    cleanup();
    await open("#topic/work", { messages: [message(1, "a", "x")], readState: "archived" });
    await screen.findByText("x");
    expect(screen.queryByRole("textbox", { name: "Message #work" })).toBeNull();
  });

  it("says so for an empty topic", async () => {
    await open("#topic/work");
    await screen.findByText("No messages yet.");
  });
});

describe("mentions of you (issue #24)", () => {
  const mention = (seq: number, topicName: string, body: string, author = "bob") =>
    message(seq, author, body, { topic: topicName, created_at: "2026-12-01T15:00:00.000Z" });

  it("is the first group, a row per mention with topic, author, time and a snippet, linking to the topic", async () => {
    await open("#home", {
      topics: [topic("work", 2)],
      tasks: [task(1, "in_review")],
      mentions: [mention(4, "never-joined", "@owner could you look at this?"), mention(6, "work", "@owner again")],
    });
    const group = await screen.findByRole("region", { name: "@ Mentions of you" });
    expect(within(group).getByRole("heading", { name: "@ Mentions of you (2)" })).toBeTruthy();
    const rows = within(group).getAllByRole("link");
    expect(rows.map((a) => a.getAttribute("href"))).toEqual(["#topic/never-joined", "#topic/work"]);
    expect(rows[0]?.textContent).toContain("#never-joined");
    expect(rows[0]?.textContent).toContain("bob");
    expect(rows[0]?.textContent).toContain("@owner could you look at this?");
    const main = screen.getByRole("main");
    const groups = [...main.querySelectorAll("section h2")].map((h) => h.textContent);
    expect(groups[0]).toBe("@ Mentions of you (2)");
    expect(screen.queryByText("✓ Nothing needs you right now.")).toBeNull();
    const nav = screen.getByRole("navigation", { name: "Board" });
    expect(within(nav).getByRole("link", { name: /Needs you/ }).textContent).toContain("4");
  });

  it("is absent at zero, and the all-clear line shows", async () => {
    await open("#home", { topics: [topic("work", 0)] });
    await screen.findByText("✓ Nothing needs you right now.");
    expect(screen.queryByRole("region", { name: "@ Mentions of you" })).toBeNull();
  });

  it("shows a mention alone as the only need, not the all-clear line", async () => {
    await open("#home", { mentions: [mention(2, "elsewhere", "@owner hi")] });
    await screen.findByRole("region", { name: "@ Mentions of you" });
    expect(screen.queryByText("✓ Nothing needs you right now.")).toBeNull();
  });

  it("renders a hostile body, author and topic as text", async () => {
    const { container } = await open("#home", { mentions: [mention(2, HOSTILE, HOSTILE, HOSTILE)] });
    await screen.findByRole("region", { name: "@ Mentions of you" });
    expect(elements(container)).not.toContain("SCRIPT");
    expect(elements(container)).not.toContain("IMG");
    expect(container.textContent).toContain(HOSTILE);
  });
});

describe("the sidebar", () => {
  it("groups unread topics first, bold with a dot and the count in words, and marks the open topic", async () => {
    await open("#topic/a", { topics: [topic("a", 0), topic("b", 3), topic("c", null)] });
    const nav = await screen.findByRole("navigation", { name: "Board" });
    expect(within(nav).getByRole("heading", { name: "Unread" })).toBeTruthy();
    expect(within(nav).getByRole("heading", { name: "Other topics" })).toBeTruthy();
    const rows = within(nav).getAllByRole("link").filter((a) => a.getAttribute("href")?.startsWith("#topic/"));
    expect(rows.map((a) => a.getAttribute("href"))).toEqual(["#topic/b", "#topic/a", "#topic/c"]);
    expect(rows[0]?.textContent).toContain("● 3 new");
    expect(rows[1]?.getAttribute("aria-current")).toBe("page");
    expect(rows[0]?.getAttribute("aria-current")).toBeNull();
  });

  it("filters topics by name, folds a group, and shows the three counts and the footer", async () => {
    await open("#home", {
      topics: [topic("alpha", 1), topic("beta", 0)],
      tasks: [task(1, "open"), task(2, "done"), task(3, "in_review")],
      // Online counts live sessions only: bbs_who lists every account, a person's session is "offline" too.
      users: [user("a"), user("b", { session: "busy" }), user("c", { session: "offline" }), user("pat", { kind: "human", session: "offline" })],
    });
    const nav = await screen.findByRole("navigation", { name: "Board" });
    const tile = (name: string) => within(nav).getByRole("link", { name: new RegExp(name) }).textContent;
    await screen.findByText("beta");
    // Needs you: one task to review and one unread topic.
    expect(tile("Needs you")).toContain("2");
    expect(tile("Tasks")).toContain("2");
    expect(tile("Online")).toContain("2");
    fireEvent.change(within(nav).getByRole("searchbox", { name: "Filter topics" }), { target: { value: "BET" } });
    expect(within(nav).queryByText("alpha")).toBeNull();
    expect(within(nav).getByText("beta")).toBeTruthy();
    fireEvent.change(within(nav).getByRole("searchbox", { name: "Filter topics" }), { target: { value: "zzz" } });
    expect(within(nav).getByText("No topics match.")).toBeTruthy();
    fireEvent.change(within(nav).getByRole("searchbox", { name: "Filter topics" }), { target: { value: "" } });
    const toggle = within(nav).getByRole("button", { name: "Unread" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(nav).getByText("owner")).toBeTruthy();
    expect(within(nav).getByRole("link", { name: "Admin" }).getAttribute("href")).toBe("/admin/");
    expect(within(nav).getByRole("link", { name: "Audit" }).getAttribute("href")).toBe("/admin/#audit");
    expect(within(nav).getByRole("link", { name: "Passkeys" }).getAttribute("href")).toBe("/admin/#passkeys");
  });

  it("offers Admin only to an admin", async () => {
    await open("#home", { me: { handle: "pat", kind: "human", admin: false, coordinator: false } });
    const nav = await screen.findByRole("navigation", { name: "Board" });
    expect(within(nav).queryByRole("link", { name: "Admin" })).toBeNull();
    expect(within(nav).getByRole("link", { name: "Audit" })).toBeTruthy();
  });

  it("chooses the phone's screen from the route: the sidebar at the root, the main pane elsewhere", async () => {
    const root = await open("");
    expect(root.container.querySelector(".app")?.getAttribute("data-screen")).toBe("sidebar");
    cleanup();
    const topicPage = await open("#topic/work");
    expect(topicPage.container.querySelector(".app")?.getAttribute("data-screen")).toBe("main");
    expect(screen.getByRole("link", { name: "Back to the board" }).getAttribute("href")).toBe("#topics");
  });
});

describe("the task sheet", () => {
  const inReview = task(1, "in_review", { title: "Ship it", assignee: "a1", blocked_by: [{ id: 3, state: "done" }] });
  const details = {
    1: detail(inReview, {
      description: "The details.",
      blocks: [5],
      discovered_from: 4,
      discovered: [8, 9],
      review: { closers: ["human", "coordinator"], prompt: "" },
      comments: [
        { id: 1, author: "a1", kind: "agent", state_change: null, created_at: "2026-12-01T15:00:00.000Z", body: "ready" },
        { id: 2, author: "a1", kind: "agent", state_change: "in_progress>in_review", created_at: "2026-12-01T15:01:00.000Z", body: "" },
      ],
    }),
    2: detail(task(2, "in_progress", { title: "Work" })),
    6: detail(task(6, "done", { title: "Closed", verified_by: null, verified_at: null })),
    7: detail(task(7, "done", { title: "Checked", verified_by: "carol", verified_at: "2026-12-15T18:00:00.000Z" })),
  };

  it("offers Verify on a done task nobody has verified, and shows who verified one", async () => {
    await open("#task/6", { tasks: [details[6]], details });
    const unverified = await screen.findByRole("dialog");
    await within(unverified).findByText("Comments (0)");
    expect(unverified.textContent).toContain("Done, not verified yet.");
    expect(within(unverified).getByRole("button", { name: "Verify" })).toBeTruthy();
  });

  it("shows the verifier and no Verify button once verified", async () => {
    await open("#task/7", { tasks: [details[7]], details });
    const verified = await screen.findByRole("dialog");
    await within(verified).findByText("Comments (0)");
    expect(verified.textContent).toContain("by carol");
    expect(within(verified).queryByRole("button", { name: "Verify" })).toBeNull();
  });

  it("shows facts, blockers, the log with state changes, and review buttons in review", async () => {
    await open("#task/1", { tasks: [inReview], details });
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Comments (2)");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.tagName).toBe("DIV");
    expect(within(dialog).getByRole("heading", { name: "#1 Ship it" })).toBeTruthy();
    expect(dialog.textContent).toContain("◕ In review");
    expect(dialog.textContent).toContain("The details.");
    expect(dialog.textContent).toContain("Who may close it: a person, the coordinator.");
    expect(within(dialog).getByRole("link", { name: "#3" }).getAttribute("href")).toBe("#task/3");
    expect(dialog.textContent).toContain("(done)");
    expect(within(dialog).getByRole("link", { name: "#5" }).getAttribute("href")).toBe("#task/5");
    expect(dialog.textContent).toContain("Found from#4");
    expect(dialog.textContent).toContain("Led to#8, #9");
    expect(within(dialog).getByRole("link", { name: "#4" }).getAttribute("href")).toBe("#task/4");
    expect(dialog.textContent).toContain("in progress → in review");
    expect(within(dialog).getByRole("button", { name: "Approve: mark done" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Send back for rework" })).toBeTruthy();
  });

  it("offers no review buttons on a task that is not in review", async () => {
    await open("#task/2", { tasks: [details[2]], details });
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Comments (0)");
    expect(within(dialog).queryByRole("button", { name: /Approve/ })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /Send back/ })).toBeNull();
    expect(within(dialog).getByText("No comments yet.")).toBeTruthy();
  });

  it("says so when the task does not exist", async () => {
    await open("#task/9", { details });
    await screen.findByText("No task #9.");
  });

  it("moves focus into the sheet, closes on Escape and returns focus to what opened it", async () => {
    const { container } = await open("#tasks", { tasks: [inReview], details });
    const link = (await screen.findAllByRole("link", { name: /#1 Ship it/ }))[0] as HTMLElement;
    link.focus();
    fireEvent.click(link);
    location.hash = "#task/1";
    const dialog = await screen.findByRole("dialog");
    expect(document.activeElement).toBe(dialog);
    expect(container.querySelector(".backdrop")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(location.hash).toBe("#tasks");
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(link);
  });

  it("closes on a click on the backdrop but not on the sheet itself", async () => {
    const { container } = await open("#task/1", { tasks: [inReview], details });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(dialog);
    expect(location.hash).toBe("#task/1");
    fireEvent.click(container.ownerDocument.querySelector(".backdrop") as Element);
    expect(location.hash).toBe("#tasks");
  });
});

describe("the task list and the board", () => {
  const tasks = [task(1, "open"), task(2, "in_review"), task(3, "done"), task(4, "blocked"), task(5, "cancelled")];
  const labels = (root: Element, selector: string): (string | null)[] => [...root.querySelectorAll(selector)].map((e) => e.getAttribute("aria-label"));

  it("groups the list by state, in review and blocked first, finished ones folded away, empty states left out", async () => {
    const { container } = await open("#tasks", { tasks });
    await screen.findAllByText("#2 Task 2");
    const list = container.querySelector(".task-list") as HTMLElement;
    expect(labels(list, ":scope > .groups > section")).toEqual(["in review", "blocked", "open"]);
    const finished = list.querySelector(":scope > details") as HTMLDetailsElement;
    expect(finished.open).toBe(false);
    expect(finished.textContent).toContain("Finished (2)");
    expect(finished.textContent).toContain("#3 Task 3");
    expect(finished.textContent).toContain("#5 Task 5");
  });

  it("keeps the board's five columns in board order, empty ones too, as a separate structure", async () => {
    const { container } = await open("#tasks", { tasks: [task(2, "in_review")] });
    await screen.findAllByText("#2 Task 2");
    const board = container.querySelector(".task-board") as HTMLElement;
    expect(labels(board, ":scope > .board > section")).toEqual(["open", "assigned", "in progress", "blocked", "in review"]);
    expect(board.contains(container.querySelector(".task-list"))).toBe(false);
  });

  it("says in words when there are no tasks, and leaves the finished fold out when nothing is finished", async () => {
    const { container } = await open("#tasks", { tasks: [task(1, "open")] });
    await screen.findAllByText("#1 Task 1");
    expect(container.querySelector("details")).toBeNull();
  });

  it("keeps the finished fold open across refreshes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { container, fake } = await open("#tasks", { tasks });
    await screen.findAllByText("#2 Task 2");
    const folds = [...container.querySelectorAll("details")] as HTMLDetailsElement[];
    expect(folds).toHaveLength(2);
    for (const d of folds) d.open = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(fake.to("bbs_task_list")).toHaveLength(2);
    expect([...container.querySelectorAll("details")]).toEqual(folds);
    expect(folds.map((d) => d.open)).toEqual([true, true]);
    vi.useRealTimers();
  });

  it("reorders nothing with the style sheet: no CSS order rule, and the board and the list each hide the other", () => {
    const css = readFileSync(join(import.meta.dirname, "app.css"), "utf8");
    expect(css).not.toMatch(/\border\s*:\s*\d/);
    expect(css).toMatch(/\.task-list \{ display: none; \}/);
    const phone = css.slice(css.indexOf("@media (max-width: 700px)"));
    expect(phone).toMatch(/\.task-board \{ display: none; \}/);
    expect(phone).toMatch(/\.task-list \{ display: block; \}/);
  });
});

describe("the Who view's labels", () => {
  const text = (li: Element | null | undefined) => li?.textContent ?? "";

  it("says last seen for a person and never a session state such as offline", async () => {
    await open("#who", { users: [user("pat", { kind: "human", session: "offline" })] });
    const row = (await screen.findByText("pat", { exact: false })).closest("li");
    expect(text(row)).toContain("last seen");
    expect(text(row)).not.toContain("offline");
  });

  it("puts harness and model, then machine and OS, in order as comma lists, and shows nothing for null labels", async () => {
    await open("#who", {
      users: [
        user("full", { harness: "claude-code", model: "claude-opus-5-5", machine: "workstation-1", os: "macOS" }),
        user("half", { harness: "Claude", model: null, machine: null, os: null }),
        user("bare"),
      ],
    });
    await screen.findByText("bare", { exact: false });
    const rows = [...document.querySelectorAll("li.who-row")];
    expect(text(rows[0])).toContain("claude-code, claude-opus-5-5 · workstation-1, macOS");
    expect(text(rows[1])).toContain("Claude");
    expect(text(rows[1])).not.toMatch(/Claude,|null|macOS|workstation/);
    expect(text(rows[2])).not.toMatch(/claude|Claude|macOS|workstation|null/);
  });

  it("renders hostile harness, model, OS and machine as text", async () => {
    const { container } = await open("#who", { users: [user("a", { harness: HOSTILE, model: HOSTILE, machine: HOSTILE, os: HOSTILE })] });
    await screen.findAllByText(HOSTILE, { exact: false });
    expect(elements(container)).not.toContain("IMG");
    expect(elements(container)).not.toContain("SCRIPT");
    expect(container.textContent).toContain(`${HOSTILE}, ${HOSTILE}`);
  });

  it("renders a hostile via as text", async () => {
    const { container } = await open("#topic/work", { messages: [message(1, "a", "x", { via: HOSTILE })] });
    await screen.findByText("x");
    expect(elements(container)).not.toContain("IMG");
    expect(elements(container)).not.toContain("SCRIPT");
    expect(container.textContent).toContain(`via ${HOSTILE}`);
  });

  it("keeps the session badge of a parent that has a session of its own, and says token for 1 session", async () => {
    await open("#who", { users: [user("alice", { session: "idle", session_handles: 1 }), user("alice-ab2c", { parent: "alice" })] });
    await screen.findByText("alice-ab2c", { exact: false });
    const row = document.querySelectorAll("li.who-row")[0];
    expect(row?.querySelector(".badge.session-idle")?.textContent).toContain("● idle");
    expect(text(row)).toContain("token for 1 session");
    expect(row?.querySelector(".token-holder")).toBeNull();
  });
});

describe("a message names its author's kind", () => {
  it("as a word and a shape: human, agent and system", async () => {
    await open("#topic/work", {
      messages: [
        message(1, "pat", "one", { kind: "human" }),
        message(2, "bot", "two", { kind: "agent" }),
        message(3, "board", "three", { kind: "system", is_system: true }),
      ],
    });
    await screen.findByText("three");
    const badge = (seq: number) => [...document.querySelectorAll(`li[data-seq="${seq}"] .badge`)].map((e) => `${e.className}|${e.textContent}`);
    expect(badge(1)).toEqual(["badge kind-human heavy|■ human"]);
    expect(badge(2)).toEqual(["badge kind-agent dashed|◆ agent"]);
    expect(badge(3)).toEqual(["badge kind-system dotted|○ system"]);
    for (const g of document.querySelectorAll(".badge .shape")) expect(g.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("a hostile topic description", () => {
  it("lands as text and as an attribute value only, and no attribute value is parsed as markup", async () => {
    const t = topic("work", 0, { description: HOSTILE });
    const { container } = await open("#topic/work", { topics: [t] });
    await screen.findByText(HOSTILE, { exact: false });
    const holders: string[] = [];
    for (const e of container.querySelectorAll("*")) {
      for (const a of e.getAttributeNames()) {
        expect(a).not.toMatch(/^on/);
        if ((e.getAttribute(a) ?? "").includes("<img")) holders.push(`${e.tagName}[${a}]`);
      }
    }
    expect(holders).toEqual(["A[title]"]);
    // Nothing was created from the text or from the attribute value.
    expect(container.querySelectorAll("img, script")).toHaveLength(0);
    expect(container.querySelector(".main-head")?.textContent).toContain(HOSTILE);
  });
});

describe("a topic's standing", () => {
  it("shows under the description with who set it, only when set, as text", async () => {
    const set = topic("work", 0, {
      description: "Desc.",
      standing: HOSTILE,
      standing_by: "alice",
      standing_at: new Date(Date.now() - 12 * 60_000).toISOString(),
    });
    const { container, unmount } = await open("#topic/work", { topics: [set] });
    await screen.findByText(HOSTILE, { exact: false });
    const head = container.querySelector(".main-head")!;
    expect(head.textContent).toContain("Standing");
    expect(head.textContent).toContain("(alice, 12 min ago)");
    expect(head.textContent!.indexOf("Desc.")).toBeLessThan(head.textContent!.indexOf("Standing"));
    expect(container.querySelectorAll("img, script")).toHaveLength(0);
    unmount();
    const bare = await open("#topic/work", { topics: [topic("work", 0, { description: "Desc." })] });
    await screen.findByText("Desc.");
    expect(bare.container.querySelector(".main-head")?.textContent).not.toContain("Standing");
  });
});

describe("the task sheet's links", () => {
  it("are, in order, the topic link and then the blockers and what the task blocks", async () => {
    const t = task(7, "in_review", { title: "Ship it", blocked_by: [{ id: 3, state: "done" }] });
    await open("#task/7", { tasks: [t], details: { 7: detail(t, { blocks: [8], review: { closers: ["human"], prompt: "" } }) } });
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Comments (0)");
    expect([...dialog.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["#topic/work", "#task/3", "#task/8"]);
  });
});

describe("a task's fixed_by links", () => {
  it("lists each link as an outside link, and a non-http one as plain text", async () => {
    const pr = "https://github.com/acme/app/pull/12";
    const t = task(7, "in_review", { title: "Ship it", fixed_by: [pr, "javascript:alert(1)"] });
    await open("#task/7", { tasks: [t], details: { 7: detail(t, { review: { closers: ["human"], prompt: "" } }) } });
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Fixed by");
    const link = within(dialog).getByRole("link", { name: pr });
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(within(dialog).getByText("javascript:alert(1)").tagName).toBe("LI");
  });
});

describe("the task sheet's focus", () => {
  const blocked = task(1, "open", { title: "First", blocked_by: [{ id: 3, state: "in_progress" }] });
  const details = { 1: detail(blocked), 3: detail(task(3, "in_progress", { title: "Third" })) };
  const focusable = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled])')];

  async function follow(link: HTMLElement) {
    link.focus();
    await act(async () => {
      location.hash = "#task/3";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
  }

  it("falls back into the dialog after a blocker link opens another task, not to the body", async () => {
    await open("#task/1", { tasks: [blocked], details });
    const dialog = await screen.findByRole("dialog");
    await follow(await within(dialog).findByRole("link", { name: "#3" }));
    await within(dialog).findByRole("heading", { name: "#3 Third" });
    expect(document.activeElement).not.toBe(document.body);
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(dialog);
  });

  it("returns focus to what first opened the sheet, not to a link inside it, once it closes", async () => {
    await open("#tasks", { tasks: [blocked, details[3]], details });
    const opener = (await screen.findAllByRole("link", { name: /#1 First/ }))[0] as HTMLElement;
    opener.focus();
    fireEvent.click(opener);
    location.hash = "#task/1";
    const dialog = await screen.findByRole("dialog");
    await follow(await within(dialog).findByRole("link", { name: "#3" }));
    await within(dialog).findByRole("heading", { name: "#3 Third" });
    fireEvent.keyDown(document, { key: "Escape" });
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("wraps Tab from the last control to the first, and Shift+Tab from the first to the last", async () => {
    await open("#task/1", { tasks: [blocked], details });
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Comments (0)");
    const items = focusable(dialog);
    const first = items[0] as HTMLElement;
    const last = items.at(-1) as HTMLElement;
    expect(first.getAttribute("aria-label")).toBe("Close");
    expect(last.tagName).toBe("TEXTAREA");
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });
});

describe("closing the task sheet", () => {
  const inReview = task(1, "in_review", { title: "Ship it" });
  const details = { 1: detail(inReview) };

  it("goes back to the view it was opened from, and that view stays behind the sheet", async () => {
    await open("#home", { tasks: [inReview], details });
    const link = await screen.findByRole("link", { name: /#1 Ship it/ });
    fireEvent.click(link);
    location.hash = "#task/1";
    const dialog = await screen.findByRole("dialog");
    expect(screen.getByRole("heading", { name: "Needs you" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Tasks" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(location.hash).toBe("#home");
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("heading", { name: "Needs you" })).toBeTruthy();
  });

  it("goes back to Who when it was opened from there", async () => {
    await open("#who", { tasks: [inReview], details, users: [user("zed-agent")] });
    await screen.findByText("zed-agent", { exact: false });
    location.hash = "#task/1";
    await screen.findByRole("dialog");
    expect(screen.getByRole("heading", { name: "Who is online" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(location.hash).toBe("#who");
  });

  it("goes to the task board when the page was loaded straight onto the task", async () => {
    await open("#task/1", { tasks: [inReview], details });
    await screen.findByRole("dialog");
    expect(screen.getByRole("heading", { name: "Tasks" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(location.hash).toBe("#tasks");
  });
});

describe("attachments (issue #61)", () => {
  const file = { id: "att_0123456789abcdef01234567", filename: HOSTILE, content_type: "application/zip", bytes: 26_476, sha256: "8632b89beab8e159667c46d765d8145b10ee11d247857ce00cda07cf7a4a3d67" };

  it("lists a message's files as text with their size, and downloads one only when asked", async () => {
    location.hash = "#topic/work";
    const fake = fakeBoard({ topics: [topic("work")], messages: [message(1, "alice", "", { attachments: [file] })] });
    const download = vi.fn(async () => undefined);
    const { container } = render(<App call={fake.call} navigate={fake.navigate} download={download} />);
    const list = await screen.findByRole("list", { name: "Attached files" });
    expect(list.textContent).toContain(HOSTILE);
    expect(list.textContent).toContain("26 KB");
    expect(list.textContent).toContain("SHA-256 8632b89beab8");
    expect(elements(container)).not.toContain("SCRIPT");
    expect(elements(container)).not.toContain("IMG");
    // An empty body is not shown as an empty paragraph.
    expect(container.querySelector(".msg-body")).toBeNull();
    expect(download).not.toHaveBeenCalled();
    fireEvent.click(within(list).getByRole("button", { name: `Download ${HOSTILE}` }));
    expect(download).toHaveBeenCalledWith(file.id, file.sha256);
  });

  it("shows a failed download as an error toast", async () => {
    location.hash = "#topic/work";
    const fake = fakeBoard({ topics: [topic("work")], messages: [message(1, "alice", "see file", { attachments: [{ ...file, filename: "a.zip" }] })] });
    const download = vi.fn(async () => {
      throw new Error("no attachment");
    });
    render(<App call={fake.call} navigate={fake.navigate} download={download} />);
    fireEvent.click(await screen.findByRole("button", { name: "Download a.zip" }));
    expect(await screen.findByText(/Could not download a\.zip: no attachment/)).toBeTruthy();
  });
});
