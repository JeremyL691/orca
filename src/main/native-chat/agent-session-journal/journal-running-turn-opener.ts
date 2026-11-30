// The message that opened a chat's running turn, as that turn's own row names it: never the chat's
// newest message, which a turn the agent started on its own (a background wake) would read as.
import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import { readAgentJournalTurn } from '../../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import type { AgentSessionJournalReads } from './journal-reads'
import { readJournalTurnOpenerRows } from './journal-turn-opener-rows'

/** Null with no running turn, one its provider began on its own (its row names itself), or an
 *  opener the journal no longer shows. Two point reads: the opener's alias, then the message. */
export async function readRunningTurnOpener(
  activeTurn: { item: AgentJournalRenderItem } | null | undefined,
  reads: Pick<AgentSessionJournalReads, 'canonicalItemIds' | 'item'>
): Promise<AgentJournalRenderItem | null> {
  const userItemId = activeTurn && readAgentJournalTurn(activeTurn.item.body)?.userItemId
  if (!activeTurn || !userItemId || userItemId === activeTurn.item.itemId) {
    return null
  }
  const { openerIds } = await readJournalTurnOpenerRows(reads, [activeTurn.item])
  const opener = await reads.item(openerIds.get(userItemId) ?? userItemId)
  return opener?.body.kind === 'message' && opener.body.role === 'user' ? opener : null
}
