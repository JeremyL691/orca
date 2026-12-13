// Unified bounded DP aligning Antigravity journal turns past unrecorded failures and steers.

import {
  antigravityAssistantsMatch,
  antigravityUserPromptsMatch,
  findAntigravityReconcileMatchedPrefix,
  type AntigravityJournalTurn,
  type AntigravityTranscriptTurn
} from './antigravity-transcript-turn-matching'

export const MAX_OPTIONAL_ALIGNMENT_STATES = 4_096

type TurnActivityKind = 'text' | 'tool' | 'none'
type AlignmentScore = { compatibleMatches: number; exactAssist: number; matches: number }
type AlignmentEval = { score: AlignmentScore; tied: boolean }
type OptionalChoice = AlignmentEval & { skip: boolean }

export type AntigravityTurnAlignmentResult =
  | { kind: 'aligned'; journalTurns: readonly AntigravityJournalTurn[] }
  | { kind: 'cooldown'; reason: 'alignment-too-large' | 'ambiguous-rewind' }

const ZERO_SCORE: AlignmentScore = { compatibleMatches: 0, exactAssist: 0, matches: 0 }
const ZERO_EVAL: AlignmentEval = { score: ZERO_SCORE, tied: false }

function journalActivityKind(turn: AntigravityJournalTurn): TurnActivityKind {
  if (turn.hasAssistText) {
    return 'text'
  }
  return turn.hasProviderWork ? 'tool' : 'none'
}

function transcriptActivityKind(turn: AntigravityTranscriptTurn): TurnActivityKind {
  if (turn.hasAssistText) {
    return 'text'
  }
  return turn.hasToolActivity ? 'tool' : 'none'
}

function compareScores(a: AlignmentScore, b: AlignmentScore): number {
  if (a.compatibleMatches !== b.compatibleMatches) {
    return a.compatibleMatches - b.compatibleMatches
  }
  if (a.exactAssist !== b.exactAssist) {
    return a.exactAssist - b.exactAssist
  }
  if (a.compatibleMatches > 0) {
    const aIncompatible = a.matches - a.compatibleMatches
    const bIncompatible = b.matches - b.compatibleMatches
    if (aIncompatible !== bIncompatible) {
      return bIncompatible - aIncompatible
    }
  }
  return a.matches - b.matches
}

function addTurnScore(
  journalTurn: AntigravityJournalTurn,
  transcriptTurn: AntigravityTranscriptTurn,
  rest: AlignmentScore
): AlignmentScore {
  const jKind = journalActivityKind(journalTurn)
  const tKind = transcriptActivityKind(transcriptTurn)
  const compatible = jKind === tKind ? 1 : 0
  const exactAssist =
    jKind === 'text' && tKind === 'text' && antigravityAssistantsMatch(journalTurn, transcriptTurn)
      ? 1
      : 0
  return {
    compatibleMatches: compatible + rest.compatibleMatches,
    exactAssist: exactAssist + rest.exactAssist,
    matches: 1 + rest.matches
  }
}

/**
 * Evaluates prompt match at `(ji, ti)`. Once an optional turn has been skipped (`afterSkip`),
 * attachment-only turns must prove themselves with an exact assistant-text match, and replied
 * native turns cannot align onto a reply-less transcript turn to justify skipping an earlier turn.
 */
function matchesForAlignment(
  journalTurn: AntigravityJournalTurn,
  transcriptTurn: AntigravityTranscriptTurn,
  afterSkip: boolean
): boolean {
  if (afterSkip) {
    if (journalTurn.hasNonText && journalTurn.userTextEmpty) {
      return (
        transcriptTurn.user !== null &&
        journalTurn.hasAssistText &&
        antigravityAssistantsMatch(journalTurn, transcriptTurn)
      )
    }
    if (
      (journalTurn.hasAssistText && !transcriptTurn.hasAssistText) ||
      (journalTurn.hasProviderWork &&
        !transcriptTurn.hasAssistText &&
        !transcriptTurn.hasToolActivity)
    ) {
      return false
    }
  }
  return antigravityUserPromptsMatch(journalTurn, transcriptTurn)
}

/**
 * Jointly aligns journal turns past unrecorded failed turns and unanswered steers in one bounded
 * iterative DP. Fails closed with `cooldown` when the DP state cap is exceeded or when an
 * unresolved tie among equally-scored paths would delete native turns.
 */
export function alignUnrecordedAntigravityTurns(
  journalTurns: readonly AntigravityJournalTurn[],
  transcriptTurns: readonly AntigravityTranscriptTurn[]
): AntigravityTurnAlignmentResult {
  const n = journalTurns.length
  const m = transcriptTurns.length
  const optionalIndices: number[] = []
  for (let index = 0; index < n; index++) {
    const turn = journalTurns[index]!
    if (turn.unrecordedFailure || turn.unansweredSteer) {
      optionalIndices.push(index)
    }
  }
  const optionalCount = optionalIndices.length
  if (optionalCount === 0 || m === 0) {
    return { kind: 'aligned', journalTurns }
  }

  let totalStates = 0
  for (let oi = 0; oi < optionalCount; oi++) {
    const ji = optionalIndices[oi]!
    const minTi = Math.max(0, ji - oi)
    const maxTi = Math.min(m - 1, ji)
    if (minTi <= maxTi) {
      totalStates += maxTi - minTi + 1
    }
  }
  if (totalStates > MAX_OPTIONAL_ALIGNMENT_STATES) {
    return { kind: 'cooldown', reason: 'alignment-too-large' }
  }

  const promptMatchCache = new Map<number, boolean>()
  const promptsMatch = (ji: number, ti: number): boolean => {
    const key = ji * m + ti
    let matched = promptMatchCache.get(key)
    if (matched === undefined) {
      matched = matchesForAlignment(journalTurns[ji]!, transcriptTurns[ti]!, ji > ti)
      promptMatchCache.set(key, matched)
    }
    return matched
  }

  const dp: Map<number, OptionalChoice>[] = Array.from({ length: optionalCount }, () => new Map())
  const runSegment = (startJi: number, startTi: number, nextSlot: number): AlignmentEval => {
    const stopJi = nextSlot < optionalCount ? optionalIndices[nextSlot]! : n
    let ji = startJi
    let ti = startTi
    let score = ZERO_SCORE
    while (ji < stopJi && ti < m) {
      if (!promptsMatch(ji, ti)) {
        return { score, tied: false }
      }
      score = addTurnScore(journalTurns[ji]!, transcriptTurns[ti]!, score)
      ji++
      ti++
    }
    if (ji === stopJi && nextSlot < optionalCount && ti < m) {
      const rest = dp[nextSlot]!.get(ti) ?? ZERO_EVAL
      return {
        score: {
          compatibleMatches: score.compatibleMatches + rest.score.compatibleMatches,
          exactAssist: score.exactAssist + rest.score.exactAssist,
          matches: score.matches + rest.score.matches
        },
        tied: rest.tied
      }
    }
    return { score, tied: false }
  }

  for (let oi = optionalCount - 1; oi >= 0; oi--) {
    const ji = optionalIndices[oi]!
    const isSteer = journalTurns[ji]!.unansweredSteer
    const minTi = Math.max(0, ji - oi)
    const maxTi = Math.min(m - 1, ji)
    for (let ti = minTi; ti <= maxTi; ti++) {
      let keep: AlignmentEval = ZERO_EVAL
      if (promptsMatch(ji, ti)) {
        const rest = runSegment(ji + 1, ti + 1, oi + 1)
        keep = {
          score: addTurnScore(journalTurns[ji]!, transcriptTurns[ti]!, rest.score),
          tied: rest.tied
        }
      }
      const skip = runSegment(ji + 1, ti, oi + 1)
      let choice: OptionalChoice
      if (skip.score.matches > 0) {
        const cmp = compareScores(skip.score, keep.score)
        if (cmp > 0) {
          choice = { score: skip.score, tied: skip.tied, skip: true }
        } else if (cmp === 0) {
          choice = isSteer
            ? { score: skip.score, tied: skip.tied, skip: true }
            : { score: keep.score, tied: true, skip: false }
        } else {
          choice = { score: keep.score, tied: keep.tied, skip: false }
        }
      } else {
        choice = { score: keep.score, tied: keep.tied, skip: false }
      }
      dp[oi]!.set(ti, choice)
    }
  }

  const skipped = new Set<number>()
  let chosenTied = false
  let ji = 0
  let ti = 0
  let oi = 0
  while (ji < n && ti < m) {
    if (oi < optionalCount && ji === optionalIndices[oi]!) {
      const choice = dp[oi]!.get(ti)
      oi++
      if (choice?.tied) {
        chosenTied = true
      }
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
  // Preserve unrecorded unanswered steers sitting at the kept frontier (never trailing failures).
  while (ji < n && journalTurns[ji]!.unansweredSteer) {
    skipped.add(ji)
    ji++
  }

  const kept =
    skipped.size === 0 ? journalTurns : journalTurns.filter((_, index) => !skipped.has(index))
  if (chosenTied && findAntigravityReconcileMatchedPrefix(kept, transcriptTurns) < kept.length) {
    return { kind: 'cooldown', reason: 'ambiguous-rewind' }
  }
  return { kind: 'aligned', journalTurns: kept }
}
