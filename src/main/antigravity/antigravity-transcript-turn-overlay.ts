// Non-mutating turn overlay and finalization for incremental Antigravity transcript reads.

import { extractString } from '../../shared/text/trimmed-string'
import {
  digestAntigravityText,
  normalizeAntigravityText
} from './antigravity-transcript-prompt-digests'
import type {
  AntigravityTranscriptTurn,
  DecodedAntigravityStep
} from './antigravity-transcript-turn-matching'

type RawTurn = {
  user: DecodedAntigravityStep | null
  assistants: DecodedAntigravityStep[]
  hasToolActivity?: boolean
  finalized?: AntigravityTranscriptTurn
}
type SeenLoc = { turnIndex: number; assistantIndex?: number }

type TranscriptCounters = {
  retainedBytes: number
  heapBytes: number
  rawBytes: number
  rawLines: number
}

export type TranscriptReadState = TranscriptCounters & {
  rawTurns: RawTurn[]
  seenRecordIds: Map<string, SeenLoc>
}

/** Delta over `base` so failed or unterminated reads leave a cached checkpoint untouched. */
export type TranscriptReadOverlay = TranscriptCounters & {
  base: TranscriptReadState
  patchedTurns: Map<number, RawTurn>
  appendedTurns: RawTurn[]
  addedRecordIds: Map<string, SeenLoc>
}

export function createTranscriptOverlay(base?: TranscriptReadState): TranscriptReadOverlay {
  const state: TranscriptReadState = base ?? {
    rawTurns: [],
    seenRecordIds: new Map(),
    retainedBytes: 0,
    heapBytes: 0,
    rawBytes: 0,
    rawLines: 0
  }
  return {
    base: state,
    patchedTurns: new Map(),
    appendedTurns: [],
    addedRecordIds: new Map(),
    retainedBytes: state.retainedBytes,
    heapBytes: state.heapBytes,
    rawBytes: state.rawBytes,
    rawLines: state.rawLines
  }
}

export function recordTranscriptStep(
  overlay: TranscriptReadOverlay,
  step: DecodedAntigravityStep
): void {
  const { base, patchedTurns, appendedTurns, addedRecordIds } = overlay
  const baseCount = base.rawTurns.length
  const existing = addedRecordIds.get(step.recordId) ?? base.seenRecordIds.get(step.recordId)
  const mutableTurn = (index: number): RawTurn | undefined => {
    if (index >= baseCount) {
      return appendedTurns[index - baseCount]
    }
    let patched = patchedTurns.get(index)
    if (!patched && base.rawTurns[index]) {
      const orig = base.rawTurns[index]!
      patched = {
        user: orig.user,
        assistants: [...orig.assistants],
        ...(orig.hasToolActivity ? { hasToolActivity: true } : {})
      }
      patchedTurns.set(index, patched)
    }
    return patched
  }
  if (existing) {
    const turn = mutableTurn(existing.turnIndex)
    if (turn && existing.assistantIndex === undefined && step.role === 'user') {
      turn.user = step
      turn.finalized = undefined
    } else if (turn && existing.assistantIndex !== undefined && step.role === 'assistant') {
      turn.assistants[existing.assistantIndex] = step
      turn.finalized = undefined
    }
    return
  }
  if (step.role === 'user') {
    addedRecordIds.set(step.recordId, { turnIndex: baseCount + appendedTurns.length })
    appendedTurns.push({ user: step, assistants: [] })
    return
  }
  const total = baseCount + appendedTurns.length
  const turnIndex = total === 0 ? 0 : total - 1
  const current =
    (total === 0 ? undefined : mutableTurn(turnIndex)) ??
    (() => {
      const created: RawTurn = { user: null, assistants: [] }
      appendedTurns.push(created)
      return created
    })()
  addedRecordIds.set(step.recordId, { turnIndex, assistantIndex: current.assistants.length })
  current.assistants.push(step)
  current.finalized = undefined
}

/** True when a non-chat agy transcript record evidences model/tool execution (not system/error notices). */
export function isTranscriptToolActivity(record: Record<string, unknown>): boolean {
  const source = extractString(record.source)
  const type = extractString(record.type)
  if (type === 'GENERIC') {
    return true
  }
  if (source === 'MODEL' && type !== 'ERROR_MESSAGE') {
    return true
  }
  return Array.isArray(record.tool_calls) && record.tool_calls.length > 0
}

/** Marks the active transcript turn as having model/tool execution without storing step payloads. */
export function recordTranscriptActivity(overlay: TranscriptReadOverlay): void {
  const { base, patchedTurns, appendedTurns } = overlay
  const baseCount = base.rawTurns.length
  const total = baseCount + appendedTurns.length
  if (total === 0) {
    return
  }
  const index = total - 1
  let turn: RawTurn | undefined
  if (index >= baseCount) {
    turn = appendedTurns[index - baseCount]
  } else {
    turn = patchedTurns.get(index)
    if (!turn && base.rawTurns[index]) {
      const orig = base.rawTurns[index]!
      turn = {
        user: orig.user,
        assistants: [...orig.assistants],
        ...(orig.hasToolActivity ? { hasToolActivity: true } : {})
      }
      patchedTurns.set(index, turn)
    }
  }
  if (turn && !turn.hasToolActivity) {
    turn.hasToolActivity = true
    turn.finalized = undefined
  }
}

export function commitTranscriptOverlay(overlay: TranscriptReadOverlay): TranscriptReadState {
  const { base, patchedTurns, appendedTurns, addedRecordIds } = overlay
  if (base.rawTurns.length === 0) {
    base.rawTurns = appendedTurns
    base.seenRecordIds = addedRecordIds
  } else {
    for (const [i, turn] of patchedTurns) {
      base.rawTurns[i] = turn
    }
    for (const turn of appendedTurns) {
      base.rawTurns.push(turn)
    }
    for (const [id, loc] of addedRecordIds) {
      base.seenRecordIds.set(id, loc)
    }
  }
  base.retainedBytes = overlay.retainedBytes
  base.heapBytes = overlay.heapBytes
  base.rawBytes = overlay.rawBytes
  base.rawLines = overlay.rawLines
  return base
}

export function materializeTranscriptTurns(
  overlay: TranscriptReadOverlay
): AntigravityTranscriptTurn[] {
  const { base, patchedTurns, appendedTurns } = overlay
  const baseCount = base.rawTurns.length
  const turns: AntigravityTranscriptTurn[] = []
  for (let i = 0; i < baseCount + appendedTurns.length; i++) {
    const turn =
      i < baseCount ? (patchedTurns.get(i) ?? base.rawTurns[i]!) : appendedTurns[i - baseCount]!
    // Orca journals `/compact` as a command turn excluded from journal turns; drop matching transcript steps so they cannot shift alignment.
    if (turn.user?.fullText === '/compact') {
      continue
    }
    if (!turn.finalized) {
      const join = (pick: (e: DecodedAntigravityStep) => string) =>
        normalizeAntigravityText(turn.assistants.map(pick).filter(Boolean).join('\n'))
      const fullAssist = join((e) => e.fullText)
      const boundedAssist = join((e) => e.boundedText)
      turn.finalized = {
        user: turn.user,
        assistants: [...turn.assistants],
        hasAssistText: fullAssist.length > 0 || boundedAssist.length > 0,
        ...(turn.hasToolActivity ? { hasToolActivity: true } : {}),
        fullAssistDigest: fullAssist.length > 0 ? digestAntigravityText(fullAssist) : null,
        boundedAssistDigest: boundedAssist.length > 0 ? digestAntigravityText(boundedAssist) : null
      }
    }
    // Detach the returned turn and assistants array so callers cannot mutate cached state.
    turns.push({ ...turn.finalized, assistants: [...turn.finalized.assistants] })
  }
  return turns
}
