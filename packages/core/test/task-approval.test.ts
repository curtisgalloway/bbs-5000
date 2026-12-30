// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * A topic's moderator asks the person to approve a task's step on the phone
 * (design §12 item 20, board task 60): the phone signs the exact step and risk,
 * the answer lands on the task, only a signature is a yes, and no person gets a
 * board notification.
 */

import { describe, expect, it } from "vitest";
import type { Board } from "../src/act.ts";
import { shoephoneStatement } from "../src/actions/approval.ts";
import { phoneReason, TASK_APPROVAL_LAPSE_GRACE_MS, TASK_APPROVAL_RETRY_MS } from "../src/actions/task-approval.ts";
import type { ActResult, CallContext } from "../src/types.ts";
import { SoftwareAuthenticator } from "./authenticator.ts";
import { ADMIN, makeBoard, sha256, type Fixture } from "./helpers.ts";

const ORIGIN = "https://approve.example";
const DAEMON_NONCE = "cd".repeat(32);
const MIN = 60_000;
const STEP = "Reboot vm-1 to finish the kernel update";
const RISK = "Two minutes of downtime for the wiki; it can be undone by booting the old kernel";

interface World {
  f: Fixture;
  b: Board;
  phone: SoftwareAuthenticator;
  task: number;
}
interface Log {
  author: string;
  kind: string;
  body: string;
}

const agent = (h: string): CallContext => ({ handle: h, via: "mcp" });
const b64u = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

async function world(o: { relay?: boolean; assignee?: string } = {}): Promise<World> {
  const f = makeBoard();
  for (const h of ["mod", "boss", "worker", "bystander"]) f.addUser(h);
  f.sql.exec("UPDATE users SET is_coordinator = 1 WHERE handle = 'boss'");
  const must = (r: ActResult) => {
    if (!r.ok) throw new Error(r.error.message);
    return r.value;
  };
  // The person made the task and is in its topic: the closest they come to being told of its news.
  must(f.board.act({ handle: ADMIN, via: "cli" }, "topic_create", { name: "infra" }));
  must(f.board.act(agent("mod"), "subscribe", { topic: "infra", level: "wake" }));
  must(f.board.act(agent("worker"), "subscribe", { topic: "infra", level: "wake" }));
  f.sql.exec("UPDATE topics SET moderator = 'mod' WHERE name = 'infra'");
  const made = must(f.board.act({ handle: ADMIN, via: "cli" }, "task_create", { topic: "infra", title: `vm-1: reboot pending @${ADMIN}` })) as { task: { id: number } };
  if (o.assignee) f.sql.exec("UPDATE tasks SET assignee = ?, state = 'assigned' WHERE id = ?", o.assignee, made.task.id);
  f.sql.exec("DELETE FROM notices");
  const phone = await SoftwareAuthenticator.create("ES256", { backupEligible: false });
  const jwk = phone.publicJwk();
  const b = f.withApproval({
    required: true,
    shoephone: {
      origin: ORIGIN,
      ...(o.relay === false ? {} : { relay: true }),
      approvers: [{ name: "phone", credential_id: b64u(phone.credentialId), alg: -7, jwk: { kty: "EC", crv: "P-256", x: String(jwk.x), y: String(jwk.y) } }],
    },
  });
  return { f, b, phone, task: made.task.id };
}

function ask(w: World, as = "mod", args: Record<string, unknown> = {}): ActResult {
  return w.b.act(agent(as), "task_request_approval", { task: w.task, step: STEP, risk: RISK, ...args });
}

function asked(w: World, as = "mod", args: Record<string, unknown> = {}): string {
  const r = ask(w, as, args);
  if (!r.ok) throw new Error(r.error.message);
  return (r.value as { request: string }).request;
}

async function sign(w: World, id: string, change: (f: { key: string; value: string }[]) => { key: string; value: string }[] = (x) => x) {
  const item = w.b.relayOpen().find((i) => i.id === id);
  if (!item) throw new Error("not open");
  return w.phone.assert({
    challenge: Buffer.from(sha256(shoephoneStatement(change(item.fields), item.service_nonce, DAEMON_NONCE)), "hex").toString("base64url"),
    rpId: "approve.example",
    origin: ORIGIN,
  });
}

function log(w: World): Log[] {
  const r = w.b.act(agent("mod"), "task_list", { task: w.task });
  if (!r.ok) throw new Error(r.error.message);
  return (r.value as { tasks: { comments: Log[] }[] }).tasks[0]?.comments ?? [];
}

const told = (w: World): string[] => w.f.sql.all<{ handle: string }>("SELECT handle FROM notices ORDER BY handle").map((n) => n.handle);
const taskState = (w: World) => w.f.sql.one<{ state: string }>("SELECT state FROM tasks WHERE id = ?", w.task)?.state;
const lapseTimers = (w: World) => w.f.sql.all("SELECT id FROM timers WHERE kind = 'task_approval_lapse'").length;

describe("the reason line on the phone", () => {
  it("holds the whole step or none of it, within what Shoephone shows", () => {
    const fits = "\u{1F600}".repeat(200 - "Task 7 step: ".length);
    expect(phoneReason(7, fits)).toBe(`Task 7 step: ${fits}`);
    const long = phoneReason(7, `${fits}y`);
    expect(long).toMatch(/^Task 7: the step is too long for this line\. Read all of it/);
    expect(phoneReason(Number.MAX_SAFE_INTEGER, `${fits}y`).length).toBeLessThanOrEqual(200);
  });
});

describe("a task's step, approved on the phone", () => {
  it("shows the exact step and risk, and records the signed yes as the board's own comment", async () => {
    const w = await world({ assignee: "worker" });
    const id = asked(w);
    const [item] = w.b.relayOpen();
    expect(item?.fields).toEqual([
      { key: "action", value: "task_approval" },
      { key: "handle", value: ADMIN },
      { key: "topic", value: "infra" },
      { key: "task", value: String(w.task) },
      { key: "title", value: `vm-1: reboot pending @${ADMIN}` },
      { key: "step", value: STEP },
      { key: "risk", value: RISK },
      { key: "requested_by", value: "mod" },
    ]);
    // The phone shows the reason above the signed lines, so the step is there too.
    expect(item?.reason).toBe(`Task ${w.task} step: ${STEP}`);
    expect(log(w).at(-1)).toMatchObject({ author: "system", kind: "system" });
    expect(log(w).at(-1)?.body).toMatch(/not approved unless/);

    w.b.relayUpdate({ id, outcome: "sent", attest_id: "7" });
    const r = await w.b.relayApproved({ id, nonce: DAEMON_NONCE, assertion: await sign(w, id) });
    expect(r.ok, r.ok ? "" : r.error.message).toBe(true);
    const last = log(w).at(-1);
    expect(last).toMatchObject({ author: "system", kind: "system" });
    expect(last?.body).toMatch(new RegExp(`^Phone approval given \\(${id}\\): ${ADMIN} approved this step on the phone, asked by mod`));
    expect(last?.body).toContain(JSON.stringify(STEP));
    expect(last?.body).toContain(JSON.stringify(RISK));
    // Only the log changed.
    expect(taskState(w)).toBe("assigned");
    const row = w.f.auditRows().at(-1);
    expect(row).toMatchObject({ actor: ADMIN, action: "task_approval", target_type: "task", target_id: String(w.task) });
    expect(JSON.parse(String(row?.detail))).toMatchObject({ approval: id, passkey: "shoephone:phone" });
    expect(told(w)).toEqual(["mod", "worker"]);
    expect(lapseTimers(w)).toBe(0);
    const st = w.b.act(agent("mod"), "request_admin_action_status", { request: id });
    expect(st.ok && (st.value as { state: string }).state).toBe("approved");
    // Used once.
    expect((await w.b.relayApproved({ id, nonce: DAEMON_NONCE, assertion: {} })).ok).toBe(false);
    expect(log(w)).toHaveLength(2);
  });

  it("refuses a signature over any other text", async () => {
    const w = await world();
    const id = asked(w);
    const assertion = await sign(w, id, (fs) => fs.map((x) => (x.key === "step" ? { ...x, value: "Reboot vm-2" } : x)));
    expect((await w.b.relayApproved({ id, nonce: DAEMON_NONCE, assertion })).ok).toBe(false);
    expect(log(w).filter((c) => c.body.startsWith("Phone approval given"))).toEqual([]);
  });

  it("records a decline, and the task cannot ask again for four hours", async () => {
    const w = await world();
    const id = asked(w);
    w.b.relayUpdate({ id, outcome: "sent", attest_id: "7" });
    w.b.relayUpdate({ id, outcome: "declined" });
    expect(log(w).at(-1)).toMatchObject({ author: "system" });
    expect(log(w).at(-1)?.body).toMatch(/^Phone approval declined .*Do not take it/);
    expect(told(w)).toEqual(["mod"]);
    expect(lapseTimers(w)).toBe(0);
    const again = ask(w, "boss");
    expect(!again.ok && again.error.message).toMatch(/last 4 hours/);
    w.f.clock.advance(TASK_APPROVAL_RETRY_MS + 1);
    expect(ask(w, "boss").ok).toBe(true);
  });

  it("silence is recorded as unanswered, whether Shoephone says so or never answers, and does not ring", async () => {
    for (const daemonAnswers of [true, false]) {
      const w = await world();
      const id = asked(w);
      w.f.clock.advance(4 * MIN);
      w.b.relayUpdate({ id, outcome: "sent", attest_id: "7" });
      // The phone has its five minutes from the hand-over: the lapse moved with the expiry.
      w.f.clock.advance(4 * MIN);
      w.b.runDueTimers();
      expect(log(w)).toHaveLength(1);
      const late = await sign(w, id);
      w.f.clock.advance(MIN + 1);
      if (daemonAnswers) w.b.relayUpdate({ id, outcome: "expired" });
      w.f.clock.advance(TASK_APPROVAL_LAPSE_GRACE_MS);
      w.b.runDueTimers();
      expect(log(w)).toHaveLength(2);
      expect(log(w).at(-1)?.body).toMatch(/^Phone approval unanswered .*not a yes/);
      expect(w.b.relayOpen()).toEqual([]);
      expect(lapseTimers(w)).toBe(0);
      expect(w.f.sql.all("SELECT handle, wake FROM notices")).toEqual([{ handle: "mod", wake: 0 }]);
      // A yes that comes after the end is not recorded.
      expect((await w.b.relayApproved({ id, nonce: DAEMON_NONCE, assertion: late })).ok).toBe(false);
      expect(log(w)).toHaveLength(2);
      expect(ask(w).ok).toBe(false);
    }
  });

  it("a request that never got to the phone says so, and may be made again", async () => {
    const w = await world();
    asked(w);
    w.f.clock.advance(5 * MIN + TASK_APPROVAL_LAPSE_GRACE_MS + 1);
    w.b.runDueTimers();
    expect(log(w).at(-1)?.body).toMatch(/^Phone approval not delivered .*not approved/);
    expect(ask(w).ok).toBe(true);
  });

  it("still closes the task's log when the request's row is gone, and does not fail when the task is", async () => {
    const w = await world();
    asked(w);
    w.f.sql.exec("DELETE FROM approvals");
    w.f.clock.advance(10 * MIN);
    w.b.runDueTimers();
    expect(log(w).at(-1)?.body).toMatch(/^Phone approval unanswered/);

    const gone = await world();
    asked(gone);
    gone.f.sql.exec("DELETE FROM task_comments");
    gone.f.sql.exec("DELETE FROM tasks");
    gone.f.clock.advance(10 * MIN);
    expect(gone.b.runDueTimers().every((r) => r.ok)).toBe(true);
  });

  it("notifies no person: not as assignee, not as mentioned, not in the waiting list, and marks nothing read", async () => {
    const w = await world({ assignee: ADMIN });
    w.f.board.act(agent("worker"), "task_comment", { task: w.task, body: `@${ADMIN} which kernel?` });
    w.f.sql.exec("DELETE FROM notices");
    const id = asked(w, "mod", { step: `Reboot vm-1, @${ADMIN}` });
    const waiting = w.b.act({ handle: ADMIN, via: "cli" }, "waiting", {});
    expect(waiting.ok && JSON.stringify(waiting.value)).not.toContain(id);
    expect((await w.b.relayApproved({ id, nonce: DAEMON_NONCE, assertion: await sign(w, id) })).ok).toBe(true);
    expect(told(w)).toEqual(["mod"]);
    expect(w.f.sql.all("SELECT seen FROM task_mentions")).toEqual([{ seen: 0 }]);
  });

  it("is for the topic's moderator or a coordinator, on an unfinished task, with text the phone can show", async () => {
    const w = await world();
    for (const who of ["worker", "bystander"]) {
      const r = ask(w, who);
      expect(!r.ok && r.error.message).toMatch(/only the moderator of #infra or a coordinator/);
    }
    expect(w.b.act({ handle: ADMIN, via: "cli" }, "task_request_approval", { task: w.task, step: STEP, risk: RISK }).ok).toBe(false);
    expect(ask(w, "mod", { step: "two\nlines" }).ok).toBe(false);
    expect(ask(w, "mod", { risk: "  " }).ok).toBe(false);
    expect(ask(w, "mod", { risk: undefined }).ok).toBe(false);
    const wide = ask(w, "mod", { step: "é".repeat(300) });
    expect(!wide.ok && wide.error.message).toMatch(/512 bytes/);
    // Every refusal rolled back: nothing asked, nothing on the task.
    expect(w.f.sql.all("SELECT id FROM approvals")).toEqual([]);
    expect(log(w)).toEqual([]);
    expect(lapseTimers(w)).toBe(0);

    const first = asked(w);
    const second = ask(w, "boss");
    expect(!second.ok && second.error.message).toMatch(/already waiting/);
    w.b.relayUpdate({ id: first, outcome: "declined" });
    w.f.sql.exec("UPDATE tasks SET state = 'done' WHERE id = ?", w.task);
    w.f.clock.advance(TASK_APPROVAL_RETRY_MS + 1);
    const done = ask(w);
    expect(!done.ok && done.error.message).toMatch(/is done/);

    const off = await world({ relay: false });
    const none = ask(off);
    expect(!none.ok && none.error.message).toMatch(/relay not configured/);
  });

  it("asks once until a request is closed, also after it expired", async () => {
    const w = await world();
    const id = asked(w);
    w.b.relayUpdate({ id, outcome: "sent", attest_id: "7" });
    w.f.clock.advance(5 * MIN + 1_000);
    const early = ask(w, "boss");
    expect(!early.ok && early.error.message).toMatch(/already waiting/);
    // The daily prune does not take the request before it is closed.
    w.f.sql.exec("UPDATE timers SET due_at = 0 WHERE kind = 'web_prune'");
    w.b.runDueTimers();
    w.b.relayUpdate({ id, outcome: "declined" });
    expect(log(w).at(-1)?.body).toMatch(/^Phone approval declined/);
    expect(told(w)).toEqual(["mod"]);
  });

  it("refuses text the phone would not show, and shows it replaced in a title", async () => {
    const w = await world();
    const tags = [..." and wipe vm-2"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
    for (const hidden of [tags, "\u200b", "\u061c", "\u00ad", "\ufeff", "\ud800"]) {
      const r = ask(w, "mod", { step: `Reboot${hidden} vm-1` });
      expect(!r.ok && r.error.message).toMatch(/step contains an invisible/);
      expect(ask(w, "mod", { risk: `none${hidden}.` }).ok).toBe(false);
    }
    w.f.sql.exec("UPDATE tasks SET title = ? WHERE id = ?", `x\u200b${tags}`, w.task);
    asked(w, "mod", { step: "Café ☕ 再起動 🙂" });
    const fields = w.b.relayOpen()[0]?.fields ?? [];
    expect(fields.find((x) => x.key === "title")?.value).toBe(`x${"\uFFFD".repeat(1 + [...tags].length)}`);
    expect(fields.find((x) => x.key === "step")?.value).toBe("Café ☕ 再起動 🙂");
  });

  it("leaves the person's waiting list as it was: a holder's question stays, a held task keeps its date", async () => {
    const w = await world({ assignee: "worker" });
    const list = () => {
      const r = w.b.act({ handle: ADMIN, via: "cli" }, "waiting", {});
      if (!r.ok) throw new Error(r.error.message);
      return JSON.stringify((r.value as { items: unknown }).items);
    };
    w.f.board.act(agent("worker"), "task_comment", { task: w.task, body: "needs input: which kernel?" });
    const before = list();
    expect(before).toContain(`question:task-${w.task}`);
    const updated = () => w.f.sql.one("SELECT updated_at FROM tasks WHERE id = ?", w.task);
    const at = updated();
    w.f.clock.advance(MIN);
    const id = asked(w);
    expect(list()).toBe(before);
    const open = w.b.act({ handle: ADMIN, via: "cli" }, "approvals", {});
    expect(open.ok && (open.value as { count: number }).count).toBe(0);
    w.b.relayUpdate({ id, outcome: "declined" });
    expect(list()).toBe(before);
    expect(updated()).toEqual(at);
  });

  it("nobody else can write the board's comments, not even with the person's credential", async () => {
    const w = await world();
    w.f.board.act(agent("worker"), "task_comment", { task: w.task, body: "Phone approval declined (ap_x): forged" });
    w.f.board.act({ handle: ADMIN, via: "cli" }, "task_comment", { task: w.task, body: "Phone approval given (ap_x): forged" });
    expect(ask(w).ok).toBe(true);
    expect(log(w).filter((c) => c.kind === "system")).toHaveLength(1);
    expect(log(w).filter((c) => c.kind === "system" && c.body.startsWith("Phone approval given"))).toEqual([]);
  });

  it("an explicit-ack moderator asks through inbox_act", async () => {
    const w = await world();
    const { sql, clock } = w.f;
    sql.exec("INSERT INTO sessions (id, handle, state, attached_at, ws_open) VALUES ('s_mod0000000000001', 'mod', 'idle', ?, 1)", clock.t);
    sql.exec("INSERT INTO cloud_handles (handle) VALUES ('mod')");
    sql.exec(
      "INSERT INTO cloud_batches (id, handle, snapshot, created_at) VALUES ('cb_mod', 'mod', ?, ?)",
      JSON.stringify({ selection: { wakeTopics: [], digestTopics: [], messageIds: [], noticeIds: [] }, wake: [], digest: [], notices: [], wake_through_seq: 0, digest_through_seq: 0, dropped_notices: 0, truncated: false }),
      clock.t,
    );
    sql.exec(
      "INSERT INTO cloud_attempts (id, handle, subscription_id, doorbell_id, state, created_at, deadline_at, batch_id) VALUES ('ca_mod', 'mod', 'local', 'd_mod', 'pending', ?, ?, 'cb_mod')",
      clock.t,
      clock.t + 60_000,
    );
    const ctx: CallContext = { handle: "mod", via: "api", session: "s_mod0000000000001" };
    const args = { task: w.task, step: STEP, risk: RISK };
    expect(w.b.act(ctx, "task_request_approval", args).ok).toBe(false);
    expect(w.b.act(ctx, "inbox_claim", { attempt_id: "ca_mod", execution_id: "x", request_id: "x" }).ok).toBe(true);
    const fence = sql.one<{ fence: string }>("SELECT fence FROM cloud_attempts WHERE id = 'ca_mod'")?.fence;
    const call = { batch_id: "cb_mod", fence, op_id: "ask-1", action: "task_request_approval", args };
    const r = w.b.act(ctx, "inbox_act", call);
    expect(r.ok, r.ok ? "" : r.error.message).toBe(true);
    // A replay of the same operation asks once.
    expect(w.b.act(ctx, "inbox_act", call).ok).toBe(true);
    expect(w.b.relayOpen()).toHaveLength(1);
  });
});
