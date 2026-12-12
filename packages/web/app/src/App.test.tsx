// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

// The app's behavior: signing in and out, posting, replying, task actions,
// feedback, and the refresh loop. The board is a fake (testing/fakeBoard.ts)
// and the navigation function is injected, so a test can observe where the
// page would go.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { BoardError, SignedOut, Unreachable } from "./api.ts";
import { detail, fakeBoard, message, task, topic } from "./testing/fakeBoard.ts";
import type { FakeData } from "./testing/fakeBoard.ts";

afterEach(() => {
  cleanup();
  location.hash = "";
  vi.useRealTimers();
  Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
});

/** A toast's text: both live regions are on the page from the start, so wait for the one that holds text. */
const toastText = (role: "status" | "alert") =>
  waitFor(() => {
    const text = screen.getByRole(role).textContent ?? "";
    expect(text).not.toBe("");
    return text;
  });

type Handlers = Parameters<typeof fakeBoard>[1];

function start(hash: string, data: Partial<FakeData> = {}, handlers: Handlers = {}) {
  location.hash = hash;
  const fake = fakeBoard(data, handlers);
  const view = render(<App call={fake.call} navigate={fake.navigate} />);
  return { fake, ...view };
}

describe("signing in and out", () => {
  it("shows Loading… until the first read", async () => {
    start("#tasks");
    expect(screen.getByText("Loading…")).toBeTruthy();
    await screen.findByRole("navigation", { name: "Board" });
  });

  it("goes to /signin when there is no session", async () => {
    const { fake } = start("", { signedIn: false });
    await waitFor(() => expect(fake.navigate).toHaveBeenCalledWith("/signin"));
    expect(fake.to("bbs_whoami")).toHaveLength(0);
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  // /signin sees a live session and returns, so going there would loop: the page says so and offers a sign-out.
  it("says so, with a Sign out button, when the board does not answer as a person, and does not go to /signin", async () => {
    const { fake } = start("", { me: { handle: "bot", kind: "agent", admin: false, coordinator: false } });
    await screen.findByText("The board did not answer as a person. Sign out and try again.");
    expect(fake.navigate).not.toHaveBeenCalled();
    expect(screen.queryByRole("navigation")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(fake.navigate).toHaveBeenCalledWith("/signin"));
    expect(fake.to("bbs_web_sign_out")).toHaveLength(1);
  });

  it("goes to /signin when any call answers 401, and does not show it as an error", async () => {
    const { fake } = start("", {}, {
      bbs_task_list: () => {
        throw new SignedOut("signed out");
      },
    });
    await waitFor(() => expect(fake.navigate).toHaveBeenCalledWith("/signin"));
    expect(screen.getByRole("alert").textContent).toBe("");
  });

  it("says so, with a way to retry, when the board cannot be reached at load", async () => {
    let fail = true;
    const { fake } = start("", {}, {
      "web/session": () => {
        if (fail) throw new Error("network down");
        return { signed_in: true };
      },
    });
    await screen.findByText(/The board could not be reached: network down/);
    expect(fake.navigate).not.toHaveBeenCalled();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("navigation", { name: "Board" });
  });

  it("signs out: ends the session on the board, then goes to /signin", async () => {
    const { fake } = start("");
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(fake.navigate).toHaveBeenCalledWith("/signin"));
    expect(fake.to("bbs_web_sign_out")).toHaveLength(1);
  });

  it("stays put and says so when signing out fails", async () => {
    const { fake } = start("", {}, {
      bbs_web_sign_out: () => {
        throw new BoardError("board is busy", "internal", 500);
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await toastText("alert")).toContain("Not signed out: board is busy");
    expect(fake.navigate).not.toHaveBeenCalled();
  });

  it.each([
    ["#admin", "/admin/"],
    ["#audit", "/admin/#audit"],
    ["#passkeys", "/admin/#passkeys"],
  ])("sends the old link %s to %s", async (hash, to) => {
    const { fake } = start(hash);
    await waitFor(() => expect(fake.navigate).toHaveBeenCalledWith(to));
  });
});

describe("posting", () => {
  const messages = [message(1, "alice", "first idea")];

  it("posts one message, clears the box and confirms with a status toast", async () => {
    const { fake } = start("#topic/work", { messages });
    const box = await screen.findByRole("textbox", { name: "Message #work" });
    fireEvent.change(box, { target: { value: "hello there" } });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    expect(await toastText("status")).toContain("Posted to #work");
    expect(fake.to("bbs_post").map((c) => c.args)).toEqual([{ topic: "work", body: "hello there" }]);
    expect((box as HTMLTextAreaElement).value).toBe("");
  });

  it("posts nothing for an empty box", async () => {
    const { fake } = start("#topic/work", { messages });
    await screen.findByRole("textbox", { name: "Message #work" });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    fireEvent.submit(screen.getByRole("textbox", { name: "Message #work" }).closest("form") as HTMLFormElement);
    expect(fake.to("bbs_post")).toHaveLength(0);
  });

  it.each([
    ["Cmd-Return", { metaKey: true }],
    ["Ctrl-Return", { ctrlKey: true }],
  ])("%s in the box posts once and clears it", async (_name, mod) => {
    const { fake } = start("#topic/work", { messages });
    const box = await screen.findByRole("textbox", { name: "Message #work" });
    fireEvent.change(box, { target: { value: "from the keyboard" } });
    fireEvent.keyDown(box, { key: "Enter", ...mod });
    expect(await toastText("status")).toContain("Posted to #work");
    expect(fake.to("bbs_post").map((c) => c.args)).toEqual([{ topic: "work", body: "from the keyboard" }]);
    expect((box as HTMLTextAreaElement).value).toBe("");
  });

  it("does not post on plain Return or Shift-Return", async () => {
    const { fake } = start("#topic/work", { messages });
    const box = await screen.findByRole("textbox", { name: "Message #work" });
    fireEvent.change(box, { target: { value: "still typing" } });
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(fake.to("bbs_post")).toHaveLength(0);
    expect((box as HTMLTextAreaElement).value).toBe("still typing");
  });

  it("does not post on Cmd-Return with an empty or blank box", async () => {
    const { fake } = start("#topic/work", { messages });
    const box = await screen.findByRole("textbox", { name: "Message #work" });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    fireEvent.change(box, { target: { value: "  \n " } });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    expect(fake.to("bbs_post")).toHaveLength(0);
  });

  it("replies to a message with reply_to, then clears the reply", async () => {
    const { fake } = start("#topic/work", { messages });
    fireEvent.click(await screen.findByRole("button", { name: "Reply to message 1" }));
    expect(screen.getByText(/Replying to @alice: first idea/)).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Message #work" }), { target: { value: "agreed" } });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    await toastText("status");
    expect(fake.to("bbs_post").map((c) => c.args)).toEqual([{ topic: "work", body: "agreed", reply_to: 1 }]);
    expect(screen.queryByText(/Replying to/)).toBeNull();
  });

  it("can drop a reply without posting", async () => {
    start("#topic/work", { messages });
    fireEvent.click(await screen.findByRole("button", { name: "Reply to message 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel reply" }));
    expect(screen.queryByText(/Replying to/)).toBeNull();
  });

  it("shows a failed post as an alert and leaves the typed text in its box", async () => {
    start("#topic/work", { messages }, {
      bbs_post: () => {
        throw new BoardError("you are muted", "muted", 403);
      },
    });
    const box = (await screen.findByRole("textbox", { name: "Message #work" })) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "keep me" } });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    expect(await toastText("alert")).toContain("Not posted: you are muted");
    expect(box.value).toBe("keep me");
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("sends one post at a time", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { fake } = start("#topic/work", { messages }, { bbs_post: () => gate.then(() => ({})) });
    const box = await screen.findByRole("textbox", { name: "Message #work" });
    fireEvent.change(box, { target: { value: "once" } });
    const form = box.closest("form") as HTMLFormElement;
    fireEvent.submit(form);
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(fake.to("bbs_post")).toHaveLength(1);
    await act(async () => {
      release();
      await gate;
    });
    await toastText("status");
    expect(fake.to("bbs_post")).toHaveLength(1);
  });
});

describe("task actions", () => {
  const review = task(1, "in_review", { title: "Ship it" });
  const details = { 1: detail(review, { review: { closers: ["human"], prompt: "" } }) };

  it("approves a task in review and confirms with a status toast", async () => {
    const { fake } = start("#task/1", { tasks: [review], details });
    fireEvent.click(await screen.findByRole("button", { name: "Approve: mark done" }));
    expect(await toastText("status")).toContain("Task #1 marked done");
    expect(fake.to("bbs_task_update").map((c) => c.args)).toEqual([{ task: 1, state: "done" }]);
  });

  it("sends a task back for rework", async () => {
    const { fake } = start("#task/1", { tasks: [review], details });
    fireEvent.click(await screen.findByRole("button", { name: "Send back for rework" }));
    await toastText("status");
    expect(fake.to("bbs_task_update").map((c) => c.args)).toEqual([{ task: 1, state: "in_progress" }]);
  });

  it("shows a refused change as an alert", async () => {
    start("#task/1", { tasks: [review], details }, {
      bbs_task_update: () => {
        throw new BoardError("you cannot review your own task", "forbidden", 403);
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Approve: mark done" }));
    expect(await toastText("alert")).toContain("Not changed: you cannot review your own task");
    // The buttons are usable again.
    await waitFor(() => expect((screen.getByRole("button", { name: "Approve: mark done" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("disables the buttons while an action is in flight, so a second tap does nothing", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { fake } = start("#task/1", { tasks: [review], details }, { bbs_task_update: () => gate.then(() => ({})) });
    const approve = await screen.findByRole("button", { name: "Approve: mark done" });
    fireEvent.click(approve);
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(true));
    fireEvent.click(approve);
    expect(fake.to("bbs_task_update")).toHaveLength(1);
    await act(async () => {
      release();
      await gate;
    });
    await toastText("status");
  });

  it("comments on a task, clears the box and confirms", async () => {
    const { fake } = start("#task/1", { tasks: [review], details });
    const box = (await screen.findByRole("textbox", { name: "Comment on this task" })) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "  looks good  " } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    expect(await toastText("status")).toContain("Comment added to task #1");
    expect(fake.to("bbs_task_comment").map((c) => c.args)).toEqual([{ task: 1, body: "looks good" }]);
    expect(box.value).toBe("");
  });

  it("keeps the comment in its box when it fails", async () => {
    start("#task/1", { tasks: [review], details }, {
      bbs_task_comment: () => {
        throw new BoardError("task is closed", "closed", 409);
      },
    });
    const box = (await screen.findByRole("textbox", { name: "Comment on this task" })) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "try again" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    expect(await toastText("alert")).toContain("Not commented: task is closed");
    expect(box.value).toBe("try again");
  });

  it("does not carry a draft comment to another task", async () => {
    start("#task/1", { tasks: [review], details: { ...details, 2: detail(task(2, "open")) } });
    const box = (await screen.findByRole("textbox", { name: "Comment on this task" })) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "draft" } });
    await act(async () => {
      location.hash = "#task/2";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await screen.findByRole("heading", { name: "#2 Task 2" });
    expect((screen.getByRole("textbox", { name: "Comment on this task" }) as HTMLTextAreaElement).value).toBe("");
  });
});

describe("the refresh loop", () => {
  async function ticked(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it("re-reads the view on screen every 5 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { fake } = start("#who");
    await screen.findByRole("navigation", { name: "Board" });
    await waitFor(() => expect(fake.to("bbs_who")).toHaveLength(1));
    await ticked(5000);
    expect(fake.to("bbs_who")).toHaveLength(2);
    await ticked(5000);
    expect(fake.to("bbs_who")).toHaveLength(3);
  });

  it("skips its turn while the tab is hidden and re-reads at once when it comes back", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { fake } = start("#who");
    await waitFor(() => expect(fake.to("bbs_who")).toHaveLength(1));
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    await ticked(15_000);
    expect(fake.to("bbs_who")).toHaveLength(1);
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(fake.to("bbs_who")).toHaveLength(2));
  });

  it("skips its turn while a post is in flight", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { fake } = start("#topic/work", { messages: [message(1, "a", "x")] }, { bbs_post: () => gate.then(() => ({})) });
    const box = await screen.findByRole("textbox", { name: "Message #work" });
    await waitFor(() => expect(fake.to("bbs_read")).toHaveLength(1));
    fireEvent.change(box, { target: { value: "slow" } });
    fireEvent.submit(box.closest("form") as HTMLFormElement);
    await ticked(10_000);
    expect(fake.to("bbs_read")).toHaveLength(1);
    await act(async () => {
      release();
      await gate;
    });
    await waitFor(() => expect(fake.to("bbs_read")).toHaveLength(2));
  });

  it("reads the topic's own row from the board read: one refresh in an open topic is bbs_topics, bbs_task_list, bbs_mentions and bbs_read", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { fake } = start("#topic/work", { messages: [message(1, "a", "x")] });
    await screen.findByRole("textbox", { name: "Message #work" });
    expect(fake.to("bbs_topics")).toHaveLength(1);
    const before = fake.calls.length;
    await ticked(5000);
    await waitFor(() => expect(fake.to("bbs_read")).toHaveLength(2));
    expect(fake.calls.slice(before).map((c) => c.tool).sort()).toEqual(["bbs_mentions", "bbs_read", "bbs_task_list", "bbs_topics"]);
  });

  it("reads bbs_who on every refresh while the Who view is open, and otherwise only when the last read is 30 seconds old", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const { fake } = start("#tasks");
    await waitFor(() => expect(fake.to("bbs_who")).toHaveLength(1));
    await ticked(25_000);
    expect(fake.to("bbs_topics")).toHaveLength(6);
    expect(fake.to("bbs_who")).toHaveLength(1);
    await ticked(5000);
    expect(fake.to("bbs_who")).toHaveLength(2);
    // Opening the Who view reads the people at once, then on every refresh.
    await act(async () => {
      location.hash = "#who";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await waitFor(() => expect(fake.to("bbs_who")).toHaveLength(3));
    await ticked(5000);
    expect(fake.to("bbs_who")).toHaveLength(4);
    await ticked(5000);
    expect(fake.to("bbs_who")).toHaveLength(5);
  });

  it("keeps the last good data and says one line when a refresh gets no answer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let down = false;
    const bob = { handle: "bob", kind: "agent", role: "", status: "active", session: "idle", coordinator: false, admin: false, last_seen: null, harness: null };
    start("#who", { users: [bob] }, {
      bbs_who: () => {
        if (down) throw new Unreachable("the board could not be reached");
        return { users: [bob] };
      },
    });
    await screen.findByText("bob", { exact: false });
    down = true;
    await ticked(5000);
    const notice = await screen.findByText(/The board could not be reached\. Showing the last data\./);
    expect(notice).toBeTruthy();
    expect(screen.getByText("bob", { exact: false })).toBeTruthy();
    down = false;
    await ticked(5000);
    await waitFor(() => expect(screen.queryByText(/could not be reached/)).toBeNull());
  });

  it("shows the board's own message when a read is refused, and keeps the last data", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let refuse = false;
    const bob = { handle: "bob", kind: "agent", role: "", status: "active", session: "idle", coordinator: false, admin: false, last_seen: null, harness: null };
    start("#who", { users: [bob] }, {
      bbs_who: () => {
        if (refuse) throw new BoardError("who is busy", "internal", 500);
        return { users: [bob] };
      },
    });
    await screen.findByText("bob", { exact: false });
    refuse = true;
    await ticked(5000);
    await screen.findByText("Could not read: who is busy. Showing the last data.", { exact: false });
    expect(screen.queryByText(/could not be reached/)).toBeNull();
  });

  it("shows a topic's not-found message, with no data to show", async () => {
    start("#topic/work", {}, {
      bbs_read: () => {
        throw new BoardError("no such topic: work", "not_found", 404);
      },
    });
    const notice = await screen.findByText(/Could not read: no such topic: work\./);
    expect(notice.textContent).not.toContain("Showing the last data");
    expect(notice.textContent).not.toContain("could not be reached");
  });
});

describe("read marks", () => {
  it("marks a topic read once as its newest message appears, not on every refresh", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { fake } = start("#topic/work", { topics: [topic("work", 2)], messages: [message(1, "a", "x"), message(2, "a", "y")] });
    await waitFor(() => expect(fake.to("bbs_topic_mark_read")).toHaveLength(1));
    // The sidebar's count clears at once, without waiting for the next read of the topic list.
    const nav = screen.getByRole("navigation", { name: "Board" });
    await waitFor(() => expect(within(nav).queryByText(/new$/)).toBeNull());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fake.to("bbs_read").length).toBeGreaterThan(1);
    expect(fake.to("bbs_topic_mark_read")).toHaveLength(1);
  });
});

describe("mentions that cannot be read or shown (issue #24)", () => {
  it("still shows the board when bbs_mentions fails, with no mentions group", async () => {
    start("#home", { topics: [topic("work", 2)], tasks: [task(1, "in_progress", { assignee: "owner" })] }, {
      bbs_mentions: () => {
        throw new BoardError("unknown tool: bbs_mentions", "not_found", 404);
      },
    });
    await screen.findByRole("heading", { name: "Needs you" });
    // The heading is there before the first poll answers: wait for the data itself.
    expect(await screen.findByRole("link", { name: /#1 Task 1/ })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "@ Mentions of you" })).toBeNull();
    expect(screen.queryByText(/Could not read/)).toBeNull();
  });

  it("makes no mark for a person not in the topic while a mention is older than the tail window", async () => {
    const old = message(3, "a", "@owner old one", { topic: "work" });
    const { fake } = start("#topic/work", {
      topics: [topic("work", null, { level: "none" })],
      mentions: [old],
    }, {
      bbs_read: () => ({ messages: [message(150, "a", "newest"), message(151, "a", "newer")], state: "active", more_before: true }),
    });
    await screen.findByText("newer");
    await act(async () => {});
    expect(fake.to("bbs_topic_mark_read")).toHaveLength(0);
    expect(fake.data.mentions).toHaveLength(1);
  });

  it("marks as before when the older mention is inside the window", async () => {
    const inside = message(150, "a", "@owner here", { topic: "work" });
    const { fake } = start("#topic/work", {
      topics: [topic("work", null, { level: "none" })],
      mentions: [inside],
    }, {
      bbs_read: () => ({ messages: [inside, message(151, "a", "newer")], state: "active", more_before: true }),
    });
    await waitFor(() => expect(fake.to("bbs_topic_mark_read")).toHaveLength(1));
    expect(fake.to("bbs_topic_mark_read")[0]?.args).toEqual({ topic: "work", through_seq: 151 });
  });
});

describe("read marks for a topic the person is not in (issue #24)", () => {
  it("marks a never-joined topic read once, and the mention leaves Needs you", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const mention = message(2, "a", "@owner look", { topic: "work" });
    const { fake } = start("#topic/work", {
      topics: [topic("work", null, { level: "none" })],
      messages: [message(1, "a", "x"), mention],
      mentions: [mention],
    });
    await waitFor(() => expect(fake.to("bbs_topic_mark_read")).toHaveLength(1));
    expect(fake.to("bbs_topic_mark_read")[0]?.args).toEqual({ topic: "work", through_seq: 2 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fake.to("bbs_read").length).toBeGreaterThan(1);
    expect(fake.to("bbs_topic_mark_read")).toHaveLength(1);
    // The mention is gone from the page at once, before the next poll could say so.
    await act(async () => {
      location.hash = "#home";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await screen.findByRole("heading", { name: "Needs you" });
    expect(screen.queryByRole("region", { name: "@ Mentions of you" })).toBeNull();
  });

  it("marks again only when the newest message advances", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { fake } = start("#topic/work", { topics: [topic("work", null, { level: "off" })], messages: [message(1, "a", "x")] });
    await waitFor(() => expect(fake.to("bbs_topic_mark_read")).toHaveLength(1));
    fake.data.messages = [message(1, "a", "x"), message(3, "a", "newer")];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    await waitFor(() => expect(fake.to("bbs_topic_mark_read")).toHaveLength(2));
    expect(fake.to("bbs_topic_mark_read")[1]?.args).toEqual({ topic: "work", through_seq: 3 });
  });

  it("marks nothing in a topic the person is in with no unread messages", async () => {
    const { fake } = start("#topic/work", { topics: [topic("work", 0)], messages: [message(1, "a", "x")] });
    await screen.findByText("x");
    await act(async () => {});
    expect(fake.to("bbs_topic_mark_read")).toHaveLength(0);
  });
});

describe("a hidden tab", () => {
  const hide = (hidden: boolean) => Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  const unreadTopic = { topics: [topic("work", 2)], messages: [message(1, "a", "x"), message(2, "a", "y")] };

  it("reads nothing at load, and reads at once when the tab shows", async () => {
    hide(true);
    const { fake } = start("#who");
    await screen.findByText("Loading…");
    await act(async () => {});
    expect(fake.to("bbs_who")).toHaveLength(0);
    expect(fake.to("bbs_topics")).toHaveLength(0);
    hide(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(fake.to("bbs_who")).toHaveLength(1));
  });

  it("a topic opened in a hidden tab makes no read and no read mark until the tab shows", async () => {
    const { fake } = start("#who", unreadTopic);
    await screen.findByRole("navigation", { name: "Board" });
    await waitFor(() => expect(fake.to("bbs_who")).toHaveLength(1));
    hide(true);
    await act(async () => {
      location.hash = "#topic/work";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await screen.findByRole("heading", { name: "#work" });
    await act(async () => {});
    expect(fake.to("bbs_read")).toHaveLength(0);
    expect(fake.to("bbs_topic_mark_read")).toHaveLength(0);
    hide(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(fake.to("bbs_read")).toHaveLength(1));
    await waitFor(() => expect(fake.to("bbs_topic_mark_read")).toHaveLength(1));
  });

  it("moves no read mark when the topic was left while its read was in flight", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { fake } = start("#topic/work", unreadTopic, {
      bbs_read: () => gate.then(() => ({ messages: unreadTopic.messages, state: "active" })),
    });
    await waitFor(() => expect(fake.to("bbs_read")).toHaveLength(1));
    await act(async () => {
      location.hash = "#who";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await screen.findByRole("heading", { name: "Who is online" });
    await act(async () => {
      release();
      await gate;
    });
    await act(async () => {});
    expect(fake.to("bbs_topic_mark_read")).toHaveLength(0);
  });
});

describe("following a topic", () => {
  const sidebarRow = (name: string) => screen.getByRole("link", { name: new RegExp(`^#?${name}\\b`) });

  it("stops following a followed topic: one bbs_subscribe with off, then the not-following header and no count", async () => {
    const { fake } = start("#topic/work", { topics: [topic("work", 2), topic("other", 0)] });
    expect(await screen.findByText("Following.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop following" }));
    expect(await toastText("status")).toContain("Stopped following #work");
    expect(fake.to("bbs_subscribe").map((c) => c.args)).toEqual([{ topic: "work", level: "off" }]);
    expect(await screen.findByText("Not following: new messages here are not flagged.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Follow" })).toBeTruthy();
    expect(sidebarRow("work").textContent ?? "").not.toMatch(/new/);
  });

  it.each([
    ["off", "off" as const],
    ["none", "none" as const],
  ])("follows a topic at level %s with digest", async (_n, level) => {
    const { fake } = start("#topic/work", { topics: [topic("work", null, { level })] });
    expect(await screen.findByText("Not following: new messages here are not flagged.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Follow" }));
    expect(await toastText("status")).toContain("Following #work");
    expect(fake.to("bbs_subscribe").map((c) => c.args)).toEqual([{ topic: "work", level: "digest" }]);
    expect(await screen.findByText("Following.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop following" })).toBeTruthy();
  });

  it.each([
    ["Lobby", topic("Lobby")],
    ["admin-log", topic("admin-log")],
    ["an archived topic", topic("work", 0, { state: "archived" })],
  ])("offers no control for %s", async (_n, t) => {
    start(`#topic/${t.name}`, { topics: [t] });
    await screen.findByText(/Loading…|No messages yet\./);
    await waitFor(() => expect(screen.getByRole("heading", { name: `#${t.name}` })).toBeTruthy());
    expect(screen.queryByText("Following.")).toBeNull();
    expect(screen.queryByRole("button", { name: /Follow|Stop following/ })).toBeNull();
  });

  it("leaves the header as it was when the call fails", async () => {
    const { fake } = start("#topic/work", { topics: [topic("work", 0)] }, {
      bbs_subscribe: () => {
        throw new BoardError("board is busy", "busy", 503);
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Stop following" }));
    expect(await toastText("alert")).toContain("Not changed: board is busy");
    expect(fake.to("bbs_subscribe")).toHaveLength(1);
    expect(screen.getByText("Following.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop following" })).toBeTruthy();
  });
});

describe("task-comment @mentions in Needs you (board task 38)", () => {
  const mention = {
    task: 7,
    title: "Pick a name",
    state: "in_progress",
    topic: "work",
    comment: 41,
    author: "bot",
    kind: "agent",
    created_at: "2026-12-11T10:00:00.000Z",
    body: "@owner which name do you want?",
  };

  it("lists the mention with a link to its task", async () => {
    start("#home", { taskMentions: [mention] });
    const group = await screen.findByRole("region", { name: "@ Mentions in tasks" });
    const link = within(group).getByRole("link");
    expect(link.getAttribute("href")).toBe("#task/7");
    expect(link.textContent).toContain("#7 Pick a name");
    expect(link.textContent).toContain("which name do you want?");
  });

  const shownComment = { id: 41, author: "bot", kind: "agent", state_change: null, created_at: mention.created_at, body: mention.body };

  it("marks the task's mentions seen once the sheet shows them, and they leave Needs you", async () => {
    const t = task(7, "in_progress", { title: "Pick a name" });
    const { fake } = start("#task/7", { tasks: [t], details: { 7: detail(t, { comments: [shownComment] }) }, taskMentions: [mention] });
    await waitFor(() => expect(fake.to("bbs_task_mentions_read")).toHaveLength(1));
    expect(fake.to("bbs_task_mentions_read")[0]?.args).toEqual({ task: 7 });
    await act(async () => {
      location.hash = "#home";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await screen.findByRole("heading", { name: "Needs you" });
    expect(screen.queryByRole("region", { name: "@ Mentions in tasks" })).toBeNull();
    expect(fake.to("bbs_task_mentions_read")).toHaveLength(1);
  });

  it("leaves a mention pending when its comment is not among those the sheet shows", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const t = task(7, "in_progress", { title: "Pick a name" });
    const { fake } = start("#task/7", { tasks: [t], details: { 7: detail(t) }, taskMentions: [mention] });
    await screen.findByRole("heading", { name: /Pick a name/ });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fake.to("bbs_task_mentions_read")).toHaveLength(0);
  });

  it("calls nothing when the opened task has no mention of the person", async () => {
    const t = task(8, "open");
    const { fake } = start("#task/8", { tasks: [t], details: { 8: detail(t) }, taskMentions: [mention] });
    await screen.findByRole("heading", { name: /Task 8/ });
    expect(fake.to("bbs_task_mentions_read")).toHaveLength(0);
  });
});
