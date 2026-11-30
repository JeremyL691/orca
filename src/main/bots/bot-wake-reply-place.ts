// Where a bot's background work started, for a turn that later starts on its own (that work finished)
// and so posts nothing by itself: the Slack thread or DM whose delivery opened the starting turn, as
// that turn's origin record (#486) also names it. Chats of their own only (a thread's, a DM's, a
// thread's inside a DM), never the bot's Chat, which answers many conversations.
import type { AgentJournalRenderItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { ReplyTarget } from '../external-conversations/external-conversation-types'
import type { BotWakingPlace } from './bot-request-asker'
import { slackPlaceOf } from '../../shared/connectors/slack-mirror-state'

/** The thread or DM, when the running turn's own opener is its conversation's delivery and its
 *  origin record names that same Slack channel; null for anything else. */
export async function wakeReplyPlace(
  botId: string,
  target: ReplyTarget | null,
  // The message the running turn's own row names (readRunningTurnOpener): null for one the agent
  // started on its own or that has none, which no newer message in the chat may stand in for.
  opener: AgentJournalRenderItem | null,
  readOrigin: () => Promise<BotWakingPlace | null>
): Promise<{ place: string } | null> {
  if (
    !target ||
    target.bot?.kind !== 'bot' ||
    target.bot.botId !== botId ||
    target.key.source !== 'slack' ||
    !openedByConversation(opener, target)
  ) {
    return null
  }
  // A channel thread, a DM, or a thread inside a DM; a bare channel is none of them.
  const slack = slackPlaceOf(target.key.externalId)
  if (!slack) {
    return null
  }
  const origin = await readOrigin()
  return origin?.source === 'slack' && origin.placeId === slack.channelId
    ? { place: target.place }
    : null
}

/** The opener is a connector message stamped with this conversation's delivery (or a continuation
 *  claiming its requests); a message typed in Orca carries neither. */
function openedByConversation(opener: AgentJournalRenderItem | null, target: ReplyTarget): boolean {
  const body = opener?.body.kind === 'message' ? opener.body : null
  if (!body || body.origin !== 'connector') {
    return false
  }
  return [
    ...(body.connectorDelivery ? [body.connectorDelivery] : []),
    ...(body.connectorClaim?.origin ?? [])
  ].some(
    (stamp) =>
      stamp.conversation.source === target.key.source &&
      stamp.conversation.externalId === target.key.externalId
  )
}
