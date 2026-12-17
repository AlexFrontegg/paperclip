import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";
import {
  chatActions, chatConversations, chatExternalPrincipals, chatIdentityLinks, chatPublications, heartbeatRuns,
} from "@paperclipai/db";
import type { ChatThreadReplyMode } from "@paperclipai/shared";
import {
  CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON,
  enqueueChatRunLifecycleMilestones,
  resolveChatRunPresentationAuthorizationReason,
} from "../../services/chat-run-publications.js";
import { executeSlackTool } from "../../services/connectors/slack.js";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { initializeRunIdentity } from "../../services/run-identity.js";
import { createChatChannelHarness } from "./harness.js";
import { type TestDb, describeEmbeddedPostgres, makeMessage, makeThread } from "./providers.js";

describeEmbeddedPostgres("chat channels: slack quiet replies", () => {
  const harness = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = harness.db; });

  async function startSlackRun(options: { isDM?: boolean } = {}) {
    const isDM = options.isDM ?? false;
    await instanceSettingsService(db).updateExperimental({ enableChatConnectors: true });
    const fixture = await harness.seedCompany();
    const { callbacks, endpoint, service, wakeup } = await harness.configuredSlackEndpoint(fixture, {
      allowUnlinkedPeople: false,
    });
    const [principal] = await db.insert(chatExternalPrincipals).values({
      companyId: fixture.companyId, provider: "slack", providerAccountId: "T-PAPERCLIP", externalId: "UTOOLS",
    }).returning();
    await db.insert(chatIdentityLinks).values({
      companyId: fixture.companyId, endpointId: endpoint.id, principalId: principal.id,
      paperclipUserId: "owner-user", status: "linked", confirmedAt: new Date(),
    });
    await service.update(endpoint.id, { threadReplyMode: "agent_decides" });
    const channelId = isDM ? "DQUIET" : "CQUIET";
    const thread = makeThread({ channelId: `slack:${channelId}`, id: `slack:${channelId}:1800000000.000100`, isDM });
    const send = async (sequence: number, mentioned: boolean) => {
      const wakeupsBefore = wakeup.mock.calls.length;
      await harness.deliverMessage({
        callbacks, endpointId: endpoint.id, thread: thread.thread,
        message: makeMessage({ id: `1800000000.000${sequence}00`, text: mentioned ? "@maya hello" : "Lunch at noon?", mentioned, userId: "UTOOLS" }),
        trigger: isDM ? "direct_message" : mentioned ? "mention" : "subscribed_message",
      });
      return wakeup.mock.calls.length - wakeupsBefore;
    };
    expect(await send(1, true)).toBe(1);
    const [conversation] = await harness.readChatConversationsByEndpointId(endpoint.id);
    const [wake] = await db.select().from(chatActions).where(and(
      eq(chatActions.endpointId, endpoint.id), eq(chatActions.kind, "inbound_wakeup"),
    ));
    const runId = randomUUID();
    const commentId = String(wake.payload.commentId);
    await db.insert(heartbeatRuns).values({
      id: runId, companyId: fixture.companyId, agentId: fixture.assignedAgentId, status: "running",
      invocationSource: "assignment", responsibleUserId: "owner-user",
      contextSnapshot: await harness.chatWakeContext({
        endpointId: endpoint.id, issueId: conversation.issueId, provider: "slack", providerMessageId: "1800000000.000100",
      }),
    });
    await initializeRunIdentity(db, {
      companyId: fixture.companyId, runId, issueId: conversation.issueId,
      responsibleUserId: "owner-user", messageIds: [commentId], cause: "instruction",
    });
    const binding = { companyId: fixture.companyId, agentId: fixture.assignedAgentId, runId, issueId: conversation.issueId };
    const finishRun = async () => {
      await db.update(heartbeatRuns).set({
        status: "succeeded", resultJson: { presentationDecision: {} }, updatedAt: new Date(),
      }).where(eq(heartbeatRuns.id, runId));
      await enqueueChatRunLifecycleMilestones(db);
      const publications = await db.select().from(chatPublications).where(eq(chatPublications.conversationId, conversation.id));
      return publications.filter((publication) => publication.idempotencyKey.startsWith(`run:${runId}:completed`));
    };
    return { binding, conversation, finishRun, send };
  }

  it("keeps a skipped turn out of Slack", async () => {
    const { binding, finishRun } = await startSlackRun();
    expect(await resolveChatRunPresentationAuthorizationReason(db, binding)).toBe(CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON);
    await executeSlackTool(db, binding, "slack_skip_reply", {});
    await expect(executeSlackTool(db, binding, "slack_skip_reply", {})).resolves.toMatchObject({ state: "skipped" });
    expect(await resolveChatRunPresentationAuthorizationReason(db, binding)).toBe("internal_agent_write");
    expect(await finishRun()).toHaveLength(0);
  });

  it("still reports a turn that ends without an answer when it was not skipped", async () => {
    const { finishRun } = await startSlackRun();
    expect(await finishRun()).toHaveLength(1);
  });

  it("lets the agent stay quiet in one thread until it is tagged, and join again", async () => {
    const { binding, conversation, send } = await startSlackRun();
    const setMode = (mode: ChatThreadReplyMode | "default") =>
      executeSlackTool(db, binding, "slack_set_thread_replies", { mode });
    expect(await send(2, false)).toBe(1);
    await setMode("mentions_only");
    expect(await send(3, false)).toBe(0);
    expect(await send(4, true)).toBe(1);
    await setMode("default");
    expect(await send(5, false)).toBe(1);
    const [saved] = await db.select().from(chatConversations).where(eq(chatConversations.id, conversation.id));
    expect(saved.threadReplyMode).toBeNull();
  });

  it("rejects both actions in a direct message", async () => {
    const { binding } = await startSlackRun({ isDM: true });
    await expect(executeSlackTool(db, binding, "slack_skip_reply", {})).rejects.toMatchObject({ status: 422 });
    await expect(executeSlackTool(db, binding, "slack_set_thread_replies", { mode: "mentions_only" })).rejects.toMatchObject({ status: 422 });
  });
});
