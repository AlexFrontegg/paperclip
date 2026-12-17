import { and, eq, exists, inArray, or, sql } from "drizzle-orm";

import type { Db } from "@paperclipai/db";
import {
  chatActions,
  chatConversations,
  chatPublications,
  heartbeatRuns,
  issueThreadInteractions,
} from "@paperclipai/db";

type ChatInteractionArbitrationDb = Pick<Db, "select">;

/**
 * Returns whether a run has yielded its provider-visible response slot to a
 * native question or confirmation. A pending interaction authored by this
 * run's agent is authoritative even before its publication row is inserted.
 * System-authored completion reviews cannot be projected to a provider and
 * must not strand its working placeholder. Once resolved, the durable provider
 * prompt proves that the source run's prose remains internal. A run that chose
 * not to answer its Slack thread yields the slot in the same way.
 */
export async function hasChatRunOwnedProviderInteraction(
  db: ChatInteractionArbitrationDb,
  input: { companyId: string; issueId: string; runId: string },
): Promise<boolean> {
  const promptPublication = db
    .select({ id: chatPublications.id })
    .from(chatPublications)
    .where(
      and(
        eq(chatPublications.companyId, issueThreadInteractions.companyId),
        eq(chatPublications.issueId, issueThreadInteractions.issueId),
        sql`${chatPublications.payload} ->> 'interactionId' = ${issueThreadInteractions.id}::text`,
        sql`${chatPublications.idempotencyKey} = 'interaction:' || ${issueThreadInteractions.id}::text || ':' || ${chatPublications.endpointId}::text`,
        inArray(chatPublications.state, [
          "pending",
          "streaming",
          "published",
          "retry",
          "delivery_unknown",
        ]),
      ),
    );
  const rows = await db
    .select({ id: issueThreadInteractions.id })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, input.companyId),
        eq(issueThreadInteractions.issueId, input.issueId),
        eq(issueThreadInteractions.sourceRunId, input.runId),
        or(
          and(
            inArray(issueThreadInteractions.kind, ["ask_user_questions", "request_confirmation"]),
            eq(issueThreadInteractions.status, "pending"),
            sql`NOT (${issueThreadInteractions.kind} = 'request_confirmation'
              AND coalesce(${issueThreadInteractions.payload}->'target'->>'type', '') = 'custom'
              AND coalesce(${issueThreadInteractions.payload}->'target'->>'key', '') = 'native_completion_review')`,
            exists(
              db
                .select({ id: heartbeatRuns.id })
                .from(heartbeatRuns)
                .where(
                  and(
                    eq(heartbeatRuns.id, input.runId),
                    eq(heartbeatRuns.companyId, input.companyId),
                    eq(
                      heartbeatRuns.agentId,
                      issueThreadInteractions.createdByAgentId,
                    ),
                  ),
                ),
            ),
          ),
          exists(promptPublication),
        ),
      ),
    )
    .limit(1);
  return rows.length > 0 || slackReplyWasSkipped(db, input);
}

export function skippedSlackReplyActionId(runId: string): string {
  return `slack-reply-skipped:${runId}`;
}

async function slackReplyWasSkipped(
  db: ChatInteractionArbitrationDb,
  input: { companyId: string; issueId: string; runId: string },
): Promise<boolean> {
  const [skipped] = await db
    .select({ id: chatActions.id })
    .from(chatConversations)
    .innerJoin(
      chatActions,
      and(
        eq(chatActions.companyId, chatConversations.companyId),
        eq(chatActions.endpointId, chatConversations.endpointId),
        eq(chatActions.providerActionId, skippedSlackReplyActionId(input.runId)),
      ),
    )
    .where(
      and(
        eq(chatConversations.companyId, input.companyId),
        eq(chatConversations.issueId, input.issueId),
      ),
    )
    .limit(1);
  return Boolean(skipped);
}
