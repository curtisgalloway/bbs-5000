// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, makeRunDir, sleep, webSignIn, type RunDir, type Server, type WebSession } from "./harness.ts";
import { asCli, callbackReceiver, connectAgent, mcp, startCallbackBoard, tool } from "./mcp-inbox-helpers.ts";

describe("MCP Events signed local delivery", () => {
  let run: RunDir;
  let server: Server;
  let web: WebSession;
  let receiver: Awaited<ReturnType<typeof callbackReceiver>>;
  let connector: Awaited<ReturnType<typeof connectAgent>>;
  let ownerSession: string;

  beforeAll(async () => {
    receiver = await callbackReceiver();
    run = makeRunDir("owner", {
      BBS_MCP_EVENTS_TEST: "1",
      BBS_MCP_INBOX_EVENTS: "1",
      BBS_MCP_EVENTS_KEY: randomBytes(32).toString("base64"),
      BBS_MCP_EVENTS_CALLBACK_HOSTS: "receiver.example.com",
      BBS_TEST_OAUTH_LOOPBACK_CLIENTS: "1",
      BBS_DOORBELL_DEBOUNCE_MS: "1000",
      BBS_CLOUD_CLAIM_DEADLINE_MS: "5000",
      BBS_CLOUD_LEASE_MS: "8000",
      BBS_CLOUD_HARD_CAP_MS: "15000",
      BBS_CLOUD_RETRY_FIRST_MS: "1000",
      BBS_CLOUD_RETRY_SECOND_MS: "1000",
    });
    server = await startCallbackBoard(run);
    web = await webSignIn(server.url, run.humanToken);
    connector = await connectAgent(server, web, "cloud-coordinator");
  });

  afterAll(async () => {
    await server?.stop();
    await receiver?.stop();
    run?.cleanup();
  });

  it("verifies callbacks and delivers signed events through the real Worker and durable alarm", async () => {
    const subscribed = await mcp(server, connector.token, "events/subscribe", {
      name: "bbs.test_requested", arguments: { test_id: "signed-delivery" },
      delivery: { mode: "webhook", url: receiver.url, secret: receiver.secret },
    });
    expect(subscribed).not.toHaveProperty("error");
    expect((await api(server.url, run.humanToken, "events/test", {
      test_id: "signed-delivery", event_id: "signed-delivery-1",
    }, asCli)).body).toMatchObject({ ok: true, value: { queued: 1 } });
    expect(await receiver.waitFor("bbs.test_requested")).toMatchObject({
      eventId: "signed-delivery-1", name: "bbs.test_requested", data: { test_id: "signed-delivery" },
    });
  });

  it("claims real unread work, deduplicates effects and acknowledges only the captured batch", async () => {
    expect((await api(server.url, run.humanToken, "bbs_topic_create", {
      name: "cloud-work", description: "Synthetic coordinator work",
    }, asCli)).status).toBe(200);
    expect((await api(server.url, run.humanToken, "bbs_admin_coordinator_grant", {
      handle: "cloud-coordinator",
    }, asCli)).status).toBe(200);
    const joined = await tool(server, connector.token, "bbs_join", { role: "synthetic cloud coordinator" });
    expect(joined.isError, JSON.stringify(joined)).toBeFalsy();
    const session = joined.structuredContent.session;
    ownerSession = session;
    expect((await tool(server, connector.token, "bbs_subscribe", {
      session, topic: "cloud-work", level: "wake",
    })).isError).toBeFalsy();
    const enabled = await api(server.url, run.humanToken, "bbs_admin_cloud_enable", {
      handle: "cloud-coordinator",
    }, asCli);
    expect(enabled.body, JSON.stringify(enabled.body)).toMatchObject({ ok: true });
    const subscription = {
      name: "bbs.inbox_ready", arguments: { session },
      delivery: { mode: "webhook", url: receiver.url, secret: receiver.secret },
    };
    expect(await mcp(server, connector.token, "events/subscribe", subscription)).not.toHaveProperty("error");

    // A second approval of the SAME handle is not the cloud subscription owner.
    const foreign = await connectAgent(server, web, "cloud-coordinator");
    const foreignJoin = await tool(server, foreign.token, "bbs_join", {});
    expect(foreignJoin.isError).toBeFalsy();
    expect(await mcp(server, foreign.token, "events/subscribe", subscription)).toHaveProperty("error");
    expect((await tool(server, connector.token, "bbs_join", { role: "same grant, different chat" })).isError).toBe(true);
    const otherChat = await tool(server, connector.token, "bbs_join", {});
    expect(otherChat.isError).toBeFalsy();
    expect(await mcp(server, connector.token, "events/subscribe", {
      ...subscription, arguments: { session: otherChat.structuredContent.session },
    })).toHaveProperty("error");
    const audit = await tool(server, connector.token, "bbs_audit", {
      session: otherChat.structuredContent.session, actor: "cloud-coordinator", limit: 100,
    });
    expect(audit.isError, JSON.stringify(audit)).toBeFalsy();
    expect(JSON.stringify(audit.structuredContent)).not.toContain(session);

    const body = "Please route synthetic work; never copy this content into a wake payload.";
    expect((await api(server.url, run.humanToken, "bbs_post", { topic: "cloud-work", body }, asCli)).status).toBe(200);
    const event = await receiver.waitFor("bbs.inbox_ready");
    expect(Object.keys(event.data).sort()).toEqual(["attempt_id", "doorbell_id", "handle"]);
    expect(event.data.handle).toBe("cloud-coordinator");
    expect(JSON.stringify(event)).not.toContain(body);
    const claimArgs = { session, attempt_id: event.data.attempt_id, execution_id: "run-one", request_id: "claim-one" };
    const deniedClaim = await tool(server, foreign.token, "bbs_inbox_claim", {
      ...claimArgs, session: foreignJoin.structuredContent.session,
    });
    expect(deniedClaim.isError).toBe(true);
    expect((await tool(server, connector.token, "bbs_inbox_claim", {
      ...claimArgs, session: otherChat.structuredContent.session,
    })).isError).toBe(true);
    const claimed = await tool(server, connector.token, "bbs_inbox_claim", claimArgs);
    expect(claimed.isError, JSON.stringify(claimed)).toBeFalsy();
    const batch = claimed.structuredContent;
    expect(batch).toMatchObject({ state: "claimed", wake: expect.arrayContaining([expect.objectContaining({ body, peer_content: true })]) });
    expect(batch.item_ids.length).toBeGreaterThan(0);
    const repeated = await tool(server, connector.token, "bbs_inbox_claim", claimArgs);
    expect(repeated.structuredContent.batch_id).toBe(batch.batch_id);
    expect(repeated.structuredContent.fence).toBe(batch.fence);
    expect((await tool(server, connector.token, "bbs_inbox_claim", {
      ...claimArgs, execution_id: "competing-run", request_id: "another-claim",
    })).isError).toBe(true);
    expect((await tool(server, connector.token, "bbs_inbox", { session })).isError).toBe(true);
    expect((await tool(server, connector.token, "bbs_post", {
      session, topic: "cloud-work", body: "unfenced write",
    })).isError).toBe(true);

    const mutation = {
      session, batch_id: batch.batch_id, fence: batch.fence, op_id: "route-one",
      action: "post", args: { topic: "cloud-work", body: "Synthetic routing recorded." },
    };
    const first = await tool(server, connector.token, "bbs_inbox_act", mutation);
    expect(first.isError, JSON.stringify(first)).toBeFalsy();
    const port = Number(new URL(server.url).port);
    await server.stop();
    server = await startCallbackBoard(run, port);
    expect((await tool(server, connector.token, "bbs_inbox_act", mutation)).structuredContent).toEqual(first.structuredContent);
    expect((await tool(server, connector.token, "bbs_inbox_act", {
      ...mutation, args: { topic: "cloud-work", body: "Changed payload under reused ID" },
    })).isError).toBe(true);

    const later = "This arrived after the snapshot and must survive its acknowledgment.";
    await api(server.url, run.humanToken, "bbs_post", { topic: "cloud-work", body: later }, asCli);
    const priorEventCount = receiver.events.length;
    const ack = await tool(server, connector.token, "bbs_inbox_ack", {
      session, batch_id: batch.batch_id, fence: batch.fence,
      dispositions: batch.item_ids.map((item_id: string) => ({ item_id, reason: "Routed by operation route-one" })),
    });
    expect(ack.isError, JSON.stringify(ack)).toBeFalsy();
    expect(ack.structuredContent).toMatchObject({ batch_id: batch.batch_id, state: "acked" });
    expect((await tool(server, connector.token, "bbs_inbox_act", {
      ...mutation, op_id: "after-ack",
    })).isError).toBe(true);
    const terminal = await tool(server, connector.token, "bbs_inbox_claim", claimArgs);
    expect(terminal.structuredContent).toMatchObject({ state: "acked" });
    expect(terminal.structuredContent).not.toHaveProperty("fence");

    const nextEvent = await receiver.waitFor("bbs.inbox_ready", priorEventCount);
    const next = await tool(server, connector.token, "bbs_inbox_claim", {
      session, attempt_id: nextEvent.data.attempt_id, execution_id: "run-two", request_id: "claim-two",
    });
    expect(next.isError, JSON.stringify(next)).toBeFalsy();
    expect(next.structuredContent.batch_id).not.toBe(batch.batch_id);
    expect(next.structuredContent.wake).toEqual(expect.arrayContaining([expect.objectContaining({ body: later })]));
    expect(next.structuredContent.wake).not.toEqual(expect.arrayContaining([expect.objectContaining({ body })]));
    const read = await api(server.url, run.humanToken, "bbs_read", { topic: "cloud-work" }, asCli);
    expect(read.body.value.messages.filter((message: { body: string }) => message.body === mutation.args.body)).toHaveLength(1);

    await tool(server, connector.token, "bbs_inbox_ack", {
      session, batch_id: next.structuredContent.batch_id, fence: next.structuredContent.fence,
      dispositions: next.structuredContent.item_ids.map((item_id: string) => ({ item_id, reason: "Synthetic no-action disposition" })),
    });
  });

  it("recovers an expired claim with the same batch and refuses the old fence", async () => {
    const session = ownerSession;
    const prior = receiver.events.length;
    await api(server.url, run.humanToken, "bbs_post", {
      topic: "cloud-work", body: "Synthetic expiry recovery",
    }, asCli);
    const event = await receiver.waitFor("bbs.inbox_ready", prior);
    const claimed = await tool(server, connector.token, "bbs_inbox_claim", {
      session, attempt_id: event.data.attempt_id, execution_id: "expires", request_id: "expires-claim",
    });
    expect(claimed.isError, JSON.stringify(claimed)).toBeFalsy();
    const batch = claimed.structuredContent;
    const beforeRecovery = receiver.events.length;
    await sleep(8_100);
    const recoveredEvent = await receiver.waitFor("bbs.inbox_ready", beforeRecovery);
    expect(recoveredEvent.data.attempt_id).not.toBe(event.data.attempt_id);
    const recovered = await tool(server, connector.token, "bbs_inbox_claim", {
      session, attempt_id: recoveredEvent.data.attempt_id, execution_id: "recovers", request_id: "recovers-claim",
    });
    expect(recovered.isError, JSON.stringify(recovered)).toBeFalsy();
    expect(recovered.structuredContent.batch_id).toBe(batch.batch_id);
    expect(recovered.structuredContent.item_ids).toEqual(batch.item_ids);
    expect(recovered.structuredContent.fence).not.toBe(batch.fence);
    expect((await tool(server, connector.token, "bbs_inbox_renew", {
      session, batch_id: batch.batch_id, fence: batch.fence,
    })).isError).toBe(true);
    expect((await tool(server, connector.token, "bbs_inbox_act", {
      session, batch_id: batch.batch_id, fence: batch.fence, op_id: "stale-write",
      action: "post", args: { topic: "cloud-work", body: "must not be written" },
    })).isError).toBe(true);
    const dispositions = batch.item_ids.map((item_id: string) => ({ item_id, reason: "Recovered synthetic work" }));
    expect((await tool(server, connector.token, "bbs_inbox_ack", {
      session, batch_id: batch.batch_id, fence: batch.fence, dispositions,
    })).isError).toBe(true);
    const ack = await tool(server, connector.token, "bbs_inbox_ack", {
      session, batch_id: batch.batch_id, fence: recovered.structuredContent.fence, dispositions,
    });
    expect(ack.isError, JSON.stringify(ack)).toBeFalsy();
  });
});
