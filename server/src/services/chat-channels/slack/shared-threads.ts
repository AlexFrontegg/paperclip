import { and, desc, eq, sql } from "drizzle-orm";
import { chatConversations, chatDeliveries, chatEndpointResources } from "@paperclipai/db";
import type { ChatThreadReplyMode } from "@paperclipai/shared";

import type { DbOrTransaction } from "../runtime-types.js";

type SlackThreadReply = {
  endpointId: string;
  connectionReplyMode: ChatThreadReplyMode;
  channelId: string;
  conversationId: string;
  threadId: string;
  messageId: string;
  senderId: string;
};

export async function slackThreadReplyNeedsMention(
  database: DbOrTransaction,
  reply: SlackThreadReply,
): Promise<boolean> {
  const [channel] = await database
    .select({ threadReplyMode: chatEndpointResources.threadReplyMode })
    .from(chatEndpointResources)
    .where(
      and(
        eq(chatEndpointResources.endpointId, reply.endpointId),
        eq(chatEndpointResources.type, "channel"),
        eq(chatEndpointResources.providerResourceId, reply.channelId),
      ),
    );
  const [conversation] = await database
    .select({ threadReplyMode: chatConversations.threadReplyMode })
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.endpointId, reply.endpointId),
        eq(chatConversations.externalConversationId, reply.conversationId),
        eq(chatConversations.externalThreadId, reply.threadId),
      ),
    )
    .orderBy(desc(chatConversations.sessionGeneration))
    .limit(1);
  const replyMode = conversation?.threadReplyMode ?? channel?.threadReplyMode ?? reply.connectionReplyMode;
  if (replyMode === "every_reply" || replyMode === "agent_decides") return false;
  if (replyMode === "mentions_only") return true;
  return hasEarlierMessageFromAnotherPerson(database, reply);
}

async function hasEarlierMessageFromAnotherPerson(
  database: DbOrTransaction,
  reply: SlackThreadReply,
): Promise<boolean> {
  const event = chatDeliveries.normalizedEvent;
  const deliveryKey = sql`${chatDeliveries.providerEventId} collate "C"`;
  const threadStart = `${reply.threadId}:`;
  const earlierSenderId = sql`coalesce(${event}->'principal'->>'externalId', ${event}->'filtering'->>'externalSenderId')`;
  const [earlierMessage] = await database
    .select({ id: chatDeliveries.id })
    .from(chatDeliveries)
    .where(
      and(
        eq(chatDeliveries.endpointId, reply.endpointId),
        sql`${deliveryKey} > ${threadStart}`,
        sql`${deliveryKey} < ${threadStart + reply.messageId}`,
        sql`${earlierSenderId} <> ${reply.senderId}`,
      ),
    )
    .limit(1);
  return Boolean(earlierMessage);
}
