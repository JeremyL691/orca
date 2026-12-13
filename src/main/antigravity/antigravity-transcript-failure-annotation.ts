// Annotates Antigravity journal turns with failure/provider-work evidence for rewind alignment.

import { compareAgentJournalItems } from '../../shared/agent-session/journal/agent-session-journal-position'
import {
  readAgentJournalTurnOutcome,
  type AgentJournalTurnOutcomeSource
} from '../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import {
  agentTurnVerdict,
  type AgentTurnOutcome
} from '../../shared/agent-status/lifecycle/agent-turn-outcome'
import type { StructuredAgentSessionHistoryJournal } from '../native-chat/agent-session-wire/journal-ingress/structured-agent-session-journal-views'
import type { CompactRootJournalItem } from './antigravity-transcript-journal-turns'
import type {
  AntigravityJournalTurn,
  PositionedJournalItem
} from './antigravity-transcript-turn-matching'

const DEFAULT_MAX_WORK_SCAN_ROWS = 16_384

export type AnnotateUnrecordedFailuresResult =
  | { tooLarge: true; journalTurns: readonly AntigravityJournalTurn[] }
  | { tooLarge: false; journalTurns: readonly AntigravityJournalTurn[] }

export function readAntigravityTurnOutcome(
  turn: AgentJournalTurnOutcomeSource
): AgentTurnOutcome | null {
  return agentTurnVerdict({ state: turn.state, outcome: readAgentJournalTurnOutcome(turn) })
}

function isUnrecordedFailureOutcome(outcome: AgentTurnOutcome | null | undefined): boolean {
  return outcome === 'failure' || outcome === 'interruption' || outcome === 'unconfirmed'
}

/**
 * Marks unrecorded-failure candidates and provider tool/diff/approval/question activity.
 * Runs zero extra DB queries unless the journal has an optional failure or steer turn, and fails
 * closed (`tooLarge: true`) if the bounded preview scan hits `maxRows`.
 */
export async function annotateUnrecordedFailureTurns(
  journalTurns: readonly AntigravityJournalTurn[],
  rootItems: readonly CompactRootJournalItem[],
  turnOutcomes: ReadonlyMap<string, AgentTurnOutcome | null>,
  contextFloorSequence: number,
  source: { history: StructuredAgentSessionHistoryJournal; signal: AbortSignal },
  maxRows = DEFAULT_MAX_WORK_SCAN_ROWS
): Promise<AnnotateUnrecordedFailuresResult> {
  const { history, signal } = source
  const assistantTurnIds = new Set<string>()
  const unscopedAssistants: PositionedJournalItem[] = []
  for (const item of rootItems) {
    if (item.kind !== 'message' || item.role !== 'assistant') {
      continue
    }
    if (item.scopedTurnId) {
      assistantTurnIds.add(item.scopedTurnId)
    } else {
      unscopedAssistants.push(item)
    }
  }

  const candidateIndices = new Set<number>()
  const trackedTurnIds = new Set<string>()
  let hasUnansweredSteer = false
  for (let index = 0; index < journalTurns.length; index++) {
    const turn = journalTurns[index]!
    if (turn.unansweredSteer) {
      hasUnansweredSteer = true
    }
    if (!turn.hasAssistText) {
      for (const turnId of turn.turnItemIds) {
        trackedTurnIds.add(turnId)
      }
    }
    if (
      turn.userItemId === null ||
      turn.importedOnly ||
      turn.hasAssistText ||
      turn.turnItemIds.size === 0
    ) {
      continue
    }
    let allFailureTurns = true
    for (const turnId of turn.turnItemIds) {
      if (assistantTurnIds.has(turnId) || !isUnrecordedFailureOutcome(turnOutcomes.get(turnId))) {
        allFailureTurns = false
        break
      }
    }
    if (
      !allFailureTurns ||
      unscopedAssistants.some(
        (msg) =>
          compareAgentJournalItems(msg, turn.startPosition) >= 0 &&
          compareAgentJournalItems(msg, turn.endPosition) <= 0
      )
    ) {
      continue
    }
    candidateIndices.add(index)
  }

  if ((candidateIndices.size === 0 && !hasUnansweredSteer) || trackedTurnIds.size === 0) {
    return { tooLarge: false, journalTurns }
  }

  const withWork = new Set<string>()
  let visited = 0
  let truncated = false
  const stop = new AbortController()
  const visitSignal = AbortSignal.any([signal, stop.signal])
  try {
    await history.reads.visitItems(
      {
        kinds: ['tool-call', 'diff', 'approval', 'question'],
        outputs: 'preview',
        signal: visitSignal
      },
      (_key, sequence, _body, _linkage, item) => {
        if (++visited > maxRows) {
          truncated = true
          stop.abort()
          return
        }
        if (sequence <= contextFloorSequence) {
          return
        }
        if (item.turnScope?.kind === 'turn' && trackedTurnIds.has(item.turnScope.turnItemId)) {
          withWork.add(item.turnScope.turnItemId)
          if (withWork.size === trackedTurnIds.size) {
            stop.abort()
          }
        }
      }
    )
  } catch (error) {
    if (!stop.signal.aborted || signal.aborted) {
      throw error
    }
  }
  if (truncated) {
    return { tooLarge: true, journalTurns: [] }
  }

  return {
    tooLarge: false,
    journalTurns: journalTurns.map((turn, index) => {
      let hasProviderWork = false
      for (const turnId of turn.turnItemIds) {
        if (withWork.has(turnId)) {
          hasProviderWork = true
          break
        }
      }
      if (hasProviderWork) {
        return { ...turn, hasProviderWork: true }
      }
      if (candidateIndices.has(index)) {
        return { ...turn, unrecordedFailure: true }
      }
      return turn
    })
  }
}
