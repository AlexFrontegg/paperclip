import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, connectionGrants, createDb, heartbeatRuns, issueThreadInteractions, issues,
  toolApplications, toolCatalogEntries, toolConnectionInstalls, toolConnections, toolProfileBindings, toolProfiles,
} from "@paperclipai/db";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { activateUsageLimitFallback, readAgentUsageLimitFallbackState } from "../services/usage-limit-fallback.js";
import { collectDispositionRepairSourceState } from "../services/recovery/disposition-repair.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_SATISFIED_CONNECTION_TEST_DATABASE_URL");
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("the primary's AI sign-in card while the agent is on its usage-limit fallback", () => {
  let db!: ReturnType<typeof createDb>;
  let temp!: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    if (!externalUrl) temp = await startEmbeddedPostgresTestDatabase("paperclip-satisfied-connections-");
    db = createDb(externalUrl ?? temp.connectionString);
    await db.insert(authUsers).values({ id: "connection-owner", name: "Owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
  }, 20_000);
  beforeEach(async () => { await db.execute(sql`truncate table companies cascade`); });
  afterAll(async () => { await db.$client.end({ timeout: 1 }); await temp?.cleanup(); });

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Connections", issuePrefix: "CON", defaultResponsibleUserId: "connection-owner" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "connection-owner", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Assignee", role: "engineer", adapterType: "claude_local", status: "idle", runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    const [task] = await db.insert(issues).values({ id: issueId, companyId, title: "Use Sentry", status: "in_review", assigneeAgentId: agentId, responsibleUserId: "connection-owner" }).returning();
    const [intent] = await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "connection_intent", status: "pending", addresseeUserId: "connection-owner",
      requestedResolverPolicy: "human_only", effectiveResolverPolicy: "human_only", payload: { version: 1, serviceSlug: "sentry", serviceName: "Sentry", requestingAgentId: agentId, requestingAgentName: "Assignee", phase: "requested" } }).returning();
    const [app] = await db.insert(toolApplications).values({ companyId, applicationKey: "sentry", name: "Sentry", type: "mcp_http", status: "active", metadata: { sourceTemplateKey: "sentry" } }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId, applicationId: app!.id, name: "Existing Sentry", uid: "sentry", transport: "mcp_remote", authKind: "api_key", credentialPolicy: "per_user", status: "active", enabled: true, healthStatus: "ok", config: { sourceTemplateKey: "sentry" } }).returning();
    const [grant] = await db.insert(connectionGrants).values({ companyId, connectionId: connection!.id, kind: "user", subjectUserId: "connection-owner", status: "active" }).returning();
    await db.insert(toolConnectionInstalls).values({ companyId, connectionId: connection!.id, targetType: "agent", targetId: agentId });
    const [tool] = await db.insert(toolCatalogEntries).values({ companyId, connectionId: connection!.id, toolName: "sentry-read", name: "sentry-read", versionHash: "v1", status: "active", entryKind: "tool" }).returning();
    const [profile] = await db.insert(toolProfiles).values({ companyId, profileKey: "reads", name: "Reads", defaultAction: "allow", status: "active" }).returning();
    await db.insert(toolProfileBindings).values({ companyId, profileId: profile!.id, targetType: "agent", targetId: agentId });
    return { companyId, agentId, issueId, task: task!, intent: intent!, connection: connection!, grant: grant!, tool: tool!, profile: profile! };
  }
  async function retry(f: Awaited<ReturnType<typeof seed>>) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, issueId: f.issueId,
      status: "scheduled_retry", scheduledRetryReason: "transient_failure", scheduledRetryAt: new Date(), runtimeMode: "legacy",
      responsibleUserId: "connection-owner", contextSnapshot: { issueId: f.issueId }, resultJson: { conversationContinuation: "continue_conversation_v1" } }).returning();
    return run!;
  }

  const signInSetups = ["on the fallback", "not on the fallback", "on the fallback with a question"] as const;
  async function primarySignInCard(f: Awaited<ReturnType<typeof seed>>, run: typeof heartbeatRuns.$inferSelect, setup: typeof signInSetups[number]) {
    const runtimeConfig = { heartbeat: { wakeOnDemand: true },
      usageLimitFallback: { enabled: true, adapterType: "codex_local", adapterConfig: { model: "gpt-fallback-test" }, switchBack: "on_reset", switchWhenUnavailable: true } };
    const [agent] = await db.update(agents).set({ runtimeConfig }).where(eq(agents.id, f.agentId)).returning();
    await db.update(issueThreadInteractions).set({ payload: { version: 1, purpose: "ai", serviceSlug: "anthropic", serviceName: "Anthropic",
      requestingAgentId: f.agentId, requestingAgentName: "Assignee", phase: "requested" } }).where(eq(issueThreadInteractions.id, f.intent.id));
    if (setup !== "not on the fallback") {
      expect(await activateUsageLimitFallback(db, { agent: agent!, run, reason: "primary_signed_out", retryNotBefore: null, now: new Date() }))
        .toMatchObject({ activated: true });
    }
    if (setup === "on the fallback with a question") await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId,
      kind: "ask_user_questions", status: "pending", addresseeUserId: "connection-owner", payload: { version: 1, questions: [] } });
  }

  it.each(signInSetups)("lets the primary's AI sign-in card hold a retry only when the agent is not on its fallback: %s", async (setup) => {
    const f = await seed(); const run = await retry(f);
    await primarySignInCard(f, run, setup);

    const dispatch = createPostgresRunDispatchAdapter(db);
    const gate = await dispatch.evaluateScheduledRetryGate({ companyId: f.companyId, runId: run.id, retryReasonOverride: "transient_failure", now: new Date() });
    if (setup !== "on the fallback") {
      expect(gate).toMatchObject({ allowed: false, errorCode: "issue_waiting_for_response" });
      return;
    }
    expect(gate).toMatchObject({ allowed: true });
    await dispatch.promoteOrCancelDueRetry({ companyId: f.companyId, runId: run.id, now: new Date() });
    await dispatch.cancelStaleQueuedRun({ companyId: f.companyId, runId: run.id, expectedStatus: "queued", now: new Date() });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0].status).toBe("queued");
    expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, f.intent.id)))[0].status).toBe("pending");
    expect(await readAgentUsageLimitFallbackState(db, f.agentId)).toMatchObject({ reason: "primary_signed_out" });
  });

  it.each(signInSetups)("lets the primary's AI sign-in card stop the follow-up after a successful run only when the agent is not on its fallback: %s", async (setup) => {
    const f = await seed(); const run = await retry(f);
    await primarySignInCard(f, run, setup);
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
    const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(await collectDispositionRepairSourceState(db, { issue: task!, excludeRunId: run.id }))
      .toMatchObject(setup === "on the fallback"
        ? { hasDurableWaitingPath: false, durablePathReason: null }
        : { hasDurableWaitingPath: true, durablePathReason: "interaction" });
  });
});
