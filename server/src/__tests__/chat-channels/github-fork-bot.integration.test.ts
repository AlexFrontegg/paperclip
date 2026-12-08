import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  authUsers,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatExternalPrincipals,
  chatGitHubReviews,
  chatIdentityLinks,
  chatMessageLinks,
  companyMemberships,
  connectionGrants,
  heartbeatRuns,
  issueComments,
  issues,
  toolApplications,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
  toolPolicies,
} from "@paperclipai/db";
// Opt-in private physical candidate; normal CI uses the staged pinned package.
vi.mock("@chat-adapter/telegram", async (importOriginal) => {
  const candidate = process.env.PAPERCLIP_TELEGRAM_STOP_ADAPTER_MODULE;
  return candidate ? import(/* @vite-ignore */ candidate) : importOriginal();
});
import { githubChatReviewService } from "../../services/chat-github-reviews.js";
import { githubResponseCommentService } from "../../services/chat-github-response-comments.js";
import {
  githubBotToolsForSession,
  githubGuestBotConnectionForSession,
  githubReadOnlyAgentBotConnection,
} from "../../services/chat-github-tools.js";
import { githubBotReadOnlyToken } from "../../services/chat-github-client.js";
import { createToolGatewayService } from "../../services/tool-gateway.js";
import {
  resolveGitHubOperationCredentials,
  resolveRunGitHubIdentitySelection,
} from "../../services/github-operation-credentials.js";
import { initializeRunIdentity } from "../../services/run-identity.js";
import { type TestDb, describeEmbeddedPostgres, makeThread, makeMessage } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";
import { createGitHubHarness } from "./github-harness.js";
import { createGitHubReviewHarness } from "./github-review-harness.js";

describeEmbeddedPostgres("chat channels: github fork bot access", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const gh = createGitHubHarness(h);
  const rev = createGitHubReviewHarness(h, gh);
  const { deliverMessage } = h;
  const { signedGitHubWebhookRequest } = gh;
  const { reviewBotFixture } = rev;

  describe("reviewed authors and read-only bot credentials", () => {
    async function addReviewedAuthor(f: Awaited<ReturnType<typeof reviewBotFixture>>, githubUserId: string, login: string) {
      const initial = await f.management.configuration(f.endpoint.id, "owner-user");
      return f.management.saveConfiguration(
        f.endpoint.id,
        { expectedRevision: initial.revision, configuration: { ...initial.configuration, reviewedAuthors: [{ githubUserId, login }] } },
        "owner-user",
      );
    }
    async function openPullRequest(f: Awaited<ReturnType<typeof reviewBotFixture>>, number: number, author: { id: number; login: string }) {
      const pullRequest = {
        number, title: "Teammate change", body: "", draft: false,
        base: { sha: "a".repeat(40), ref: "master" }, head: { sha: "b".repeat(40) },
        user: { ...author, type: "User" }, labels: [],
      };
      const payload = {
        action: "opened",
        installation: { id: 2468 },
        repository: { id: 97531, full_name: "paperclipai/paperclip", name: "paperclip", owner: { id: 1357, login: "paperclipai" } },
        sender: { id: 77, login: "maintainer" },
        pull_request: pullRequest,
      };
      const response = await f.service.handleWebhook(
        f.endpoint.publicId,
        "github",
        signedGitHubWebhookRequest({ event: "pull_request", delivery: randomUUID(), payload, webhookSecret: f.webhookSecret }),
      );
      expect(response.status).toBeLessThan(300);
      await expect
        .poll(async () => (await db.select().from(chatGitHubReviews).where(eq(chatGitHubReviews.endpointId, f.endpoint.id))).length, { timeout: 10000 })
        .toBe(1);
      const [review] = await db.select().from(chatGitHubReviews).where(eq(chatGitHubReviews.endpointId, f.endpoint.id));
      const [task] = await db.select().from(issues).where(eq(issues.id, review.issueId));
      return { pullRequest, task };
    }
    it("reviews a reviewed author's PR as trusted work until the author is removed", async () => {
      const f = await reviewBotFixture();
      const saved = await addReviewedAuthor(f, "91", "teammate");
      // The responsible member's personal GitHub grant must never reach a reviewed author's run.
      const applicationId = randomUUID();
      const githubConnectionId = randomUUID();
      await db.insert(toolApplications).values({ id: applicationId, companyId: f.companyId, name: applicationId, type: "mcp_http" });
      await db.insert(toolConnections).values({
        id: githubConnectionId, companyId: f.companyId, applicationId, name: "GitHub", uid: githubConnectionId,
        transport: "mcp_remote", status: "active", enabled: true, credentialPolicy: "per_user", config: { sourceTemplateKey: "github" },
      });
      await db.insert(toolConnectionInstalls).values({ companyId: f.companyId, connectionId: githubConnectionId, targetType: "agent", targetId: f.assignedAgentId });
      await db.insert(connectionGrants).values({
        companyId: f.companyId, connectionId: githubConnectionId, kind: "user", subjectUserId: "owner-user", status: "active",
        credentialSecretRefs: [{ secretId: randomUUID(), configPath: "oauth.access_token", versionSelector: "latest" }],
        providerTenant: { github: { userId: "5", login: "owner", installationCount: 1, repositoryCount: 1, repositorySelection: "selected", installationIds: ["1"], installationOwnerLogins: ["owner"] } },
      });
      const { pullRequest, task } = await openPullRequest(f, 95, { id: 91, login: "teammate" });
      expect(task.responsibleUserId).toBe("owner-user");
      expect(task.sourceTrust).toBeNull();
      // The working comment uses the same fresh admission as the review tools.
      await expect.poll(async () => {
        await githubResponseCommentService(db, f.providerFetch).processPending();
        return f.responseWrites.some((write) => /Review queued|Working on this/.test(write.body));
      }, { timeout: 10_000 }).toBe(true);
      const [comment] = await db.select().from(issueComments).where(eq(issueComments.issueId, task.id));
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId,
        agentId: f.assignedAgentId,
        invocationSource: "assignment",
        status: "running",
        contextSnapshot: { issueId: task.id, wakeCommentId: comment.id },
      }).returning();
      await initializeRunIdentity(db, { companyId: f.companyId, runId: run.id, issueId: task.id, responsibleUserId: "owner-user", cause: "issue_responsible_user" });
      const tokenRequests: unknown[] = [];
      f.setSupplementalProviderFetch(async (input, init) => {
        if (!String(input).endsWith("/access_tokens")) return undefined;
        tokenRequests.push(JSON.parse(String(init?.body)));
        return Response.json({ token: "bot-read-token" });
      });
      const exported = await resolveGitHubOperationCredentials(db, { companyId: f.companyId, agentId: f.assignedAgentId, runId: run.id }, f.providerFetch);
      // Without the agent's own account, gh reads with the bot App's read-only token, never the member's grant.
      expect(exported).toMatchObject({ status: "available", source: "bot", authenticationMode: "managed" });
      expect(exported.env).toMatchObject({ GH_TOKEN: "bot-read-token", GITHUB_TOKEN: "bot-read-token" });
      expect(tokenRequests).toEqual([{
        permissions: { contents: "read", metadata: "read", issues: "read", pull_requests: "read", checks: "read" },
      }]);
      // A refused bot token must fail closed: "absent" would let git fall back to the server's token.
      f.setSupplementalProviderFetch(async (input) => String(input).endsWith("/access_tokens")
        ? new Response("", { status: 403 })
        : undefined);
      const refused = await resolveGitHubOperationCredentials(db, { companyId: f.companyId, agentId: f.assignedAgentId, runId: run.id }, f.providerFetch);
      expect(refused).toMatchObject({ status: "unavailable" });
      expect(refused.env).toEqual({});
      f.setSupplementalProviderFetch(null);
      // A later run without its own GitHub request, such as a timer wake, stays limited to the bot.
      const [timerRun] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId,
        agentId: f.assignedAgentId,
        invocationSource: "timer",
        status: "running",
        contextSnapshot: { issueId: task.id },
      }).returning();
      await initializeRunIdentity(db, { companyId: f.companyId, runId: timerRun.id, issueId: task.id, responsibleUserId: "owner-user", cause: "issue_responsible_user" });
      expect(await githubGuestBotConnectionForSession(db, { companyId: f.companyId, agentId: f.assignedAgentId, runId: timerRun.id, issueId: task.id })).not.toBeNull();
      expect(await resolveGitHubOperationCredentials(db, { companyId: f.companyId, agentId: f.assignedAgentId, runId: timerRun.id }, f.providerFetch))
        .toMatchObject({ status: "available", source: "bot" });
      // A run that names its task only as nativeIssueId stays limited to the bot too.
      const [nativeRun] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId,
        agentId: f.assignedAgentId,
        invocationSource: "timer",
        status: "running",
        contextSnapshot: {},
        nativeIssueId: task.id,
      }).returning();
      await initializeRunIdentity(db, { companyId: f.companyId, runId: nativeRun.id, issueId: task.id, responsibleUserId: "owner-user", cause: "issue_responsible_user" });
      expect(await resolveGitHubOperationCredentials(db, { companyId: f.companyId, agentId: f.assignedAgentId, runId: nativeRun.id }, f.providerFetch))
        .toMatchObject({ status: "available", source: "bot" });
      f.setSupplementalProviderFetch(async (input) => String(input).endsWith("/pulls/95")
        ? Response.json({ ...pullRequest, head: { sha: "c".repeat(40) } })
        : undefined);
      const readMetadata = () => githubChatReviewService(db, f.providerFetch).execute({
        companyId: f.companyId,
        agentId: f.assignedAgentId,
        issueId: task.id,
        runId: run.id,
      }, "read_pull_request", { section: "metadata" });
      // Authorization passes; the stale head check is the next guard.
      await expect(readMetadata()).rejects.toThrow("older pull request head");
      await f.management.saveConfiguration(
        f.endpoint.id,
        { expectedRevision: saved.revision, configuration: { ...saved.configuration, reviewedAuthors: [] } },
        "owner-user",
      );
      await expect(readMetadata()).rejects.toThrow("The initiating GitHub person is no longer authorized");
    });
    it("keeps a linked member's PR task unrestricted for runs without a GitHub request", async () => {
      const f = await reviewBotFixture();
      const { task } = await openPullRequest(f, 97, { id: 42, login: "octocat" });
      const [timerRun] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId,
        agentId: f.assignedAgentId,
        invocationSource: "timer",
        status: "running",
        contextSnapshot: { issueId: task.id },
      }).returning();
      expect(await githubGuestBotConnectionForSession(db, { companyId: f.companyId, agentId: f.assignedAgentId, runId: timerRun.id, issueId: task.id })).toBeNull();
    });
    it("gives every run of an agent whose bot turns on read-only GitHub only the bot's read-only token", async () => {
      const f = await reviewBotFixture();
      // The agent's own GitHub account may be able to write, so the switch must outrank it.
      const applicationId = randomUUID();
      const githubConnectionId = randomUUID();
      await db.insert(toolApplications).values({ id: applicationId, companyId: f.companyId, name: applicationId, type: "mcp_http" });
      await db.insert(toolConnections).values({
        id: githubConnectionId, companyId: f.companyId, applicationId, name: "GitHub", uid: githubConnectionId,
        transport: "mcp_remote", status: "active", enabled: true, credentialPolicy: "per_user", config: { sourceTemplateKey: "github" },
      });
      await db.insert(toolConnectionInstalls).values({ companyId: f.companyId, connectionId: githubConnectionId, targetType: "agent", targetId: f.assignedAgentId });
      await db.insert(connectionGrants).values({
        companyId: f.companyId, connectionId: githubConnectionId, kind: "agent", subjectAgentId: f.assignedAgentId, status: "active",
        credentialSecretRefs: [{ secretId: randomUUID(), configPath: "oauth.access_token", versionSelector: "latest" }],
      });
      const [task] = await db.insert(issues).values({
        companyId: f.companyId, title: "Measure review outcomes", status: "todo", assigneeAgentId: f.assignedAgentId, responsibleUserId: "owner-user",
      }).returning();
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId,
        agentId: f.assignedAgentId,
        invocationSource: "assignment",
        status: "running",
        contextSnapshot: { issueId: task.id },
      }).returning();
      await initializeRunIdentity(db, { companyId: f.companyId, runId: run.id, issueId: task.id, responsibleUserId: "owner-user", cause: "issue_responsible_user" });
      const agentScope = { companyId: f.companyId, agentId: f.assignedAgentId };
      const runScope = { ...agentScope, runId: run.id };
      const tokenRequests: unknown[] = [];
      f.setSupplementalProviderFetch(async (input, init) => {
        if (!String(input).endsWith("/access_tokens")) return undefined;
        tokenRequests.push(JSON.parse(String(init?.body)));
        return Response.json({ token: "bot-read-token" });
      });
      // Off by default: a run on a task without a GitHub request never uses the bot.
      expect(await githubReadOnlyAgentBotConnection(db, agentScope)).toBeNull();
      expect((await resolveGitHubOperationCredentials(db, runScope, f.providerFetch)).source).not.toBe("bot");
      const initial = await f.management.configuration(f.endpoint.id, "owner-user");
      const saved = await f.management.saveConfiguration(
        f.endpoint.id,
        { expectedRevision: initial.revision, configuration: { ...initial.configuration, agentReadOnlyGitHub: true } },
        "owner-user",
      );
      expect(await githubReadOnlyAgentBotConnection(db, agentScope)).toBe(f.endpoint.connectionId);
      const exported = await resolveGitHubOperationCredentials(db, runScope, f.providerFetch);
      expect(exported).toMatchObject({ status: "available", source: "bot", connectionId: f.endpoint.connectionId, authenticationMode: "managed" });
      expect(exported.env).toMatchObject({ GH_TOKEN: "bot-read-token", GITHUB_TOKEN: "bot-read-token" });
      expect(tokenRequests).toEqual([{
        permissions: { contents: "read", metadata: "read", issues: "read", pull_requests: "read", checks: "read" },
      }]);
      // A launcher retry joins a slow token request instead of starting another.
      let releaseToken = () => {};
      f.setSupplementalProviderFetch(async (input, init) => {
        if (!String(input).endsWith("/access_tokens")) return undefined;
        tokenRequests.push(JSON.parse(String(init?.body)));
        await new Promise<void>((resolve) => { releaseToken = resolve; });
        return Response.json({ token: "slow-bot-token" });
      });
      const first = githubBotReadOnlyToken(db, f.companyId, f.endpoint.connectionId, f.assignedAgentId, f.providerFetch);
      const retry = githubBotReadOnlyToken(db, f.companyId, f.endpoint.connectionId, f.assignedAgentId, f.providerFetch);
      await vi.waitFor(() => expect(tokenRequests).toHaveLength(2));
      releaseToken();
      expect(await Promise.all([first, retry])).toEqual(["slow-bot-token", "slow-bot-token"]);
      expect(tokenRequests).toHaveLength(2);
      // A refused bot token fails closed instead of falling back to the agent's account or the server's token.
      f.setSupplementalProviderFetch(async (input) => String(input).endsWith("/access_tokens")
        ? new Response("", { status: 403 })
        : undefined);
      const refused = await resolveGitHubOperationCredentials(db, runScope, f.providerFetch);
      expect(refused).toMatchObject({ status: "unavailable" });
      expect(refused.env).toEqual({});
      f.setSupplementalProviderFetch(null);
      // An archived bot's settings can no longer be changed, so its switch stops applying.
      await db.update(chatEndpoints).set({ status: "archived" }).where(eq(chatEndpoints.id, f.endpoint.id));
      expect(await githubReadOnlyAgentBotConnection(db, agentScope)).toBeNull();
      await db.update(chatEndpoints).set({ status: f.endpoint.status }).where(eq(chatEndpoints.id, f.endpoint.id));
      await f.management.saveConfiguration(
        f.endpoint.id,
        { expectedRevision: saved.revision, configuration: { ...saved.configuration, agentReadOnlyGitHub: false } },
        "owner-user",
      );
      expect(await githubReadOnlyAgentBotConnection(db, agentScope)).toBeNull();
    });
    it("counts a run of an agent whose bot turns on read-only GitHub as having managed GitHub access", async () => {
      const f = await reviewBotFixture();
      const [task] = await db.insert(issues).values({
        companyId: f.companyId, title: "Measure review outcomes", status: "todo", assigneeAgentId: f.assignedAgentId, responsibleUserId: "owner-user",
      }).returning();
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId,
        agentId: f.assignedAgentId,
        invocationSource: "assignment",
        status: "running",
        contextSnapshot: { issueId: task.id },
      }).returning();
      const selectionInput = { companyId: f.companyId, agentId: f.assignedAgentId, runId: run.id, issueId: task.id, responsibleUserId: "owner-user" };
      // Without a GitHub connection, launchers and native sessions would otherwise skip the credential broker.
      expect((await resolveRunGitHubIdentitySelection(db, selectionInput)).configured).toBe(false);
      const initial = await f.management.configuration(f.endpoint.id, "owner-user");
      await f.management.saveConfiguration(
        f.endpoint.id,
        { expectedRevision: initial.revision, configuration: { ...initial.configuration, agentReadOnlyGitHub: true } },
        "owner-user",
      );
      expect((await resolveRunGitHubIdentitySelection(db, selectionInput)).configured).toBe(true);
    });
    it("reviews a reviewed author whose GitHub account is linked to a viewer", async () => {
      const f = await reviewBotFixture();
      const now = new Date();
      await db.insert(authUsers).values({ id: "viewer-user", name: "Viewer", email: `viewer-${f.companyId}@example.com`, emailVerified: true, createdAt: now, updatedAt: now });
      await db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "user", principalId: "viewer-user", status: "active", membershipRole: "viewer" });
      const [principal] = await db.insert(chatExternalPrincipals).values({
        companyId: f.companyId, provider: "github", providerAccountId: f.endpoint.providerAccountId!, externalId: "92",
        kind: "user", displayName: "Viewer", handle: "viewer", isBot: false,
      }).returning();
      await db.insert(chatIdentityLinks).values({ companyId: f.companyId, endpointId: f.endpoint.id, principalId: principal.id, paperclipUserId: "viewer-user", status: "linked", confirmedAt: now });
      await addReviewedAuthor(f, "92", "viewer");
      const { task } = await openPullRequest(f, 96, { id: 92, login: "viewer" });
      expect(task.sourceTrust).toBeNull();
    });
    it("keeps bot-only GitHub access when a linked member outside the selected list comments as a reviewed author", async () => {
      const f = await reviewBotFixture();
      const now = new Date();
      await db.insert(authUsers).values({ id: "teammate-user", name: "Teammate", email: `teammate-${f.companyId}@example.com`, emailVerified: true, createdAt: now, updatedAt: now });
      await db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "user", principalId: "teammate-user", status: "active", membershipRole: "operator" });
      const [principal] = await db.insert(chatExternalPrincipals).values({
        companyId: f.companyId, provider: "github", providerAccountId: f.endpoint.providerAccountId!, externalId: "94",
        kind: "user", displayName: "Teammate", handle: "teammate", isBot: false,
      }).returning();
      await db.insert(chatIdentityLinks).values({ companyId: f.companyId, endpointId: f.endpoint.id, principalId: principal.id, paperclipUserId: "teammate-user", status: "linked", confirmedAt: now });
      const initial = await f.management.configuration(f.endpoint.id, "owner-user");
      await f.management.saveConfiguration(f.endpoint.id, {
        expectedRevision: initial.revision,
        configuration: {
          ...initial.configuration,
          memberAccess: "selected",
          people: [{ kind: "member", githubUserId: "42", login: "octocat", userId: "owner-user", automaticReviews: true }],
          reviewedAuthors: [{ githubUserId: "94", login: "teammate" }],
        },
      }, "owner-user");
      await deliverMessage({
        callbacks: f.callbacks,
        endpointId: f.endpoint.id,
        provider: "github",
        thread: makeThread({ channelId: "paperclipai/paperclip", id: "github:paperclipai/paperclip:122", name: "paperclipai/paperclip" }).thread,
        message: makeMessage({ id: "122001", text: "@bot is this finding still valid?", mentioned: true, userId: "94", userName: "teammate" }),
        trigger: "mention",
      });
      await expect.poll(async () => (await f.service.listConversations(f.endpoint.id)).length, { timeout: 10000 }).toBe(1);
      const deliveries = await db.select().from(chatDeliveries).where(eq(chatDeliveries.endpointId, f.endpoint.id));
      const delivery = deliveries.find((row) => row.providerEventId.endsWith(":122001"));
      // The commenter's own membership must not unlock personal GitHub credentials.
      expect(delivery?.normalizedEvent.githubAuthority).toMatchObject({ guest: true, responsibleUserId: "owner-user" });
    });
    it("lets a reviewed author talk to the bot in pull request conversations until removed", async () => {
      const f = await reviewBotFixture();
      await f.service.update(f.endpoint.id, { allowUnlinkedPeople: false }, "owner-user");
      const saved = await addReviewedAuthor(f, "91", "teammate");
      // The responsible member's personal GitHub grant must never reach a run a reviewed author started.
      const applicationId = randomUUID();
      const githubConnectionId = randomUUID();
      await db.insert(toolApplications).values({ id: applicationId, companyId: f.companyId, name: applicationId, type: "mcp_http" });
      await db.insert(toolConnections).values({
        id: githubConnectionId, companyId: f.companyId, applicationId, name: "GitHub", uid: githubConnectionId,
        transport: "mcp_remote", status: "active", enabled: true, credentialPolicy: "per_user", config: { sourceTemplateKey: "github" },
      });
      await db.insert(toolConnectionInstalls).values({ companyId: f.companyId, connectionId: githubConnectionId, targetType: "agent", targetId: f.assignedAgentId });
      await db.insert(connectionGrants).values({
        companyId: f.companyId, connectionId: githubConnectionId, kind: "user", subjectUserId: "owner-user", status: "active",
        credentialSecretRefs: [{ secretId: randomUUID(), configPath: "oauth.access_token", versionSelector: "latest" }],
        providerTenant: { github: { userId: "5", login: "owner", installationCount: 1, repositoryCount: 1, repositorySelection: "selected", installationIds: ["1"], installationOwnerLogins: ["owner"] } },
      });
      const send = (threadId: string, messageId: string, text: string) =>
        deliverMessage({
          callbacks: f.callbacks,
          endpointId: f.endpoint.id,
          provider: "github",
          thread: makeThread({ channelId: "paperclipai/paperclip", id: threadId, name: "paperclipai/paperclip" }).thread,
          message: makeMessage({ id: messageId, text, mentioned: true, userId: "91", userName: "teammate" }),
          trigger: "mention",
        });
      const deliveryFor = async (messageId: string) =>
        (await db.select().from(chatDeliveries).where(eq(chatDeliveries.endpointId, f.endpoint.id)))
          .find((delivery) => delivery.providerEventId.endsWith(`:${messageId}`));

      await send("github:paperclipai/paperclip:issue:120", "120001", "@bot please triage this issue");
      await expect.poll(async () => (await deliveryFor("120001"))?.state, { timeout: 10000 }).toBe("filtered");
      expect(await f.service.listConversations(f.endpoint.id)).toEqual([]);

      await send("github:paperclipai/paperclip:121", "121001", "@bot why is this finding a bug?");
      await expect.poll(async () => (await f.service.listConversations(f.endpoint.id)).length, { timeout: 10000 }).toBe(1);
      const [conversation] = await f.service.listConversations(f.endpoint.id);
      const [task] = await db.select().from(issues).where(eq(issues.id, conversation!.issueId!));
      expect(task.responsibleUserId).toBe("owner-user");
      expect(task.sourceTrust).toBeNull();
      expect((await deliveryFor("121001"))?.normalizedEvent.githubAuthority).toMatchObject({ guest: true, responsibleUserId: "owner-user" });
      // The reply must actually wake the agent, not only reach the task.
      const replyDeliveryId = (await deliveryFor("121001"))!.id;
      await expect.poll(async () => (await db.select().from(chatActions).where(and(
        eq(chatActions.endpointId, f.endpoint.id),
        eq(chatActions.kind, "inbound_wakeup"),
        eq(chatActions.deliveryId, replyDeliveryId),
      )))[0]?.status, { timeout: 10000 }).toBe("processed");
      expect(f.wakeup).toHaveBeenCalled();

      const [comment] = await db.select().from(issueComments).where(eq(issueComments.issueId, task.id));
      // A member's later comment can merge into the same run; the run must stay bot-only.
      await deliverMessage({
        callbacks: f.callbacks,
        endpointId: f.endpoint.id,
        provider: "github",
        thread: makeThread({ channelId: "paperclipai/paperclip", id: "github:paperclipai/paperclip:121", name: "paperclipai/paperclip" }).thread,
        message: makeMessage({ id: "121003", text: "@bot please also check the tests", mentioned: true, userId: "42", userName: "octocat" }),
        trigger: "mention",
      });
      await expect.poll(async () => (await deliveryFor("121003"))?.state, { timeout: 10000 }).toBe("processed");
      const memberLink = (await db.select().from(chatMessageLinks).where(eq(chatMessageLinks.endpointId, f.endpoint.id)))
        .find((link) => link.providerMessageId === "121003")!;
      const runFor = async (wakeCommentIds: string[]) => {
        const [mergedRun] = await db.insert(heartbeatRuns).values({
          companyId: f.companyId,
          agentId: f.assignedAgentId,
          invocationSource: "assignment",
          status: "running",
          contextSnapshot: { issueId: task.id, wakeCommentIds, wakeCommentId: wakeCommentIds.at(-1) },
        }).returning();
        return githubGuestBotConnectionForSession(db, { companyId: f.companyId, agentId: f.assignedAgentId, runId: mergedRun.id, issueId: task.id });
      };
      expect(await runFor([comment.id, memberLink.commentId!])).not.toBeNull();
      expect(await runFor([memberLink.commentId!])).toBeNull();
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId,
        agentId: f.assignedAgentId,
        invocationSource: "assignment",
        status: "running",
        contextSnapshot: { issueId: task.id, wakeCommentId: comment.id },
      }).returning();
      await initializeRunIdentity(db, { companyId: f.companyId, runId: run.id, issueId: task.id, responsibleUserId: "owner-user", cause: "issue_responsible_user" });
      expect(await resolveGitHubOperationCredentials(db, { companyId: f.companyId, agentId: f.assignedAgentId, runId: run.id }, f.providerFetch))
        .toMatchObject({ status: "available", source: "bot", env: { GH_TOKEN: "installation-token" } });
      const readMetadataError = () => githubChatReviewService(db, f.providerFetch).execute({
        companyId: f.companyId,
        agentId: f.assignedAgentId,
        issueId: task.id,
        runId: run.id,
      }, "read_pull_request", { section: "metadata" }).then(() => "", (error: Error) => error.message);
      expect(await readMetadataError()).not.toContain("no longer authorized");

      await f.management.saveConfiguration(
        f.endpoint.id,
        { expectedRevision: saved.revision, configuration: { ...saved.configuration, reviewedAuthors: [] } },
        "owner-user",
      );
      expect(await readMetadataError()).toContain("The initiating GitHub person is no longer authorized");
      await send("github:paperclipai/paperclip:121", "121002", "@bot one more question");
      await expect.poll(async () => (await deliveryFor("121002"))?.state, { timeout: 10000 }).toBe("filtered");
    });
  });

  describe("resolving the bot's own findings", () => {
    it("keeps verification green when a policy blocks the optional resolve_finding tool", async () => {
      const f = await reviewBotFixture();
      const permissions = { contents: "read", issues: "write", metadata: "read", pull_requests: "write", checks: "write" };
      f.setAppAccess({ permissions, events: ["issue_comment", "pull_request_review_comment", "pull_request"] });
      f.setSupplementalProviderFetch(async (input) =>
        String(input).endsWith("/app/installations/2468")
          ? Response.json({ permissions, suspended_at: null })
          : undefined,
      );
      const tools = () =>
        f.management.verification(f.endpoint.id).then((result) => result.checks.find((check) => check.key === "tools"));
      expect(await tools()).toMatchObject({ ok: true });
      const [resolveFinding] = await db
        .select({ id: toolCatalogEntries.id })
        .from(toolCatalogEntries)
        .where(and(eq(toolCatalogEntries.connectionId, f.endpoint.connectionId), eq(toolCatalogEntries.toolName, "resolve_finding")));
      await db.insert(toolPolicies).values({ companyId: f.companyId, name: "Block resolving findings", policyType: "block", priority: 0,
        selectors: { catalogEntryId: resolveFinding!.id },
      });
      expect(await tools()).toMatchObject({ ok: true });
    });
    it("resolves only the bot's own finding threads, and only when enabled", async () => {
      const f = await reviewBotFixture();
      await deliverMessage({
        callbacks: f.callbacks,
        endpointId: f.endpoint.id,
        provider: "github",
        thread: makeThread({ channelId: "paperclipai/paperclip", id: "github:paperclipai/paperclip:93", name: "Review PR" }).thread,
        trigger: "mention",
        message: makeMessage({ id: "recheck-request", text: "Please re-check your findings", userId: "42", userName: "octocat", mentioned: true }),
      });
      const [link] = await db.select().from(chatMessageLinks).where(and(eq(chatMessageLinks.endpointId, f.endpoint.id), eq(chatMessageLinks.direction, "inbound")));
      const [conversation] = await db.select().from(chatConversations).where(eq(chatConversations.id, link.conversationId));
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId,
        agentId: f.assignedAgentId,
        invocationSource: "assignment",
        status: "running",
        contextSnapshot: { issueId: conversation.issueId, wakeCommentId: link.commentId },
      }).returning();
      const session = { companyId: f.companyId, agentId: f.assignedAgentId, issueId: conversation.issueId, runId: run.id };
      const head = "b".repeat(40);
      const botLogin = f.endpoint.botUsername!;
      const thread = (id: string, databaseId: number, author: { __typename: string; login: string }, isResolved = false) =>
        ({ id, isResolved, comments: { nodes: [{ databaseId, author }] } });
      const bot = { __typename: "Bot", login: botLogin.replace(/\[bot\]$/, "") };
      const threads = [
        thread("PRRT_bot", 501, bot),
        thread("PRRT_person", 502, { __typename: "User", login: "octocat" }),
        thread("PRRT_impostor", 505, { __typename: "User", login: bot.login }),
        thread("PRRT_done", 503, bot, true),
        thread("PRRT_retry", 504, bot),
      ];
      const writes: Array<{ url: string; body: { query?: string; variables?: Record<string, unknown>; body?: string } }> = [];
      const replies: Array<{ id: number; body: string; html_url: string; user: { login: string } }> = [];
      let failNextResolution = false;
      f.setSupplementalProviderFetch(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/graphql")) {
          const body = JSON.parse(String(init?.body));
          if (!String(body.query).startsWith("mutation"))
            return Response.json({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads } } } } });
          writes.push({ url, body });
          if (failNextResolution) {
            failNextResolution = false;
            return new Response("unavailable", { status: 502 });
          }
          threads.find((candidate) => candidate.id === body.variables.threadId)!.isResolved = true;
          return Response.json({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
        }
        if (!url.includes("/repos/paperclipai/paperclip/")) return undefined;
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          writes.push({ url, body });
          const reply = { id: 900 + writes.length, body: String(body.body), html_url: `https://github.com/test/reply/${writes.length}`, user: { login: botLogin } };
          replies.push(reply);
          return Response.json(reply);
        }
        if (url.includes("/pulls/93/comments?")) return Response.json(replies);
        if (url.endsWith("/pulls/93"))
          return Response.json({
            number: 93, title: "Fix", body: "", state: "open", draft: false,
            head: { sha: head }, base: { sha: "a".repeat(40), ref: "master" },
            user: { id: 42, login: "octocat", type: "User" }, labels: [],
          });
        return Response.json([]);
      });
      const service = githubChatReviewService(db, f.providerFetch);
      const resolve = (commentId: string, idempotencyKey: string, reviewedCommit = head) =>
        service.execute(session, "resolve_finding", { commentId, reviewedCommit, body: "Fixed: the guard now runs first.", idempotencyKey });
      const writesTo = (suffix: string) => writes.filter((write) => write.url.endsWith(suffix));

      await expect(resolve("501", "switched-off")).rejects.toThrow("disabled");
      const config = await f.management.configuration(f.endpoint.id, "owner-user");
      await f.management.saveConfiguration(
        f.endpoint.id,
        { expectedRevision: config.revision, configuration: { ...config.configuration, defaults: { ...config.configuration.defaults, resolveFixedFindings: true } } },
        "owner-user",
      );
      await expect(resolve("502", "persons-thread")).rejects.toThrow("own finding threads");
      // A person whose login equals the App slug is not the bot.
      await expect(resolve("505", "impostor-thread")).rejects.toThrow("own finding threads");
      await expect(resolve("501", "stale-head", "c".repeat(40))).rejects.toThrow("head changed");
      expect(writes).toHaveLength(0);

      await resolve("501", "fixed");
      expect(writes.map((write) => write.url)).toEqual([
        "https://api.github.com/repos/paperclipai/paperclip/pulls/93/comments/501/replies",
        "https://api.github.com/graphql",
      ]);
      expect(writes[0]!.body.body).toContain("Fixed: the guard now runs first.");
      expect(writes[1]!.body.variables).toEqual({ threadId: "PRRT_bot" });

      // An already resolved thread gets the reply but no second resolution.
      await resolve("503", "already-resolved");
      expect(writesTo("/comments/503/replies")).toHaveLength(1);
      expect(writesTo("/graphql").map((write) => write.body.variables)).toEqual([{ threadId: "PRRT_bot" }]);

      // A failed resolution is retried without posting the reply again.
      failNextResolution = true;
      const retried = await resolve("504", "retry-after-failure");
      expect(retried.status).toBe("processed");
      expect(writesTo("/comments/504/replies")).toHaveLength(1);
      expect(writesTo("/graphql").map((write) => write.body.variables)).toEqual([
        { threadId: "PRRT_bot" }, { threadId: "PRRT_retry" }, { threadId: "PRRT_retry" },
      ]);
      expect(Object.fromEntries(threads.map((candidate) => [candidate.id, candidate.isResolved]))).toEqual({
        PRRT_bot: true, PRRT_person: false, PRRT_impostor: false, PRRT_done: true, PRRT_retry: true,
      });
    });
    it("reports a resolved finding when the agent retries after a delayed resolution", async () => {
      const f = await reviewBotFixture();
      await deliverMessage({
        callbacks: f.callbacks,
        endpointId: f.endpoint.id,
        provider: "github",
        thread: makeThread({ channelId: "paperclipai/paperclip", id: "github:paperclipai/paperclip:94", name: "Review PR" }).thread,
        trigger: "mention",
        message: makeMessage({ id: "recheck-later", text: "Please re-check your findings", userId: "42", userName: "octocat", mentioned: true }),
      });
      const [link] = await db.select().from(chatMessageLinks).where(and(eq(chatMessageLinks.endpointId, f.endpoint.id), eq(chatMessageLinks.direction, "inbound")));
      const [conversation] = await db.select().from(chatConversations).where(eq(chatConversations.id, link.conversationId));
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId,
        agentId: f.assignedAgentId,
        invocationSource: "assignment",
        status: "running",
        contextSnapshot: { issueId: conversation.issueId, wakeCommentId: link.commentId },
      }).returning();
      await initializeRunIdentity(db, { companyId: f.companyId, runId: run.id, issueId: conversation.issueId!,
        responsibleUserId: "owner-user", cause: "issue_responsible_user" });
      const config = await f.management.configuration(f.endpoint.id, "owner-user");
      await f.management.saveConfiguration(
        f.endpoint.id,
        { expectedRevision: config.revision, configuration: { ...config.configuration, defaults: { ...config.configuration.defaults, resolveFixedFindings: true } } },
        "owner-user",
      );
      const head = "b".repeat(40);
      const bot = { __typename: "Bot", login: f.endpoint.botUsername!.replace(/\[bot\]$/, "") };
      const findingThread = { id: "PRRT_later", isResolved: false, comments: { nodes: [{ databaseId: 601, author: bot }] } };
      let unavailable = true;
      f.setSupplementalProviderFetch(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/graphql")) {
          const body = JSON.parse(String(init?.body));
          if (!String(body.query).startsWith("mutation"))
            return Response.json({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [findingThread] } } } } });
          if (unavailable) return new Response("Unavailable", { status: 503, headers: { "retry-after": "120" } });
          findingThread.isResolved = true;
          return Response.json({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
        }
        if (!url.includes("/repos/paperclipai/paperclip/")) return undefined;
        if (init?.method === "POST")
          return Response.json({ id: 990, body: "Fixed", html_url: "https://github.com/test/reply/990", user: { login: f.endpoint.botUsername } });
        if (url.endsWith("/pulls/94"))
          return Response.json({
            number: 94, title: "Fix", body: "", state: "open", draft: false,
            head: { sha: head }, base: { sha: "a".repeat(40), ref: "master" },
            user: { id: 42, login: "octocat", type: "User" }, labels: [],
          });
        return Response.json([]);
      });
      vi.stubGlobal("fetch", f.providerFetch);
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const gateway = createToolGatewayService(db, { toolActionSigningSecret: "github-resolve-retry-test-secret" });
      const gatewaySession = await gateway.createSession({ companyId: f.companyId, agentId: f.assignedAgentId, runId: run.id });
      const session = { companyId: f.companyId, agentId: f.assignedAgentId, issueId: conversation.issueId, runId: run.id };
      const tool = (await githubBotToolsForSession(db, session)).find((candidate) => candidate.upstreamToolName === "resolve_finding")!;
      const parameters = { commentId: "601", reviewedCommit: head, body: "Fixed: the guard now runs first.", idempotencyKey: "resolve-later" };
      const first = await gateway.executeTool({ sessionToken: gatewaySession.token, tool: tool.name, parameters });
      expect(JSON.stringify(first)).toContain("retryable");
      unavailable = false;
      const [action] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, f.endpoint.id), eq(chatActions.kind, "github_review_publication")));
      await db.update(chatActions).set({ result: { ...action.result, retryAt: new Date(0).toISOString() } }).where(eq(chatActions.id, action.id));
      await githubChatReviewService(db, f.providerFetch).processPending();
      expect(findingThread.isResolved).toBe(true);
      // The retry reads the current receipt instead of the first, failed answer.
      expect(await gateway.executeTool({ sessionToken: gatewaySession.token, tool: tool.name, parameters }))
        .toMatchObject({ invocationId: first.invocationId, result: { data: { status: "processed", receipt: { resolved: true } } } });
    }, 25_000);
  });
});
