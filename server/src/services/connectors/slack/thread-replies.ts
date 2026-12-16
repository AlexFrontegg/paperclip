import { and, eq } from "drizzle-orm";
import { chatActions, chatConversations, type Db } from "@paperclipai/db";
import type { ChatThreadReplyMode } from "@paperclipai/shared";
import { unprocessable } from "../../../errors.js";
import { skippedSlackReplyActionId } from "../../chat-interaction-arbitration.js";
import type { SlackTaskAuthority, SlackTaskBinding } from "../slack-authority.js";

function requireSlackChannelThread(authority: SlackTaskAuthority) {
  const { conversation } = authority;
  if (!conversation || conversation.isDirectMessage)
    throw unprocessable("This action is only available in a Slack channel thread");
  return conversation;
}

export async function skipSlackReply(
  db: Db,
  binding: SlackTaskBinding,
  authority: SlackTaskAuthority,
) {
  const conversation = requireSlackChannelThread(authority);
  await db
    .insert(chatActions)
    .values({
      companyId: binding.companyId,
      endpointId: authority.endpoint.id,
      conversationId: conversation.id,
      principalId: authority.principalId,
      kind: "slack_reply_skipped",
      providerActionId: skippedSlackReplyActionId(binding.runId),
      payload: { runId: binding.runId, issueId: binding.issueId },
      status: "processed",
    })
    .onConflictDoNothing();
  return {
    state: "skipped",
    instruction: "No reply will be sent to Slack for this turn. End the turn now.",
  };
}

export async function setSlackThreadReplies(
  db: Db,
  binding: SlackTaskBinding,
  authority: SlackTaskAuthority,
  mode: ChatThreadReplyMode | "default",
) {
  const conversation = requireSlackChannelThread(authority);
  await db
    .update(chatConversations)
    .set({ threadReplyMode: mode === "default" ? null : mode, updatedAt: new Date() })
    .where(
      and(
        eq(chatConversations.companyId, binding.companyId),
        eq(chatConversations.id, conversation.id),
      ),
    );
  return { state: "saved", mode };
}
