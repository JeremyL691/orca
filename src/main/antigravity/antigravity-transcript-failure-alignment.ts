// Annotates and skips failed Antigravity turns that agy never recorded in its transcript.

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
import {
  antigravityAssistantsMatch,
  antigravityUserPromptsMatch,
  withoutUnrecordedAntigravitySteers,
  type AntigravityJournalTurn,
  type AntigravityTranscriptTurn,
  type PositionedJournalItem
} from './antigravity-transcript-turn-matching'

const MAX_FAILURE_ALIGNMENT_STATES = 4_096
const DEFAULT_MAX_WORK_SCAN_ROWS = 16_384

type AlignmentScore = { matches: number; assistPresence: number; assistExact: number }
type FailureChoice = { score: AlignmentScore; skip: boolean }

const ZERO_SCORE: AlignmentScore = { matches: 0, assistPresence: 0, assistExact: 0 }

export function createTurnOutcomeMap(): Map<string, AgentTurnOutcome | null> {
  return new Map()
}

export function readAntigravityTurnOutcome(
  turn: AgentJournalTurnOutcomeSource
): AgentTurnOutcome | null {
  return agentTurnVerdict({ state: turn.state, outcome: readAgentJournalTurnOutcome(turn) })
}

function isUnrecordedFailureOutcome(outcome: AgentTurnOutcome | null | undefined): boolean {
  return outcome === 'failure' || outcome === 'interruption' || outcome === 'unconfirmed'
}

/** Marks failed native turns with no recorded assistant reply or provider tool/diff/approval work. */
export async function annotateUnrecordedFailureTurns(
  journalTurns: readonly AntigravityJournalTurn[],
  rootItems: readonly CompactRootJournalItem[],
  turnOutcomes: ReadonlyMap<string, AgentTurnOutcome | null>,
  contextFloorSequence: number,
  source: { history: StructuredAgentSessionHistoryJournal; signal: AbortSignal },
  maxRows = DEFAULT_MAX_WORK_SCAN_ROWS
): Promise<readonly AntigravityJournalTurn[]> {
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
  const candidateTurnIds = new Set<string>()
  for (let index = 0; index < journalTurns.length; index++) {
    const turn = journalTurns[index]!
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
    for (const turnId of turn.turnItemIds) {
      candidateTurnIds.add(turnId)
    }
  }
  if (candidateIndices.size === 0) {
    return journalTurns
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
        if (item.turnScope?.kind === 'turn' && candidateTurnIds.has(item.turnScope.turnItemId)) {
          withWork.add(item.turnScope.turnItemId)
          if (withWork.size === candidateTurnIds.size) {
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
    return journalTurns
  }

  return journalTurns.map((turn, index) => {
    if (!candidateIndices.has(index)) {
      return turn
    }
    for (const turnId of turn.turnItemIds) {
      if (withWork.has(turnId)) {
        return turn
      }
    }
    return { ...turn, unrecordedFailure: true }
  })
}

function isBetterAlignment(a: AlignmentScore, b: AlignmentScore): boolean {
  if (a.matches !== b.matches) {
    return a.matches > b.matches
  }
  return a.assistPresence !== b.assistPresence
    ? a.assistPresence > b.assistPresence
    : a.assistExact > b.assistExact
}

function addTurnScore(
  journalTurn: AntigravityJournalTurn,
  transcriptTurn: AntigravityTranscriptTurn,
  rest: AlignmentScore
): AlignmentScore {
  const samePresence = journalTurn.hasAssistText === transcriptTurn.hasAssistText ? 1 : 0
  const exactAssist =
    journalTurn.hasAssistText &&
    transcriptTurn.hasAssistText &&
    antigravityAssistantsMatch(journalTurn, transcriptTurn)
      ? 1
      : 0
  return {
    matches: 1 + rest.matches,
    assistPresence: samePresence + rest.assistPresence,
    assistExact: exactAssist + rest.assistExact
  }
}

/**
 * Leaves out failed native turns that never produced provider output when skipping them strictly
 * improves prefix alignment with later recorded turns (more matched transcript turns, or matching
 * assistant presence/content on an identical-prompt retry). Trailing or genuinely rewound failed
 * turns are never dropped.
 */
export function withoutUnrecordedAntigravityFailures(
  journalTurns: readonly AntigravityJournalTurn[],
  transcriptTurns: readonly AntigravityTranscriptTurn[]
): readonly AntigravityJournalTurn[] {
  const n = journalTurns.length
  const m = transcriptTurns.length
  const failureIndices: number[] = []
  for (let index = 0; index < n; index++) {
    if (journalTurns[index]!.unrecordedFailure) {
      failureIndices.push(index)
    }
  }
  const failureCount = failureIndices.length
  if (failureCount === 0 || m === 0) {
    return journalTurns
  }

  let totalStates = 0
  for (let fi = 0; fi < failureCount; fi++) {
    const ji = failureIndices[fi]!
    const minTi = Math.max(0, ji - fi)
    const maxTi = Math.min(m - 1, ji)
    if (minTi <= maxTi) {
      totalStates += maxTi - minTi + 1
    }
  }
  if (totalStates === 0 || totalStates > MAX_FAILURE_ALIGNMENT_STATES) {
    return journalTurns
  }

  const promptMatchCache = new Map<number, boolean>()
  const promptsMatch = (ji: number, ti: number): boolean => {
    const key = ji * m + ti
    let matched = promptMatchCache.get(key)
    if (matched === undefined) {
      matched = antigravityUserPromptsMatch(journalTurns[ji]!, transcriptTurns[ti]!)
      promptMatchCache.set(key, matched)
    }
    return matched
  }

  const dp: Map<number, FailureChoice>[] = Array.from({ length: failureCount }, () => new Map())
  const runSegment = (
    startJi: number,
    startTi: number,
    nextFailureSlot: number
  ): AlignmentScore => {
    const stopJi = nextFailureSlot < failureCount ? failureIndices[nextFailureSlot]! : n
    let ji = startJi
    let ti = startTi
    let score = ZERO_SCORE
    while (ji < stopJi && ti < m) {
      if (!promptsMatch(ji, ti)) {
        return score
      }
      score = addTurnScore(journalTurns[ji]!, transcriptTurns[ti]!, score)
      ji++
      ti++
    }
    if (ji === stopJi && nextFailureSlot < failureCount && ti < m) {
      const rest = dp[nextFailureSlot]!.get(ti)?.score ?? ZERO_SCORE
      return {
        matches: score.matches + rest.matches,
        assistPresence: score.assistPresence + rest.assistPresence,
        assistExact: score.assistExact + rest.assistExact
      }
    }
    return score
  }

  for (let fi = failureCount - 1; fi >= 0; fi--) {
    const ji = failureIndices[fi]!
    const minTi = Math.max(0, ji - fi)
    const maxTi = Math.min(m - 1, ji)
    for (let ti = minTi; ti <= maxTi; ti++) {
      const keep = promptsMatch(ji, ti)
        ? addTurnScore(journalTurns[ji]!, transcriptTurns[ti]!, runSegment(ji + 1, ti + 1, fi + 1))
        : ZERO_SCORE
      const skip = runSegment(ji + 1, ti, fi + 1)
      const shouldSkip = skip.matches > 0 && isBetterAlignment(skip, keep)
      dp[fi]!.set(ti, { score: shouldSkip ? skip : keep, skip: shouldSkip })
    }
  }

  const skipped = new Set<number>()
  let ji = 0
  let ti = 0
  let fi = 0
  while (ji < n && ti < m) {
    if (fi < failureCount && ji === failureIndices[fi]!) {
      const choice = dp[fi]!.get(ti)
      fi++
      if (choice?.skip) {
        skipped.add(ji)
        ji++
        continue
      }
    }
    if (!promptsMatch(ji, ti)) {
      break
    }
    ji++
    ti++
  }

  return skipped.size === 0 ? journalTurns : journalTurns.filter((_, index) => !skipped.has(index))
}

/** Leaves out unrecorded failed turns and unanswered steers before transcript prefix matching. */
export function withoutUnrecordedAntigravityTurns(
  journalTurns: readonly AntigravityJournalTurn[],
  transcriptTurns: readonly AntigravityTranscriptTurn[]
): readonly AntigravityJournalTurn[] {
  const afterFailures = withoutUnrecordedAntigravityFailures(journalTurns, transcriptTurns)
  const afterSteers = withoutUnrecordedAntigravitySteers(afterFailures, transcriptTurns)
  return afterSteers.length < afterFailures.length
    ? withoutUnrecordedAntigravityFailures(afterSteers, transcriptTurns)
    : afterSteers
}
