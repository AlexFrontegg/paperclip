import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agentRuntimeState, agentTaskSessions, agentWakeupRequests, agents, authUsers, companies, companyMemberships, createDb, environments, heartbeatRuns, issueComments, issueRecoveryActions, issues } from "@paperclipai/db";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { getServerAdapter, registerServerAdapter, unregisterServerAdapter } from "../adapters/index.ts";
import * as connectionIntents from "../services/connection-intents.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { taskInterruptionPresentation } from "../services/task-interruption-presentation.js";
import {
  activateUsageLimitFallback,
  clearUsageLimitFallbackState,
  effectiveAgentForRun,
  isRunAiAccountFailure,
  readAgentUsageLimitFallbackState,
  resolveAdapterDispatchForClaim,
  returnUsageLimitFallbackToPrimary,
  suspendUsageLimitFallback,
  usageLimitFallbackRecoveryRetryAt,
} from "../services/usage-limit-fallback.ts";

vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => ({ track: vi.fn(), hashPrivateRef: vi.fn((value: string) => `hashed:${value}`) }) }));

// Fake saved AI accounts by provider: `selectable` pass the account check, `broken` fail while being prepared.
// With `selectable` null the real account services run.
const aiAccounts = vi.hoisted(() => ({ broken: [] as string[], selectable: null as string[] | null }));
vi.mock("../services/ai-connection-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/ai-connection-runtime.js")>();
  return {
    ...actual,
    prepareManagedAiRuntime: async (...args: Parameters<typeof actual.prepareManagedAiRuntime>) => {
      const { binding, config } = args[1];
      if (aiAccounts.broken.includes(binding.provider)) throw new Error("Reconnect this AI account");
      if (!aiAccounts.selectable) return actual.prepareManagedAiRuntime(...args);
      const attribution = { provider: binding.provider, method: binding.method, connectionId: randomUUID(), grantId: randomUUID() };
      const identity = `${binding.provider}-identity`;
      return {
        config,
        attribution,
        accountName: `${binding.provider} account`,
        identity,
        sessionIdentity: `${(binding as { grantId?: string }).grantId ?? binding.provider}:shared:secret:1`,
        cleanup: async () => {},
      } as unknown as Awaited<ReturnType<typeof actual.prepareManagedAiRuntime>>;
    },
  };
});
vi.mock("../services/ai-connections.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/ai-connections.js")>();
  return {
    ...actual,
    aiConnectionService: (...args: Parameters<typeof actual.aiConnectionService>) => {
      const service = actual.aiConnectionService(...args);
      if (!aiAccounts.selectable) return service;
      const selectable = aiAccounts.selectable;
      return {
        ...service,
        select: async (input: Parameters<typeof service.select>[0]) => {
          if (!selectable.includes(input.binding.provider)) throw new Error("Reconnect or validate the selected AI account");
          return {} as Awaited<ReturnType<typeof service.select>>;
        },
      };
    },
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const RESET_AT = "2030-04-22T21:00:00.000Z";
const CODEX_RESET_AT = "2030-04-23T21:00:00.000Z";
const openAiBinding = { provider: "openai", method: "api_key", mode: "responsible_user" };
const anthropicBinding = { provider: "anthropic", method: "api_key", mode: "responsible_user" };
const sharedAnthropicBinding = { provider: "anthropic", method: "subscription", mode: "shared", connectionId: randomUUID(), grantId: randomUUID() };
const sharedOpenAiBinding = { provider: "openai", method: "api_key", mode: "shared", connectionId: randomUUID(), grantId: randomUUID() };
const codexFallback = { enabled: true, adapterType: "codex_local", adapterConfig: { model: "gpt-fallback-test" }, switchBack: "on_reset" };
const claudeFallback = { enabled: true, adapterType: "claude_local", adapterConfig: { model: "claude-fallback-test" }, switchBack: "on_reset" };
const outage: Failure = { errorCode: "transient_upstream", errorFamily: "transient_upstream" };

function creditBalanceExhausted(): AdapterExecutionResult {
  const providerFailure = {
    schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn", category: "quota_exhausted",
    message: "Credit balance is too low", retryability: "requires_action",
  };
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    errorMessage: "Credit balance is too low",
    errorCode: "provider_quota",
    errorFamily: "provider_quota",
    executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false }, errorFamily: "provider_quota", providerFailure },
  };
}

type Failure = { errorCode: string; errorFamily?: NonNullable<AdapterExecutionResult["errorFamily"]> };

function failedExecution(failure: Failure): AdapterExecutionResult {
  const family = failure.errorFamily ? { errorFamily: failure.errorFamily } : {};
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    errorMessage: failure.errorCode,
    errorCode: failure.errorCode,
    ...family,
    executionRecovery: { kind: "bootstrap" as const, providerWorkStarted: false },
    resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false }, ...family },
  };
}

type Execution = { adapterType: string; model: unknown; bypass: unknown; instructionsFilePath: unknown; aiConnection: unknown; runId: string };

describeEmbeddedPostgres("usage-limit fallback", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const executions: Execution[] = [];
  let claudeHitsLimit = true;
  let claudeNeedsBilling = false;
  let claudeFailures: Failure[] = [];
  let codexFailures: Failure[] = [];
  let codexErrorCode: string | null = null;

  function record(adapterType: string, ctx: AdapterExecutionContext) {
    executions.push({
      adapterType,
      model: ctx.config.model,
      bypass: ctx.config.dangerouslyBypassApprovalsAndSandbox,
      instructionsFilePath: ctx.config.instructionsFilePath,
      aiConnection: (ctx.agent as { runtimeConfig?: Record<string, unknown> }).runtimeConfig?.aiConnection,
      runId: ctx.runId,
    });
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-usage-limit-fallback-");
    db = createDb(tempDb.connectionString);
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
    const claude = getServerAdapter("claude_local");
    const codex = getServerAdapter("codex_local");
    registerServerAdapter({
      ...claude,
      execute: async (ctx) => {
        record("claude_local", ctx);
        const failure = claudeFailures.shift();
        if (failure) return failedExecution(failure);
        if (!claudeHitsLimit) return { exitCode: 0, signal: null, timedOut: false };
        if (claudeNeedsBilling) return creditBalanceExhausted();
        return {
          exitCode: 1,
          signal: null,
          timedOut: false,
          errorMessage: "You've hit your session limit - resets at 4pm (America/Chicago).",
          errorCode: "provider_quota",
          errorFamily: "provider_quota",
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
          retryNotBefore: RESET_AT,
          resultJson: {
            executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
            errorFamily: "provider_quota",
            retryNotBefore: RESET_AT,
            providerQuotaRetryNotBefore: RESET_AT,
          },
        };
      },
    });
    registerServerAdapter({
      ...codex,
      execute: async (ctx) => {
        record("codex_local", ctx);
        const failure = codexFailures.shift();
        if (failure) return failedExecution(failure);
        if (!codexErrorCode) return { exitCode: 0, signal: null, timedOut: false, sessionId: "codex-fallback-session" };
        if (codexErrorCode === "credit_balance") return creditBalanceExhausted();
        if (codexErrorCode === "provider_quota") {
          return {
            exitCode: 1,
            signal: null,
            timedOut: false,
            errorMessage: "You've hit your usage limit.",
            errorCode: "provider_quota",
            errorFamily: "provider_quota",
            executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
            retryNotBefore: CODEX_RESET_AT,
            resultJson: {
              executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
              errorFamily: "provider_quota",
              retryNotBefore: CODEX_RESET_AT,
              providerQuotaRetryNotBefore: CODEX_RESET_AT,
            },
          };
        }
        return {
          exitCode: 1,
          signal: null,
          timedOut: false,
          errorMessage: "Codex is not signed in.",
          errorCode: codexErrorCode,
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
          resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
        };
      },
    });
  }, 30_000);

  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    // A retry left scheduled by one test must not be promoted into the next test's runs.
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.status, "scheduled_retry"));
    executions.length = 0;
    claudeHitsLimit = true;
    claudeNeedsBilling = false;
    claudeFailures = [];
    codexFailures = [];
    codexErrorCode = null;
    aiAccounts.broken = [];
    aiAccounts.selectable = null;
  });

  afterAll(async () => {
    unregisterServerAdapter("claude_local");
    unregisterServerAdapter("codex_local");
    await tempDb?.cleanup();
  });

  async function seedAgent(runtimeConfig: Record<string, unknown> = { usageLimitFallback: codexFallback }, adapterType = "claude_local") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Fallback",
      issuePrefix: `F${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "SKynet",
      role: "engineer",
      status: "idle",
      adapterType,
      adapterConfig: { model: `${adapterType}-primary-test`, instructionsFilePath: "/agents/skynet/AGENTS.md", effort: "high" },
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 }, ...runtimeConfig },
      permissions: {},
    });
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    return agent!;
  }

  async function waitForRun(runId: string) {
    await expect.poll(async () => (await heartbeat.getRun(runId))?.status, { timeout: 10_000, interval: 50 })
      .not.toMatch(/^(queued|running)$/);
    return (await heartbeat.getRun(runId))!;
  }

  async function reconcileUntilMonitored(issueId: string) {
    await expect.poll(async () => {
      await heartbeat.reconcileStrandedAssignedIssues();
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      return Boolean((issue?.executionPolicy as Record<string, any> | null)?.monitor);
    }, { timeout: 8_000, interval: 100 }).toBe(true);
  }

  async function retryOf(runId: string) {
    await expect.poll(async () => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId))).length, { timeout: 10_000, interval: 50 })
      .toBe(1);
    const [retry] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
    return retry!;
  }

  async function runRetry(retry: typeof heartbeatRuns.$inferSelect) {
    await heartbeat.promoteDueScheduledRetries(new Date(retry.scheduledRetryAt!.getTime() + 1));
    await heartbeat.resumeQueuedRuns();
    return waitForRun(retry.id);
  }

  function dispatchOf(run: typeof heartbeatRuns.$inferSelect) {
    return (run.runnerProfileJson as Record<string, unknown> | null)?.adapterDispatch as Record<string, unknown> | undefined;
  }

  /** A queued task run that continues a user's comment after an earlier failed run. */
  async function seedUserContinuationRun(agent: typeof agents.$inferSelect) {
    const [company] = await db.select().from(companies).where(eq(companies.id, agent.companyId));
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const issueId = randomUUID();
    const sourceRunId = randomUUID();
    const commentId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId: agent.companyId,
      agentId: agent.id,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId },
      status: "queued",
      runId,
    });
    await db.insert(heartbeatRuns).values({
      id: sourceRunId,
      companyId: agent.companyId,
      agentId: agent.id,
      status: "failed",
      createdAt: new Date("2020-01-01T00:00:00Z"),
      finishedAt: new Date("2020-01-01T00:00:01Z"),
      contextSnapshot: { issueId },
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: agent.companyId,
      agentId: agent.id,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_commented",
        wakeCommentId: commentId,
        previousRunId: sourceRunId,
        explicitUserContinuation: { previousRunId: sourceRunId, commentId },
      },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId: agent.companyId,
      title: "Continue after a failed run",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agent.id,
      checkoutRunId: runId,
      executionRunId: runId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${company!.issuePrefix}-1`,
      startedAt: new Date(),
    });
    // A retry takes its task from the run's own scope, not from its context.
    await db.update(heartbeatRuns).set({ scopeKind: "issue", issueId }).where(eq(heartbeatRuns.id, runId));
    const [comment] = await db.insert(issueComments).values({
      id: commentId,
      companyId: agent.companyId,
      issueId,
      authorType: "user",
      authorUserId: "responsible-user",
      body: "Continue the task.",
    }).returning();
    await db.insert(issueRecoveryActions).values({
      companyId: agent.companyId,
      sourceIssueId: issueId,
      kind: "active_run_watchdog",
      cause: "legacy_execution_requires_reconciliation",
      fingerprint: sourceRunId,
      status: "resolved",
      outcome: "cancelled",
      nextAction: "User continued.",
      evidence: {
        explicitUserContinuation: {
          runId,
          previousRunId: sourceRunId,
          commentId,
          actorId: "responsible-user",
          recordedAt: new Date().toISOString(),
          commentUpdatedAt: comment!.updatedAt.toISOString(),
          commentBodyHash: createHash("sha256").update(comment!.body).digest("hex"),
        },
      },
    });
    return runId;
  }

  it("switches to the fallback right away and runs the retry on Codex with the agent's shared settings", async () => {
    const agent = await seedAgent();
    const first = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
    const failed = await waitForRun(first!.id);
    expect(failed.errorCode).toBe("provider_quota");

    const retry = await retryOf(first!.id);
    const state = await readAgentUsageLimitFallbackState(db, agent.id);
    expect(state).toMatchObject({ activeUntil: RESET_AT, primaryAdapterType: "claude_local", fallbackAdapterType: "codex_local", sourceRunId: first!.id });
    expect(retry.scheduledRetryAt!.getTime()).toBeLessThan(Date.parse(RESET_AT));
    expect(retry.scheduledRetryAt!.getTime() - Date.now()).toBeLessThan(5 * 60_000);

    const finished = await runRetry(retry);
    expect(finished.status).toBe("succeeded");
    expect(dispatchOf(finished)).toEqual({ adapterType: "codex_local", lane: "fallback", primaryAdapterType: "claude_local", fallbackUntil: RESET_AT });
    expect(executions.map((execution) => execution.adapterType)).toEqual(["claude_local", "codex_local"]);
    expect(executions[1]).toMatchObject({ model: "gpt-fallback-test", instructionsFilePath: "/agents/skynet/AGENTS.md" });

    const [stored] = await db.select().from(agents).where(eq(agents.id, agent.id));
    expect(stored!.adapterType).toBe("claude_local");
  });

  it("waits for the reset as before when no fallback is configured", async () => {
    const agent = await seedAgent({});
    const first = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
    await waitForRun(first!.id);
    const retry = await retryOf(first!.id);
    expect(retry.scheduledRetryAt!.toISOString()).toBe(RESET_AT);
    expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
  });

  it("lets the fallback take a usage limit that gives no reset time", async () => {
    const agent = await seedAgent();
    claudeNeedsBilling = true;
    const first = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
    await waitForRun(first!.id);
    const retry = await retryOf(first!.id);
    expect(retry.scheduledRetryAt!.getTime() - Date.now()).toBeLessThan(5 * 60_000);
    expect(await readAgentUsageLimitFallbackState(db, agent.id)).toMatchObject({ sourceRunId: first!.id, fallbackAdapterType: "codex_local" });
    expect(dispatchOf(await runRetry(retry))?.lane).toBe("fallback");
  });

  it("asks a person about a usage limit with no reset time when no fallback is configured", async () => {
    const agent = await seedAgent({});
    claudeNeedsBilling = true;
    const first = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
    await waitForRun(first!.id);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, first!.id))).toEqual([]);
  });

  it("switches back to the primary once the reset time has passed", async () => {
    const agent = await seedAgent();
    claudeHitsLimit = false;
    await db.insert(agentRuntimeState).values({
      agentId: agent.id,
      companyId: agent.companyId,
      adapterType: "claude_local",
      stateJson: { usageLimitFallback: {
        activeUntil: "2020-01-01T00:00:00.000Z",
        activatedAt: "2019-12-31T23:00:00.000Z",
        sourceRunId: randomUUID(),
        primaryAdapterType: "claude_local",
        fallbackAdapterType: "codex_local",
        reason: "provider_quota",
      } },
    });
    const run = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
    const finished = await waitForRun(run!.id);
    expect(finished.status).toBe("succeeded");
    expect(dispatchOf(finished)).toEqual({ adapterType: "claude_local" });
    expect(executions.map((execution) => execution.adapterType)).toEqual(["claude_local"]);
    expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
  });

  it("clears the primary's stale session for a task after a fallback turn", async () => {
    const agent = await seedAgent();
    const taskKey = "issue-task";
    await db.insert(agentTaskSessions).values({
      companyId: agent.companyId,
      agentId: agent.id,
      adapterType: "claude_local",
      taskKey,
      sessionParamsJson: { sessionId: "claude-session" },
      sessionDisplayId: "claude-session",
    });
    await activateUsageLimitFallback(db, {
      agent,
      run: { id: randomUUID(), runnerProfileJson: {}, responsibleUserId: null } as typeof heartbeatRuns.$inferSelect,
      retryNotBefore: new Date(RESET_AT),
      now: new Date(),
    });
    const run = await heartbeat.invoke(agent.id, "on_demand", { taskKey }, "manual");
    const finished = await waitForRun(run!.id);
    expect(dispatchOf(finished)?.lane).toBe("fallback");
    // Sessions are settled just after the run is marked finished.
    await expect.poll(async () => {
      const sessions = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agent.id));
      return sessions.filter((session) => session.adapterType === "claude_local" && session.taskKey === taskKey);
    }, { timeout: 10_000, interval: 50 }).toEqual([]);
  });

  it("clears the fallback's stale session for a task after a primary turn", async () => {
    const agent = await seedAgent();
    const taskKey = "issue-task";
    await db.insert(agentTaskSessions).values({
      companyId: agent.companyId,
      agentId: agent.id,
      adapterType: "codex_local",
      taskKey,
      sessionParamsJson: { sessionId: "codex-session" },
      sessionDisplayId: "codex-session",
    });
    claudeHitsLimit = false;
    const run = await heartbeat.invoke(agent.id, "on_demand", { taskKey }, "manual");
    const finished = await waitForRun(run!.id);
    expect(finished.status).toBe("succeeded");
    expect(dispatchOf(finished)?.lane).not.toBe("fallback");
    expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
    await expect.poll(async () => {
      const sessions = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agent.id));
      return sessions.filter((session) => session.adapterType === "codex_local" && session.taskKey === taskKey);
    }, { timeout: 10_000, interval: 50 }).toEqual([]);
  });

  async function activeFallback(agent: typeof agents.$inferSelect, until = RESET_AT) {
    const activation = await activateUsageLimitFallback(db, {
      agent,
      run: { id: randomUUID(), runnerProfileJson: {}, responsibleUserId: null } as typeof heartbeatRuns.$inferSelect,
      retryNotBefore: new Date(until),
      now: new Date(),
    });
    expect(activation.activated).toBe(true);
  }

  it("suspends a fallback that cannot sign in and makes the retry wait for the primary's reset", async () => {
    const agent = await seedAgent();
    await activeFallback(agent);
    codexErrorCode = "codex_auth_required";
    const run = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
    const failed = await waitForRun(run!.id);
    expect(failed.errorCode).toBe("codex_auth_required");
    const retry = await retryOf(run!.id);
    expect(retry.scheduledRetryAt!.toISOString()).toBe(RESET_AT);
    expect((await readAgentUsageLimitFallbackState(db, agent.id))?.suspendedReason).toBe("codex_auth_required");
    expect(await resolveAdapterDispatchForClaim(db, agent, { responsibleUserId: null }, new Date())).toEqual({ adapterType: "claude_local" });
    expect(await readAgentUsageLimitFallbackState(db, agent.id)).not.toBeNull();
  });

  it("makes a user's continuation wait for the primary's reset after cleanup when the fallback cannot sign in", async () => {
    const agent = await seedAgent();
    await activeFallback(agent);
    codexErrorCode = "codex_auth_required";
    const runId = await seedUserContinuationRun(agent);
    await heartbeat.resumeQueuedRuns();
    expect((await waitForRun(runId)).errorCode).toBe("codex_auth_required");
    const retry = await retryOf(runId);
    expect(retry.scheduledRetryAt!.toISOString()).toBe(RESET_AT);
    expect(retry.contextSnapshot).toMatchObject({ explicitUserContinuation: { previousRunId: runId } });
    expect((await readAgentUsageLimitFallbackState(db, agent.id))?.suspendedReason).toBe("codex_auth_required");
  });

  it("suspends a fallback whose account cannot be prepared and makes the retry wait for the primary's reset", async () => {
    const agent = await seedAgent({ usageLimitFallback: { ...codexFallback, aiConnection: sharedOpenAiBinding } });
    aiAccounts.selectable = ["openai"];
    aiAccounts.broken = ["openai"];
    await activeFallback(agent);
    const run = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
    const failed = await waitForRun(run!.id);
    expect(failed.errorCode).toBe("configuration_incomplete");
    const retry = await retryOf(run!.id);
    expect(retry.scheduledRetryAt!.toISOString()).toBe(RESET_AT);
    expect((await readAgentUsageLimitFallbackState(db, agent.id))?.suspendedReason).toBe("configuration_incomplete");
    expect(executions).toEqual([]);
  });

  it("still waits for the primary when the broken fallback used the last retry", async () => {
    const agent = await seedAgent();
    claudeFailures = [outage];
    codexErrorCode = "codex_auth_required";
    const first = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
    await waitForRun(first!.id);
    const quotaRun = await runRetry(await retryOf(first!.id));
    expect(quotaRun.errorCode).toBe("provider_quota");
    const fallbackRun = await runRetry(await retryOf(quotaRun.id));
    expect(dispatchOf(fallbackRun)?.lane).toBe("fallback");
    expect(fallbackRun.errorCode).toBe("codex_auth_required");
    const waitForPrimary = await retryOf(fallbackRun.id);
    expect(waitForPrimary.scheduledRetryAt!.toISOString()).toBe(RESET_AT);
  });

  it("waits only until the primary is back when the fallback hits its own usage limit", async () => {
    const agent = await seedAgent();
    const primaryBackAt = "2030-04-22T18:00:00.000Z";
    await activeFallback(agent, primaryBackAt);
    codexErrorCode = "provider_quota";
    const run = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
    const failed = await waitForRun(run!.id);
    expect(dispatchOf(failed)?.lane).toBe("fallback");
    const retry = await retryOf(run!.id);
    expect(retry.scheduledRetryAt!.toISOString()).toBe(primaryBackAt);
  });

  it("shows the wait for the primary, not a billing request, when the fallback account runs out of credit", async () => {
    const agent = await seedAgent();
    const primaryBackAt = "2030-04-22T18:00:00.000Z";
    await activeFallback(agent, primaryBackAt);
    codexErrorCode = "credit_balance";
    const [company] = await db.select().from(companies).where(eq(companies.id, agent.companyId));
    const [issue] = await db.insert(issues).values({
      companyId: agent.companyId,
      title: "Task on the fallback",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agent.id,
      issueNumber: 1,
      identifier: `${company!.issuePrefix}-1`,
    }).returning();

    const run = await heartbeat.wakeup(agent.id, { source: "automation", triggerDetail: "system", contextSnapshot: { issueId: issue!.id } });
    const failed = await waitForRun(run!.id);
    expect(dispatchOf(failed)?.lane).toBe("fallback");
    const retry = await retryOf(run!.id);
    expect(retry.scheduledRetryAt!.toISOString()).toBe(primaryBackAt);
    expect(await taskInterruptionPresentation(db, issue!)).toMatchObject({ state: "retry_scheduled", nextRetryAt: primaryBackAt, userAction: null });
  });

  /** A primary-lane Runner turn that stopped on Claude's session limit. */
  async function recordPrimaryUsageLimit(agent: typeof agents.$inferSelect, finishedAt: Date) {
    await db.insert(heartbeatRuns).values({
      companyId: agent.companyId,
      agentId: agent.id,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "failed",
      runtimeMode: "native",
      errorCode: "native_provider_usage_limit",
      startedAt: new Date(finishedAt.getTime() - 60_000),
      finishedAt,
      resultJson: { providerFailure: {
        schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn", category: "quota_exhausted",
        message: "ACP agent reported a terminal limit failure.\nYou've hit your session limit", retryability: "requires_action",
        retryAt: new Date(finishedAt.getTime() + 3 * 60 * 60_000).toISOString(),
      } },
    });
  }

  async function automationRun(agent: typeof agents.$inferSelect) {
    return waitForRun((await heartbeat.invoke(agent.id, "automation", {}, "system"))!.id);
  }

  it("runs the fallback while the primary's provider limit holds only the primary's work", async () => {
    const agent = await seedAgent();
    await recordPrimaryUsageLimit(agent, new Date(Date.now() - 60_000));
    await activeFallback(agent);
    claudeHitsLimit = false;

    const onFallback = await automationRun(agent);
    expect(dispatchOf(onFallback)?.lane).toBe("fallback");
    expect(onFallback.status).toBe("succeeded");

    await suspendUsageLimitFallback(db, agent.id, "codex_auth_required", new Date());
    const onPrimary = await automationRun(agent);
    expect(dispatchOf(onPrimary)?.lane).not.toBe("fallback");
    expect(onPrimary).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
    expect(executions.map((execution) => execution.adapterType)).toEqual(["codex_local"]);
  });

  it("runs the fallback for a task with its own environment while the primary's provider limit holds", async () => {
    const agent = await seedAgent();
    await recordPrimaryUsageLimit(agent, new Date(Date.now() - 60_000));
    await activeFallback(agent);
    claudeHitsLimit = false;
    const [company] = await db.select().from(companies).where(eq(companies.id, agent.companyId));
    const [environment] = await db.select().from(environments).where(eq(environments.driver, "local"));
    const [issue] = await db.insert(issues).values({
      companyId: agent.companyId,
      title: "Task with its own environment",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agent.id,
      issueNumber: 1,
      identifier: `${company!.issuePrefix}-1`,
      executionWorkspaceSettings: { environmentId: environment!.id },
    }).returning();

    const run = await heartbeat.wakeup(agent.id, { source: "automation", triggerDetail: "system", contextSnapshot: { issueId: issue!.id } });
    const finished = await waitForRun(run!.id);
    expect(dispatchOf(finished)?.lane).toBe("fallback");
    expect(finished.errorCode).not.toBe("provider_limit_wait");
    expect(executions.map((execution) => execution.adapterType)).toEqual(["codex_local"]);
  });

  /** A fallback-lane run that stopped on the fallback account's own usage limit. */
  async function recordFallbackUsageLimit(agent: typeof agents.$inferSelect) {
    await db.insert(heartbeatRuns).values({
      companyId: agent.companyId,
      agentId: agent.id,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "failed",
      errorCode: "provider_quota",
      startedAt: new Date(Date.now() - 120_000),
      finishedAt: new Date(Date.now() - 60_000),
      runnerProfileJson: { adapterDispatch: { adapterType: "codex_local", lane: "fallback", primaryAdapterType: "claude_local", fallbackUntil: RESET_AT } },
      resultJson: { errorFamily: "provider_quota", retryNotBefore: CODEX_RESET_AT },
    });
  }

  it("lets fallback-lane work start despite the fallback account's own limit; only the failed run's retry waits", async () => {
    const agent = await seedAgent();
    await activeFallback(agent);
    await recordFallbackUsageLimit(agent);

    const onFallback = await automationRun(agent);
    expect(dispatchOf(onFallback)?.lane).toBe("fallback");
    expect(onFallback.status).toBe("succeeded");
    expect(executions.map((execution) => execution.adapterType)).toEqual(["codex_local"]);
  });

  it("does not hold the primary for the fallback account's own limit", async () => {
    const agent = await seedAgent();
    await activeFallback(agent);
    await recordFallbackUsageLimit(agent);
    await suspendUsageLimitFallback(db, agent.id, "codex_auth_required", new Date());
    claudeHitsLimit = false;

    const onPrimary = await automationRun(agent);
    expect(dispatchOf(onPrimary)?.lane).not.toBe("fallback");
    expect(onPrimary.status).toBe("succeeded");
    expect(executions.map((execution) => execution.adapterType)).toEqual(["claude_local"]);
  });

  it("runs the primary again after Return to primary, despite its earlier limit", async () => {
    const agent = await seedAgent();
    await recordPrimaryUsageLimit(agent, new Date(Date.now() - 60_000));
    await activeFallback(agent);
    await returnUsageLimitFallbackToPrimary(db, agent.id, new Date());
    claudeHitsLimit = false;

    const onPrimary = await automationRun(agent);
    expect(dispatchOf(onPrimary)?.lane).not.toBe("fallback");
    expect(onPrimary.status).toBe("succeeded");
    expect(executions.map((execution) => execution.adapterType)).toEqual(["claude_local"]);
  });

  it("still holds the primary for a limit it reports after Return to primary", async () => {
    const agent = await seedAgent();
    await activeFallback(agent);
    await returnUsageLimitFallbackToPrimary(db, agent.id, new Date(Date.now() - 60_000));
    await recordPrimaryUsageLimit(agent, new Date());

    const held = await automationRun(agent);
    expect(held).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
    expect(executions).toEqual([]);
  });

  it("drops a fallback account attribution copied into a primary run", async () => {
    const agent = await seedAgent();
    claudeHitsLimit = false;
    const run = await heartbeat.invoke(agent.id, "on_demand", {
      aiConnection: { provider: "openai", method: "api_key", connectionId: randomUUID(), grantId: randomUUID(), identity: "fallback" },
    }, "manual");
    const finished = await waitForRun(run!.id);
    expect(dispatchOf(finished)).toEqual({ adapterType: "claude_local" });
    expect((finished.contextSnapshot as Record<string, unknown>).aiConnection).toBeUndefined();
  });

  it("drops the primary's account attribution from a fallback run that has no managed account", async () => {
    const agent = await seedAgent();
    await activeFallback(agent);
    const run = await heartbeat.invoke(agent.id, "on_demand", {
      aiConnection: { provider: "anthropic", method: "subscription", connectionId: randomUUID(), grantId: randomUUID(), identity: "primary" },
    }, "manual");
    const finished = await waitForRun(run!.id);
    expect(dispatchOf(finished)?.lane).toBe("fallback");
    expect((finished.contextSnapshot as Record<string, unknown>).aiConnection).toBeUndefined();
  });

  it("starts the fallback fresh in a new window by clearing its old task sessions", async () => {
    const agent = await seedAgent();
    await db.insert(agentTaskSessions).values({
      companyId: agent.companyId,
      agentId: agent.id,
      adapterType: "codex_local",
      taskKey: "issue-task",
      sessionParamsJson: { sessionId: "codex-old-window" },
      sessionDisplayId: "codex-old-window",
    });
    await activeFallback(agent);
    const sessions = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agent.id));
    expect(sessions.filter((session) => session.adapterType === "codex_local")).toEqual([]);
  });

  describe("state", () => {
    const quotaRun = (overrides: Partial<typeof heartbeatRuns.$inferSelect> = {}) =>
      ({ id: randomUUID(), runnerProfileJson: {}, responsibleUserId: null, ...overrides }) as typeof heartbeatRuns.$inferSelect;

    it("does not switch for a model at capacity, which is the provider's outage rather than this account's limit", async () => {
      const agent = await seedAgent();
      const activation = await activateUsageLimitFallback(db, {
        agent,
        run: quotaRun({ error: "Selected model is at capacity. Please try a different model." }),
        retryNotBefore: null,
        now: new Date(),
      });
      expect(activation).toEqual({ activated: false, reason: "provider_capacity" });
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
    });

    it("ends the fallback at claim once the primary runs on another account", async () => {
      const agent = await seedAgent({ aiConnection: sharedAnthropicBinding, usageLimitFallback: { ...codexFallback, aiConnection: openAiBinding } });
      aiAccounts.selectable = ["anthropic", "openai"];
      await activeFallback(agent);
      expect(await resolveAdapterDispatchForClaim(db, agent, { responsibleUserId: null }, new Date())).toMatchObject({ lane: "fallback" });
      const replacedAccount = { ...sharedAnthropicBinding, connectionId: randomUUID(), grantId: randomUUID() };
      const replaced = { ...agent, runtimeConfig: { ...agent.runtimeConfig, aiConnection: replacedAccount } };
      expect(await resolveAdapterDispatchForClaim(db, replaced, { responsibleUserId: null }, new Date())).toEqual({ adapterType: "claude_local" });
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
    });

    it("keeps a fallback saved before the primary's account was recorded", async () => {
      const agent = await seedAgent({ aiConnection: sharedAnthropicBinding, usageLimitFallback: { ...codexFallback, aiConnection: openAiBinding } });
      aiAccounts.selectable = ["anthropic", "openai"];
      await activeFallback(agent);
      const { primaryAiConnection: _recorded, ...olderState } = (await readAgentUsageLimitFallbackState(db, agent.id))!;
      await db.update(agentRuntimeState).set({ stateJson: { usageLimitFallback: olderState } }).where(eq(agentRuntimeState.agentId, agent.id));
      const replaced = { ...agent, runtimeConfig: { ...agent.runtimeConfig, aiConnection: { ...sharedAnthropicBinding, grantId: randomUUID() } } };
      expect(await resolveAdapterDispatchForClaim(db, replaced, { responsibleUserId: null }, new Date())).toMatchObject({ lane: "fallback" });
    });

    it("keeps the later end time when two quota failures race", async () => {
      const agent = await seedAgent();
      const now = new Date("2030-04-22T10:00:00.000Z");
      await activateUsageLimitFallback(db, { agent, run: quotaRun(), retryNotBefore: new Date("2030-04-22T20:00:00.000Z"), now });
      await activateUsageLimitFallback(db, { agent, run: quotaRun(), retryNotBefore: new Date("2030-04-22T15:00:00.000Z"), now });
      expect((await readAgentUsageLimitFallbackState(db, agent.id))?.activeUntil).toBe("2030-04-22T20:00:00.000Z");
    });

    it("uses a one-hour window when the provider gives no reset time", async () => {
      const agent = await seedAgent();
      const now = new Date("2030-04-22T10:00:00.000Z");
      await activateUsageLimitFallback(db, { agent, run: quotaRun(), retryNotBefore: null, now });
      expect((await readAgentUsageLimitFallbackState(db, agent.id))?.activeUntil).toBe("2030-04-22T11:00:00.000Z");
    });

    it("does not activate again for a run that already ran on the fallback", async () => {
      const agent = await seedAgent();
      const result = await activateUsageLimitFallback(db, {
        agent,
        run: quotaRun({ runnerProfileJson: { adapterDispatch: { adapterType: "codex_local", lane: "fallback" } } }),
        retryNotBefore: null,
        now: new Date(),
      });
      expect(result).toEqual({ activated: false, reason: "already_on_fallback" });
    });

    it("suspends without touching a newer end time, and does nothing once the fallback was cleared", async () => {
      const agent = await seedAgent();
      const now = new Date("2030-04-22T10:00:00.000Z");
      await activateUsageLimitFallback(db, { agent, run: quotaRun(), retryNotBefore: new Date("2030-04-22T15:00:00.000Z"), now });
      await activateUsageLimitFallback(db, { agent, run: quotaRun(), retryNotBefore: new Date(RESET_AT), now });
      expect(await suspendUsageLimitFallback(db, agent.id, "codex_auth_required", now)).toMatchObject({ activeUntil: RESET_AT, suspendedReason: "codex_auth_required" });
      await clearUsageLimitFallbackState(db, agent.id);
      expect(await suspendUsageLimitFallback(db, agent.id, "codex_auth_required", now)).toBeNull();
    });

    it("lets recovery's quota wait for a fallback run that hit its own limit end when the primary is back", async () => {
      const agent = await seedAgent();
      const now = new Date("2030-04-22T10:00:00.000Z");
      await activateUsageLimitFallback(db, { agent, run: quotaRun(), retryNotBefore: new Date("2030-04-22T15:00:00.000Z"), now });
      const [fallbackRun] = await db.insert(heartbeatRuns).values({
        companyId: agent.companyId,
        agentId: agent.id,
        status: "failed",
        errorCode: "provider_quota",
        runnerProfileJson: { adapterDispatch: { adapterType: "codex_local", lane: "fallback" } },
      }).returning();
      const input = { agentId: agent.id, runId: fallbackRun!.id, now };
      expect(await usageLimitFallbackRecoveryRetryAt(db, { ...input, providerRetryAt: new Date(RESET_AT) }))
        .toEqual({ retryAt: new Date("2030-04-22T15:00:00.000Z"), activated: null });
      expect(await usageLimitFallbackRecoveryRetryAt(db, { ...input, providerRetryAt: new Date("2030-04-22T12:00:00.000Z") })).toBeNull();
    });

    it("does not activate when the fallback account cannot be used", async () => {
      const agent = await seedAgent({
        usageLimitFallback: { ...codexFallback, aiConnection: { provider: "openai", method: "api_key", mode: "responsible_user" } },
      });
      const result = await activateUsageLimitFallback(db, { agent, run: quotaRun(), retryNotBefore: null, now: new Date() });
      expect(result).toEqual({ activated: false, reason: "fallback_ai_connection_unavailable" });
    });

    it("clears state at claim when the fallback was disabled, and only for the activation it saw", async () => {
      const agent = await seedAgent();
      const now = new Date("2030-04-22T10:00:00.000Z");
      const activation = await activateUsageLimitFallback(db, { agent, run: quotaRun(), retryNotBefore: new Date(RESET_AT), now });
      expect(activation.activated).toBe(true);
      await clearUsageLimitFallbackState(db, agent.id, "2000-01-01T00:00:00.000Z");
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).not.toBeNull();
      const disabled = { ...agent, runtimeConfig: { ...(agent.runtimeConfig as Record<string, unknown>), usageLimitFallback: { ...codexFallback, enabled: false } } };
      expect(await resolveAdapterDispatchForClaim(db, disabled as typeof agent, { responsibleUserId: null }, now)).toEqual({ adapterType: "claude_local" });
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
    });
  });

  it("sends only this run to the primary when its user cannot use the fallback account, and keeps the agent's fallback", async () => {
    const agent = await seedAgent();
    await activeFallback(agent);
    const withAccount = {
      ...agent,
      runtimeConfig: { ...(agent.runtimeConfig as Record<string, unknown>), usageLimitFallback: { ...codexFallback, aiConnection: { provider: "openai", method: "api_key", mode: "responsible_user" } } },
    } as typeof agent;
    expect(await resolveAdapterDispatchForClaim(db, withAccount, { responsibleUserId: null }, new Date())).toEqual({ adapterType: "claude_local" });
    expect(await readAgentUsageLimitFallbackState(db, agent.id)).not.toBeNull();
  });

  it("resets a task's sessions on both the primary and the fallback adapter, and no others", async () => {
    const agent = await seedAgent();
    const session = (adapterType: string) => ({
      companyId: agent.companyId,
      agentId: agent.id,
      adapterType,
      taskKey: "issue-task",
      sessionParamsJson: { sessionId: `${adapterType}-session` },
      sessionDisplayId: `${adapterType}-session`,
    });
    await db.insert(agentTaskSessions).values([session("claude_local"), session("codex_local"), session("gemini_local")]);
    const reset = await heartbeat.resetRuntimeSession(agent.id, { taskKey: "issue-task" });
    expect(reset?.clearedTaskSessions).toBe(2);
    const remaining = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agent.id));
    expect(remaining.map((row) => row.adapterType)).toEqual(["gemini_local"]);
  });

  describe("Codex as the primary", () => {
    it("switches to Claude when Codex hits its usage limit", async () => {
      const agent = await seedAgent({ usageLimitFallback: claudeFallback }, "codex_local");
      codexErrorCode = "provider_quota";
      claudeHitsLimit = false;
      const first = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
      expect((await waitForRun(first!.id)).errorCode).toBe("provider_quota");
      const finished = await runRetry(await retryOf(first!.id));
      expect(finished.status).toBe("succeeded");
      expect(dispatchOf(finished)).toMatchObject({ adapterType: "claude_local", lane: "fallback", primaryAdapterType: "codex_local" });
      expect(executions.map((execution) => execution.adapterType)).toEqual(["codex_local", "claude_local"]);
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).toMatchObject({ reason: "provider_quota", activeUntil: CODEX_RESET_AT });
    });

    it("switches to Claude when Codex stays down after one retry", async () => {
      const agent = await seedAgent({ usageLimitFallback: { ...claudeFallback, switchWhenUnavailable: true } }, "codex_local");
      codexFailures = [outage, outage];
      claudeHitsLimit = false;
      const first = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
      await waitForRun(first!.id);
      await runRetry(await retryOf(first!.id));
      const finished = await runRetry(await retryOf((await retryOf(first!.id)).id));
      expect(finished.status).toBe("succeeded");
      expect(executions.map((execution) => execution.adapterType)).toEqual(["codex_local", "codex_local", "claude_local"]);
      expect((await readAgentUsageLimitFallbackState(db, agent.id))?.reason).toBe("provider_outage");
    });
  });

  describe("when the primary is down or signed out", () => {
    const whenUnavailable = { usageLimitFallback: { ...codexFallback, switchWhenUnavailable: true } };

    it("retries Claude once, then runs on Codex for 30 minutes", async () => {
      const agent = await seedAgent(whenUnavailable);
      claudeFailures = [outage, outage];
      const first = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
      await waitForRun(first!.id);
      const secondTry = await runRetry(await retryOf(first!.id));
      expect(dispatchOf(secondTry)).toEqual({ adapterType: "claude_local" });
      const activatedAt = Date.now();
      const finished = await runRetry(await retryOf(secondTry.id));
      expect(finished.status).toBe("succeeded");
      expect(dispatchOf(finished)?.lane).toBe("fallback");
      const state = await readAgentUsageLimitFallbackState(db, agent.id);
      expect(state?.reason).toBe("provider_outage");
      expect(Date.parse(state!.activeUntil) - activatedAt).toBeGreaterThan(25 * 60_000);
      expect(Date.parse(state!.activeUntil) - activatedAt).toBeLessThan(35 * 60_000);
    });

    it("keeps retrying the primary when the fallback is set for usage limits only", async () => {
      const agent = await seedAgent();
      claudeFailures = [outage, outage];
      const first = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
      await waitForRun(first!.id);
      const secondTry = await runRetry(await retryOf(first!.id));
      expect(secondTry.errorCode).toBe("transient_upstream");
      await retryOf(secondTry.id);
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
    });

    it("moves to Codex right away when Claude's login fails", async () => {
      const agent = await seedAgent(whenUnavailable);
      claudeFailures = [{ errorCode: "claude_auth_required" }];
      const first = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
      expect((await waitForRun(first!.id)).errorCode).toBe("claude_auth_required");
      const finished = await runRetry(await retryOf(first!.id));
      expect(finished.status).toBe("succeeded");
      expect(dispatchOf(finished)?.lane).toBe("fallback");
      const state = await readAgentUsageLimitFallbackState(db, agent.id);
      expect(state?.reason).toBe("primary_signed_out");
      expect(state?.waitForReconnect).toBeUndefined();
    });

    it("moves to Codex once the run is cleaned up when the signed-out turn continued a user's comment", async () => {
      const agent = await seedAgent(whenUnavailable);
      claudeFailures = [{ errorCode: "claude_auth_required" }];
      const runId = await seedUserContinuationRun(agent);
      // The sign-in card blocks the run, so generic recovery leaves the retry to the fallback.
      const realConnectionIntentService = connectionIntents.connectionIntentService;
      const signInCard = vi.spyOn(connectionIntents, "connectionIntentService").mockImplementation((...args) => ({
        ...realConnectionIntentService(...args),
        requestForRunAuthFailure: async () => ({ interactionId: randomUUID() }),
      }) as unknown as ReturnType<typeof realConnectionIntentService>);
      try {
        await heartbeat.resumeQueuedRuns();
        const failed = await waitForRun(runId);
        expect(failed).toMatchObject({ errorCode: "claude_auth_required" });
        const retry = await retryOf(runId);
        expect((await heartbeat.getRun(runId))?.livenessState).toBe("blocked");
        expect(retry.contextSnapshot).toMatchObject({ explicitUserContinuation: { previousRunId: runId } });
        const finished = await runRetry(retry);
        expect(finished.status).toBe("succeeded");
        expect(dispatchOf(finished)?.lane).toBe("fallback");
        expect(await readAgentUsageLimitFallbackState(db, agent.id)).toMatchObject({ reason: "primary_signed_out" });
      } finally {
        signInCard.mockRestore();
      }
    });

    it("moves to Codex when Claude's managed account cannot be prepared, until it is reconnected", async () => {
      const agent = await seedAgent({
        aiConnection: sharedAnthropicBinding,
        usageLimitFallback: { ...codexFallback, aiConnection: openAiBinding, switchWhenUnavailable: true },
      });
      aiAccounts.selectable = ["openai"];
      aiAccounts.broken = ["anthropic"];
      const first = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
      expect((await waitForRun(first!.id)).errorCode).toBe("configuration_incomplete");
      const finished = await runRetry(await retryOf(first!.id));
      expect(finished.status).toBe("succeeded");
      expect(dispatchOf(finished)?.lane).toBe("fallback");
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).toMatchObject({ reason: "primary_signed_out", waitForReconnect: true });
      expect(executions.map((execution) => execution.adapterType)).toEqual(["codex_local"]);
    });

    it("retries a blip on the fallback soon instead of waiting for the primary's reset", async () => {
      const agent = await seedAgent();
      codexFailures = [outage];
      const first = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
      expect((await waitForRun(first!.id)).errorCode).toBe("provider_quota");
      const fallbackRun = await runRetry(await retryOf(first!.id));
      expect(dispatchOf(fallbackRun)?.lane).toBe("fallback");
      expect(fallbackRun.errorCode).toBe("transient_upstream");
      const retry = await retryOf(fallbackRun.id);
      expect(retry.scheduledRetryAt!.getTime() - Date.now()).toBeLessThan(10 * 60_000);
      expect((await readAgentUsageLimitFallbackState(db, agent.id))?.reason).toBe("provider_quota");
    });

    const signedOutManagedAgent = () => seedAgent({
      aiConnection: sharedAnthropicBinding,
      usageLimitFallback: { ...codexFallback, aiConnection: openAiBinding, switchWhenUnavailable: true },
    });
    const signedOutRun = () => ({ id: randomUUID(), runnerProfileJson: {}, responsibleUserId: null }) as typeof heartbeatRuns.$inferSelect;

    it("lets a suspended fallback lapse after its window even while the primary is still signed out", async () => {
      const agent = await signedOutManagedAgent();
      aiAccounts.selectable = ["openai"];
      const now = new Date("2030-04-22T10:00:00.000Z");
      await activateUsageLimitFallback(db, { agent, run: signedOutRun(), reason: "primary_signed_out", retryNotBefore: null, now });
      await suspendUsageLimitFallback(db, agent.id, "codex_auth_required", now);
      expect(await resolveAdapterDispatchForClaim(db, agent, { responsibleUserId: null }, new Date("2030-04-22T10:10:00.000Z")))
        .toEqual({ adapterType: "claude_local" });
      expect((await readAgentUsageLimitFallbackState(db, agent.id))?.activeUntil).toBe("2030-04-22T10:30:00.000Z");
      await resolveAdapterDispatchForClaim(db, agent, { responsibleUserId: null }, new Date("2030-04-22T11:00:00.000Z"));
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
    });

    it("keeps a longer usage-limit window when the primary also signs out", async () => {
      const agent = await signedOutManagedAgent();
      aiAccounts.selectable = ["openai"];
      const now = new Date("2030-04-22T10:00:00.000Z");
      await activateUsageLimitFallback(db, { agent, run: signedOutRun(), retryNotBefore: new Date(RESET_AT), now });
      await activateUsageLimitFallback(db, { agent, run: signedOutRun(), reason: "primary_signed_out", retryNotBefore: null, now });
      const state = await readAgentUsageLimitFallbackState(db, agent.id);
      expect(state).toMatchObject({ reason: "provider_quota", activeUntil: RESET_AT });
      expect(state?.waitForReconnect).toBeUndefined();
    });

    it("ends an outage switch once the setting is turned off", async () => {
      const agent = await seedAgent(whenUnavailable);
      const now = new Date("2030-04-22T10:00:00.000Z");
      await activateUsageLimitFallback(db, { agent, run: signedOutRun(), reason: "provider_outage", retryNotBefore: null, now });
      const turnedOff = { ...agent, runtimeConfig: { ...(agent.runtimeConfig as Record<string, unknown>), usageLimitFallback: codexFallback } } as typeof agent;
      expect(await resolveAdapterDispatchForClaim(db, turnedOff, { responsibleUserId: null }, now)).toEqual({ adapterType: "claude_local" });
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
    });

    it("uses the 30-minute timer for a signed-out personal account, so one user's sign-out does not hold the agent", async () => {
      const agent = await seedAgent({
        aiConnection: anthropicBinding,
        usageLimitFallback: { ...codexFallback, aiConnection: openAiBinding, switchWhenUnavailable: true },
      });
      aiAccounts.selectable = ["openai"];
      const now = new Date("2030-04-22T10:00:00.000Z");
      const activation = await activateUsageLimitFallback(db, { agent, run: signedOutRun(), reason: "primary_signed_out", retryNotBefore: null, now });
      expect(activation).toMatchObject({ activated: true, state: { activeUntil: "2030-04-22T10:30:00.000Z" } });
      expect(activation.activated && activation.state.waitForReconnect).toBeFalsy();
      await resolveAdapterDispatchForClaim(db, agent, { responsibleUserId: null }, new Date("2030-04-22T11:00:00.000Z"));
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
    });

    it("does not count a copied older outage as the first failure's predecessor", async () => {
      const agent = await seedAgent(whenUnavailable);
      claudeFailures = [outage];
      const first = await heartbeat.invoke(agent.id, "on_demand", {
        retryReason: "transient_failure",
        errorFamily: "transient_upstream",
        usageLimitPreviousFailure: { runId: randomUUID(), errorFamily: "transient_upstream", lane: "primary" },
      }, "manual");
      await waitForRun(first!.id);
      await retryOf(first!.id);
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
    });

    it("does not count a blip on the fallback toward a primary outage", async () => {
      const agent = await seedAgent(whenUnavailable);
      await activeFallback(agent);
      codexFailures = [outage];
      const fallbackBlip = await waitForRun((await heartbeat.invoke(agent.id, "on_demand", {}, "manual"))!.id);
      expect(dispatchOf(fallbackBlip)?.lane).toBe("fallback");
      await clearUsageLimitFallbackState(db, agent.id);
      claudeFailures = [outage];
      const primaryBlip = await runRetry(await retryOf(fallbackBlip.id));
      expect(dispatchOf(primaryBlip)).toEqual({ adapterType: "claude_local" });
      expect(primaryBlip.errorCode).toBe("transient_upstream");
      await retryOf(primaryBlip.id);
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
    });

    it("does not switch for a problem with the work itself", async () => {
      const agent = await seedAgent(whenUnavailable);
      claudeFailures = [{ errorCode: "claude_refusal", errorFamily: "model_refusal" }];
      const first = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
      await waitForRun(first!.id);
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
      expect(executions.map((execution) => execution.adapterType)).toEqual(["claude_local"]);
    });

    it("stays on the fallback until a signed-out managed primary account is reconnected", async () => {
      const agent = await seedAgent({
        aiConnection: sharedAnthropicBinding,
        usageLimitFallback: { ...codexFallback, aiConnection: openAiBinding, switchWhenUnavailable: true },
      });
      aiAccounts.selectable = ["openai"];
      const now = new Date("2030-04-22T10:00:00.000Z");
      const activation = await activateUsageLimitFallback(db, {
        agent,
        run: { id: randomUUID(), runnerProfileJson: {}, responsibleUserId: null } as typeof heartbeatRuns.$inferSelect,
        reason: "primary_signed_out",
        retryNotBefore: null,
        now,
      });
      expect(activation).toMatchObject({ activated: true, state: { activeUntil: "2030-04-22T10:30:00.000Z", waitForReconnect: true } });

      const later = new Date("2030-04-22T12:00:00.000Z");
      expect(await resolveAdapterDispatchForClaim(db, agent, { responsibleUserId: null }, later))
        .toMatchObject({ lane: "fallback", fallbackUntil: "2030-04-22T12:30:00.000Z" });
      expect((await readAgentUsageLimitFallbackState(db, agent.id))?.activeUntil).toBe("2030-04-22T12:30:00.000Z");

      aiAccounts.selectable = ["openai", "anthropic"];
      expect(await resolveAdapterDispatchForClaim(db, agent, { responsibleUserId: null }, later)).toEqual({ adapterType: "claude_local" });
      expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
    });
  });

  it("runs the fallback with its own model, keeping the issue's permission checks, when the issue overrides the primary", async () => {
    const agent = await seedAgent();
    await activeFallback(agent);
    const [company] = await db.select().from(companies).where(eq(companies.id, agent.companyId));
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: agent.companyId,
      title: "Override task",
      status: "todo",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agent.id,
      issueNumber: 1,
      identifier: `${company!.issuePrefix}-1`,
      assigneeAdapterOverrides: { adapterConfig: { model: "claude-opus-issue-override", dangerouslySkipPermissions: false } },
    });
    const run = await heartbeat.wakeup(agent.id, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId, mutation: "update" },
      contextSnapshot: { issueId, source: "issue.update" },
      requestedByActorType: "user",
      requestedByActorId: "local-board",
    });
    await waitForRun(run!.id);
    expect(executions[0]).toMatchObject({ adapterType: "codex_local", model: "gpt-fallback-test", bypass: false });
  });

  it("keeps the primary's session when a fallback run reports that no provider work started", async () => {
    const agent = await seedAgent();
    const taskKey = "issue-task";
    await db.insert(agentTaskSessions).values({
      companyId: agent.companyId,
      agentId: agent.id,
      adapterType: "claude_local",
      taskKey,
      sessionParamsJson: { sessionId: "claude-session" },
      sessionDisplayId: "claude-session",
    });
    await activeFallback(agent);
    codexErrorCode = "codex_auth_required";
    const run = await heartbeat.invoke(agent.id, "on_demand", { taskKey }, "manual");
    expect(dispatchOf(await waitForRun(run!.id))?.lane).toBe("fallback");
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    // Sessions settle just after the run is marked finished.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const sessions = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agent.id));
    expect(sessions.filter((session) => session.adapterType === "claude_local" && session.taskKey === taskKey)).toHaveLength(1);
  });

  it("lets only the affected user wait when a personal fallback account fails", async () => {
    const agent = await seedAgent({ usageLimitFallback: { ...codexFallback, aiConnection: openAiBinding } });
    aiAccounts.selectable = ["openai"];
    await activeFallback(agent);
    codexErrorCode = "codex_auth_required";
    const run = await heartbeat.invoke(agent.id, "on_demand", {}, "manual");
    expect(dispatchOf(await waitForRun(run!.id))?.lane).toBe("fallback");
    expect((await retryOf(run!.id)).scheduledRetryAt!.toISOString()).toBe(RESET_AT);
    expect((await readAgentUsageLimitFallbackState(db, agent.id))?.suspendedReason).toBeUndefined();
    expect(await resolveAdapterDispatchForClaim(db, agent, { responsibleUserId: "another-user" }, new Date())).toMatchObject({ lane: "fallback" });
  });

  it("keeps the fallback when the agent's sessions are reset", async () => {
    const agent = await seedAgent();
    await activeFallback(agent);
    await heartbeat.resetRuntimeSession(agent.id);
    expect(await readAgentUsageLimitFallbackState(db, agent.id)).toMatchObject({ activeUntil: RESET_AT });
  });

  it("switches to the fallback from recovery's quota wait after the run's own retries ran out", async () => {
    const agent = await seedAgent();
    const [company] = await db.select().from(companies).where(eq(companies.id, agent.companyId));
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: agent.companyId,
      title: "Quota after retries",
      status: "todo",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agent.id,
      issueNumber: 1,
      identifier: `${company!.issuePrefix}-1`,
    });
    // The run's own retry budget is already spent, so its usage limit goes to recovery's quota wait.
    const run = await heartbeat.wakeup(agent.id, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId, mutation: "update" },
      contextSnapshot: {
        issueId,
        source: "issue.update",
        executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 0 },
      },
      requestedByActorType: "user",
      requestedByActorId: "local-board",
    });
    const quotaRun = await waitForRun(run!.id);
    expect(quotaRun.errorCode).toBe("provider_quota");
    expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
    await db.update(heartbeatRuns).set({ controllerLeaseExpiresAt: new Date(Date.now() - 60_000) }).where(eq(heartbeatRuns.id, run!.id));

    await reconcileUntilMonitored(issueId);
    expect(await readAgentUsageLimitFallbackState(db, agent.id)).toMatchObject({ reason: "provider_quota", activeUntil: RESET_AT });
    const [monitoredIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const nextCheckAt = Date.parse(String((monitoredIssue!.executionPolicy as Record<string, any>).monitor.nextCheckAt));
    expect(nextCheckAt - Date.now()).toBeLessThan(60_000);

    expect((await heartbeat.tickTimers(new Date(nextCheckAt + 1))).enqueued).toBe(1);
    const finished = await runRetry(await retryOf(quotaRun.id));
    expect(dispatchOf(finished)?.lane).toBe("fallback");
    expect(finished.status).toBe("succeeded");
    const switches = await db.select().from(activityLog)
      .where(and(eq(activityLog.agentId, agent.id), eq(activityLog.action, "agent.usage_limit_fallback_activated")));
    expect(switches).toHaveLength(1);
  });

  it("hands the work back to the primary when the fallback hits its own limit after its retries ran out", async () => {
    const agent = await seedAgent();
    const [company] = await db.select().from(companies).where(eq(companies.id, agent.companyId));
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: agent.companyId,
      title: "Fallback quota after retries",
      status: "todo",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agent.id,
      issueNumber: 1,
      identifier: `${company!.issuePrefix}-1`,
    });
    // Keep the expiry ahead of asynchronous run settlement on cold CI hosts.
    // The handback below still waits for and observes the real expiry.
    const primaryBackAt = new Date(Date.now() + 10_000);
    await activeFallback(agent, primaryBackAt.toISOString());
    codexErrorCode = "provider_quota";
    claudeHitsLimit = false;
    const run = await heartbeat.wakeup(agent.id, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId, mutation: "update" },
      contextSnapshot: {
        issueId,
        source: "issue.update",
        executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 0 },
      },
      requestedByActorType: "user",
      requestedByActorId: "local-board",
    });
    const fallbackRun = await waitForRun(run!.id);
    expect(dispatchOf(fallbackRun)?.lane).toBe("fallback");
    expect(fallbackRun.errorCode).toBe("provider_quota");
    await db.update(heartbeatRuns).set({ controllerLeaseExpiresAt: new Date(Date.now() - 60_000) }).where(eq(heartbeatRuns.id, run!.id));

    await reconcileUntilMonitored(issueId);
    const [monitoredIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const nextCheckAt = Date.parse(String((monitoredIssue!.executionPolicy as Record<string, any>).monitor.nextCheckAt));
    expect(nextCheckAt).toBe(primaryBackAt.getTime());

    await new Promise((resolve) => setTimeout(resolve, Math.max(0, nextCheckAt - Date.now()) + 50));
    expect((await heartbeat.tickTimers(new Date())).enqueued).toBe(1);
    const finished = await runRetry(await retryOf(fallbackRun.id));
    expect(dispatchOf(finished)).toEqual({ adapterType: "claude_local" });
    expect(finished.status).toBe("succeeded");
  }, 30_000);

  it("does not switch again from recovery for a failure older than Return to primary", async () => {
    const agent = await seedAgent();
    const failedAt = new Date(Date.now() - 60_000);
    const [olderFailure] = await db.insert(heartbeatRuns).values({
      companyId: agent.companyId,
      agentId: agent.id,
      status: "failed",
      errorCode: "provider_quota",
      finishedAt: failedAt,
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
    }).returning();
    await db.insert(agentRuntimeState).values({ agentId: agent.id, companyId: agent.companyId, adapterType: "claude_local", stateJson: {} });
    await returnUsageLimitFallbackToPrimary(db, agent.id, new Date());
    await heartbeat.resetRuntimeSession(agent.id);
    const input = { agentId: agent.id, runId: olderFailure!.id, providerRetryAt: new Date(RESET_AT), now: new Date() };
    expect(await usageLimitFallbackRecoveryRetryAt(db, input)).toBeNull();
    expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
    await db.update(heartbeatRuns).set({ finishedAt: new Date(Date.now() + 1_000) }).where(eq(heartbeatRuns.id, olderFailure!.id));
    expect(await usageLimitFallbackRecoveryRetryAt(db, input)).toMatchObject({ activated: { reason: "provider_quota" } });
  });

  it("leaves the quota wait of a run whose retries belong to the chat outbox", async () => {
    const agent = await seedAgent();
    const [chatRun] = await db.insert(heartbeatRuns).values({
      companyId: agent.companyId,
      agentId: agent.id,
      status: "failed",
      errorCode: "provider_quota",
      finishedAt: new Date(),
      contextSnapshot: { chatCompletionDeliveryIds: [randomUUID()] },
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
    }).returning();
    expect(await usageLimitFallbackRecoveryRetryAt(db, {
      agentId: agent.id,
      runId: chatRun!.id,
      providerRetryAt: new Date(RESET_AT),
      now: new Date(),
    })).toBeNull();
    expect(await readAgentUsageLimitFallbackState(db, agent.id)).toBeNull();
  });

  it("treats only failures of the fallback's own account as a broken fallback", () => {
    expect(isRunAiAccountFailure({ errorCode: "codex_auth_required", resultJson: null })).toBe(true);
    expect(isRunAiAccountFailure({
      errorCode: "configuration_incomplete",
      resultJson: { configurationIncomplete: { reason: "ai_connection_unavailable" } },
    })).toBe(true);
    expect(isRunAiAccountFailure({
      errorCode: "configuration_incomplete",
      resultJson: { configurationIncomplete: { reason: "unresolved_base_ref" } },
    })).toBe(false);
    expect(isRunAiAccountFailure({ errorCode: "adapter_failed", resultJson: null })).toBe(false);
  });

  describe("effectiveAgentForRun", () => {
    it("strips the primary's provider credentials and routing from a fallback on another adapter", async () => {
      const agent = await seedAgent();
      const withEnv = {
        ...agent,
        adapterConfig: { ...(agent.adapterConfig as Record<string, unknown>), env: { ANTHROPIC_API_KEY: { type: "plain", value: "x" }, ANTHROPIC_BASE_URL: { type: "plain", value: "https://proxy" }, CLAUDE_CONFIG_DIR: { type: "plain", value: "/c" }, GITHUB_TOKEN: { type: "plain", value: "g" } } },
      } as typeof agent;
      const effective = effectiveAgentForRun(withEnv, { runnerProfileJson: { adapterDispatch: { adapterType: "codex_local", lane: "fallback" } } });
      expect(Object.keys((effective.adapterConfig as Record<string, any>).env)).toEqual(["GITHUB_TOKEN"]);
    });

    it("keeps every primary setting for a second account on the same adapter", async () => {
      const agent = await seedAgent({
        aiConnection: { provider: "anthropic", method: "api_key", mode: "responsible_user" },
        usageLimitFallback: {
          enabled: true,
          adapterType: "claude_local",
          adapterConfig: {},
          aiConnection: { provider: "anthropic", method: "subscription", mode: "responsible_user" },
          switchBack: "on_reset",
        },
      });
      const effective = effectiveAgentForRun(agent, { runnerProfileJson: { adapterDispatch: { adapterType: "claude_local", lane: "fallback" } } });
      expect(effective.adapterConfig).toEqual(agent.adapterConfig);
      expect((effective.runtimeConfig as Record<string, unknown>).aiConnection).toEqual({ provider: "anthropic", method: "subscription", mode: "responsible_user" });
    });

    it("overlays the fallback and removes the primary's AI connection when the fallback has none", async () => {
      const agent = await seedAgent({
        aiConnection: { provider: "anthropic", method: "api_key", mode: "responsible_user" },
        usageLimitFallback: codexFallback,
      });
      const effective = effectiveAgentForRun(agent, { runnerProfileJson: { adapterDispatch: { adapterType: "codex_local", lane: "fallback" } } });
      expect(effective.adapterType).toBe("codex_local");
      expect(effective.adapterConfig).toMatchObject({ model: "gpt-fallback-test", instructionsFilePath: "/agents/skynet/AGENTS.md" });
      expect(effective.adapterConfig).not.toHaveProperty("effort");
      expect((effective.runtimeConfig as Record<string, unknown>).aiConnection).toBeUndefined();
    });

    it("returns the stored agent on the primary lane", async () => {
      const agent = await seedAgent();
      expect(effectiveAgentForRun(agent, { runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } } })).toBe(agent);
    });
  });
});
