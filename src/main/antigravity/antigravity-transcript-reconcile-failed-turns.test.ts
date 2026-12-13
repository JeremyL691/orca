import { afterEach, expect, it } from 'vitest'
import { agentJournalItemKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import {
  AGENT_JOURNAL_THREAD_SCOPE,
  type AgentJournalMessageItem,
  type AgentJournalRenderItem,
  type AgentJournalTurnLifecycle
} from '../../shared/agent-session/journal/agent-session-journal-types'
import {
  alignUnrecordedAntigravityTurns,
  MAX_OPTIONAL_ALIGNMENT_STATES
} from './antigravity-transcript-failure-alignment'
import { getReconcileCacheEntry } from './antigravity-transcript-reconcile-cache'
import {
  cleanupAntigravityReconcileHarnesses,
  seedCompletedNativeTurn,
  setupAntigravityReconcileHarness as setupHarness,
  TEST_NOW as NOW,
  TEST_PROVIDER_SESSION_ID as PROVIDER_SESSION_ID
} from './antigravity-transcript-reconcile.test-fixture'

const at = (seconds: number) => new Date(NOW + seconds * 1000).toISOString()
const agyUserLine = (stepIndex: number, text: string, seconds: number) =>
  JSON.stringify({
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: at(seconds),
    content: `<USER_REQUEST>${text}</USER_REQUEST>`
  })
const agyReplyLine = (stepIndex: number, text: string, seconds: number) =>
  JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: at(seconds),
    model: 'gemini-4-neon-high',
    content: text
  })
const agyToolLine = (stepIndex: number, seconds: number) =>
  JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: at(seconds),
    content: 'tool output'
  })

const IMAGE_ONLY_PROMPT: AgentJournalMessageItem = {
  kind: 'message',
  role: 'user',
  blocks: [{ type: 'image-ref', path: '/tmp/screenshot.png' }]
}

afterEach(cleanupAntigravityReconcileHarnesses)

type LiveJournal = Awaited<ReturnType<Awaited<ReturnType<typeof setupHarness>>['openForWrite']>>

type SeedStep =
  | { kind: 'ok'; prompt: string | AgentJournalMessageItem; reply?: string; tool?: string }
  | {
      kind: 'fail'
      prompt: string
      state?: AgentJournalTurnLifecycle['state']
      errorText?: string
      tool?: string
      partialReply?: string
    }
  | { kind: 'steer'; prompt: string }

type TranscriptSpec = { prompt: string; reply?: string; tool?: boolean }

function summarizeConversation(items: readonly AgentJournalRenderItem[]) {
  return items.map((item) => {
    if (item.body.kind === 'message') {
      const text = item.body.blocks
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('\n')
      return `${item.body.role}:${text}`
    }
    if (item.body.kind === 'tool-call') {
      return `tool:${item.body.name}`
    }
    if (item.body.kind === 'status') {
      return `status:${item.body.presentation ?? item.body.text}`
    }
    return `${item.body.kind}:${item.body.kind === 'turn' ? (item.body.outcome ?? item.body.state) : ''}`
  })
}

async function seedScriptedJournal(
  live: LiveJournal,
  sessionId: string,
  steps: readonly SeedStep[]
) {
  let lastTurnItemId: string | null = null
  const seededToolItemIds: string[] = []
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    const id = `step-${i + 1}`
    if (step.kind === 'ok' && step.reply !== undefined) {
      const res = await seedCompletedNativeTurn(live, {
        sessionId,
        clientMessageId: id,
        prompt: step.prompt,
        reply: step.reply,
        ...(step.tool ? { toolCall: { id: `tool-${id}`, name: step.tool } } : {}),
        turnIndex: i + 1
      })
      lastTurnItemId = res.turnItem.itemId
      if (step.tool) {
        seededToolItemIds.push(
          agentJournalItemKey({
            provider: 'legacy',
            agent: 'antigravity',
            sessionId,
            recordId: `item:p:${PROVIDER_SESSION_ID}:tool:tool-${id}`
          })
        )
      }
      continue
    }
    if (step.kind === 'steer') {
      await live.appendItem(
        { provider: 'orca', clientMessageId: id },
        { kind: 'message', role: 'user', blocks: [{ type: 'text', text: step.prompt }] },
        {
          fence: 1,
          turnScope: lastTurnItemId
            ? { kind: 'turn', turnItemId: lastTurnItemId }
            : AGENT_JOURNAL_THREAD_SCOPE
        }
      )
      continue
    }
    const userItem = await live.appendItem(
      { provider: 'orca', clientMessageId: id },
      typeof step.prompt === 'string'
        ? { kind: 'message', role: 'user', blocks: [{ type: 'text', text: step.prompt }] }
        : step.prompt,
      { fence: 1, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    const turnKey = `p:${PROVIDER_SESSION_ID}:prompt:${id}`
    const isFail = step.kind === 'fail'
    const state = isFail ? (step.state ?? 'completed') : 'completed'
    const outcome = isFail ? (step.state === undefined ? 'failure' : undefined) : 'success'
    const turnItem = await live.appendItem(
      {
        provider: 'legacy',
        agent: 'antigravity',
        sessionId,
        recordId: `turn-lifecycle:${turnKey}`
      },
      {
        kind: 'turn',
        turnId: turnKey,
        state,
        ...(outcome ? { outcome } : {}),
        startedAt: NOW + (i + 1) * 1000,
        completedAt: NOW + (i + 1) * 1000 + 200,
        userItemId: userItem.itemId
      },
      { fence: 1, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    lastTurnItemId = turnItem.itemId
    const turnScope = { kind: 'turn' as const, turnItemId: turnItem.itemId }
    if (step.tool) {
      const toolItem = await live.appendItem(
        {
          provider: 'legacy',
          agent: 'antigravity',
          sessionId,
          recordId: `item:p:${PROVIDER_SESSION_ID}:tool:tool-${id}`
        },
        {
          kind: 'tool-call',
          callId: `tool-${id}`,
          name: step.tool,
          input: { path: 'src/index.ts' },
          state: isFail ? 'failed' : 'completed'
        },
        { fence: 1, turnScope }
      )
      seededToolItemIds.push(toolItem.itemId)
    }
    if (isFail && step.partialReply) {
      await live.appendItem(
        {
          provider: 'legacy',
          agent: 'antigravity',
          sessionId,
          recordId: `item:p:${PROVIDER_SESSION_ID}:reply:${id}`
        },
        { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: step.partialReply }] },
        { fence: 1, turnScope }
      )
    }
    if (isFail && step.errorText) {
      await live.appendItem(
        {
          provider: 'legacy',
          agent: 'antigravity',
          sessionId,
          recordId: `item:p:${PROVIDER_SESSION_ID}:error:${id}`
        },
        { kind: 'status', tone: 'error', text: step.errorText },
        { fence: 1, turnScope }
      )
    }
  }
  return { seededToolItemIds }
}

function buildTranscriptLines(entries: readonly TranscriptSpec[]): string[] {
  const lines: string[] = []
  let stepIndex = 0
  for (const entry of entries) {
    lines.push(agyUserLine(stepIndex, entry.prompt, stepIndex + 1))
    stepIndex++
    if (entry.tool) {
      lines.push(agyToolLine(stepIndex, stepIndex + 1))
      stepIndex++
    }
    if (entry.reply !== undefined) {
      lines.push(agyReplyLine(stepIndex, entry.reply, stepIndex + 1))
      stepIndex++
    }
  }
  return lines
}

it('preserves a successful retry with the identical prompt after an unrecorded failed first turn, including drift, continuation, and genuine rewind', async () => {
  const sessionId = 'session-67001-failed-first-identical-retry'
  const harness = await setupHarness(sessionId)

  const live = await harness.openForWrite()
  const { seededToolItemIds } = await seedScriptedJournal(live, sessionId, [
    {
      kind: 'fail',
      prompt: 'Investigate the flaky test',
      errorText: 'failed to construct executor: plan model not specified'
    },
    {
      kind: 'ok',
      prompt: 'Investigate the flaky test',
      reply: 'Found the race condition.',
      tool: 'read_file'
    }
  ])
  const cursorBefore = live.cursor()
  await live.close()

  const expectedBase = [
    'user:Investigate the flaky test',
    'turn:failure',
    'status:failed to construct executor: plan model not specified',
    'user:Investigate the flaky test',
    'turn:success',
    'tool:read_file',
    'assistant:Found the race condition.'
  ]

  // Exact match: agy recorded only the successful retry in transcript_full.jsonl.
  await harness.writeTranscript(
    buildTranscriptLines([
      { prompt: 'Investigate the flaky test', reply: 'Found the race condition.' }
    ]),
    10
  )
  const reopened = await harness.openAtRest()
  expect(reopened.journal.cursor()).toEqual(cursorBefore)
  const initialItems = await harness.readItems(reopened.journal)
  expect(summarizeConversation(initialItems)).toEqual(expectedBase)
  expect(initialItems.map((item) => item.itemId)).toContain(seededToolItemIds[0])

  // Minor assistant-text drift on the long successful turn must still keep both turns untouched.
  await harness.writeTranscript(
    buildTranscriptLines([
      {
        prompt: 'Investigate the flaky test',
        reply: 'Found the race condition and wrote notes.'
      }
    ]),
    20
  )
  await harness.refreshAtRest(reopened)
  expect(reopened.journal.cursor()).toEqual(cursorBefore)
  expect(summarizeConversation(await harness.readItems(reopened.journal))).toEqual(expectedBase)

  // External continuation appends cleanly without losing the failed notice or native tool call.
  await harness.writeTranscript(
    buildTranscriptLines([
      { prompt: 'Investigate the flaky test', reply: 'Found the race condition.' },
      { prompt: 'Draft the follow-up', reply: 'Draft ready.' }
    ]),
    30
  )
  await harness.refreshAtRest(reopened)
  expect(summarizeConversation(await harness.readItems(reopened.journal))).toEqual([
    ...expectedBase,
    'status:continued-outside',
    'user:Draft the follow-up',
    'assistant:Draft ready.'
  ])

  // Genuine rewind to a different first prompt still tombstones both native turns cleanly.
  await harness.writeTranscript(
    buildTranscriptLines([{ prompt: 'Start a different task', reply: 'Started.' }]),
    40
  )
  await harness.refreshAtRest(reopened)
  expect(summarizeConversation(await harness.readItems(reopened.journal))).toEqual([
    'user:Start a different task',
    'assistant:Started.'
  ])
})

it('skips mid-history and consecutive failure/interruption retries while still detecting a genuine rewind of a later turn', async () => {
  const sessionId = 'session-67001-mid-history-consecutive-failures'
  const harness = await setupHarness(sessionId)

  const live = await harness.openForWrite()
  await seedScriptedJournal(live, sessionId, [
    { kind: 'ok', prompt: 'Inspect repo', reply: 'Inspected.', tool: 'read_file' },
    {
      kind: 'fail',
      prompt: 'Apply patch',
      errorText: 'failed to construct executor: plan model not specified'
    },
    { kind: 'fail', prompt: 'Apply patch', state: 'interrupted' },
    { kind: 'ok', prompt: 'Apply patch', reply: 'Patch applied.', tool: 'edit_file' },
    { kind: 'ok', prompt: 'Run smoke check', reply: 'Smoke check passed.' }
  ])
  const cursorBefore = live.cursor()
  await live.close()

  await harness.writeTranscript(
    buildTranscriptLines([
      { prompt: 'Inspect repo', reply: 'Inspected.' },
      { prompt: 'Apply patch', reply: 'Patch applied.' },
      { prompt: 'Run smoke check', reply: 'Smoke check passed.' }
    ]),
    10
  )
  const reopened = await harness.openAtRest()
  expect(reopened.journal.cursor()).toEqual(cursorBefore)

  // Rewinding only the final turn removes Turn 5 while preserving the earlier failed retries and Turn 4.
  await harness.writeTranscript(
    buildTranscriptLines([
      { prompt: 'Inspect repo', reply: 'Inspected.' },
      { prompt: 'Apply patch', reply: 'Patch applied.' }
    ]),
    20
  )
  await harness.refreshAtRest(reopened)
  expect(summarizeConversation(await harness.readItems(reopened.journal))).toEqual([
    'user:Inspect repo',
    'turn:success',
    'tool:read_file',
    'assistant:Inspected.',
    'user:Apply patch',
    'turn:failure',
    'status:failed to construct executor: plan model not specified',
    'user:Apply patch',
    'turn:interrupted',
    'user:Apply patch',
    'turn:success',
    'tool:edit_file',
    'assistant:Patch applied.'
  ])
})

it.each<{
  name: string
  sessionId: string
  journal: readonly SeedStep[]
  transcript: readonly TranscriptSpec[]
  expectNoOp?: boolean
  expectCooldown?: boolean
  expectSummary?: readonly string[]
  expectAllSeededToolsKept?: boolean
  followUpTranscript?: readonly TranscriptSpec[]
  expectFollowUpSummary?: readonly string[]
}>([
  {
    name: 'skips consecutive unrecorded failed turns with different prompts before a succeeding turn',
    sessionId: 'session-67001-different-prompt-failures',
    journal: [
      { kind: 'fail', prompt: 'Draft one', errorText: 'failed to construct executor' },
      { kind: 'fail', prompt: 'Draft two', errorText: 'failed to construct executor' },
      { kind: 'ok', prompt: 'Final prompt', reply: 'Final reply.', tool: 'read_file' }
    ],
    transcript: [{ prompt: 'Final prompt', reply: 'Final reply.' }],
    expectNoOp: true,
    expectAllSeededToolsKept: true
  },
  {
    name: 'still tombstones a later identical-prompt turn rewound to a recorded reply-less failed turn',
    sessionId: 'session-67001-rewind-to-failed-no-reply',
    journal: [
      { kind: 'fail', prompt: 'Deploy release', errorText: 'Provider returned an error.' },
      { kind: 'ok', prompt: 'Deploy release', reply: 'Deployed.', tool: 'run_command' }
    ],
    transcript: [{ prompt: 'Deploy release' }],
    expectSummary: ['user:Deploy release', 'turn:failure', 'status:Provider returned an error.']
  },
  {
    name: 'still tombstones a later identical-prompt turn rewound to a failed turn that ran a tool',
    sessionId: 'session-67001-rewind-to-failed-with-tool',
    journal: [
      { kind: 'fail', prompt: 'Apply migration', tool: 'run_command' },
      { kind: 'ok', prompt: 'Apply migration', reply: 'Migration applied cleanly.' }
    ],
    transcript: [{ prompt: 'Apply migration', reply: 'Migration failed midway.' }],
    expectSummary: ['user:Apply migration', 'turn:failure', 'tool:run_command']
  },
  {
    name: 'still tombstones a later identical-prompt turn rewound to a failed turn with partial assistant text',
    sessionId: 'session-67001-rewind-to-failed-with-partial',
    journal: [
      { kind: 'fail', prompt: 'Analyze logs', partialReply: 'Started reading logs...' },
      { kind: 'ok', prompt: 'Analyze logs', reply: 'Full log analysis.' }
    ],
    transcript: [{ prompt: 'Analyze logs', reply: 'Started reading logs...' }],
    expectSummary: ['user:Analyze logs', 'turn:failure', 'assistant:Started reading logs...']
  },
  {
    name: 'omits an earlier unrecorded failed turn before a recorded mid-turn steer and appends external continuation',
    sessionId: 'session-67001-failure-before-recorded-steer',
    journal: [
      { kind: 'fail', prompt: 'Failed opener', errorText: 'failed to construct executor' },
      { kind: 'ok', prompt: 'Build feature', reply: 'Built feature.' },
      { kind: 'steer', prompt: 'Also check tests' },
      { kind: 'ok', prompt: 'Wrap up', reply: 'Wrapped up.' }
    ],
    transcript: [
      { prompt: 'Build feature', reply: 'Built feature.' },
      { prompt: 'Also check tests' },
      { prompt: 'Wrap up', reply: 'Wrapped up.' }
    ],
    expectNoOp: true,
    followUpTranscript: [
      { prompt: 'Build feature', reply: 'Built feature.' },
      { prompt: 'Also check tests' },
      { prompt: 'Wrap up', reply: 'Wrapped up.' },
      { prompt: 'Publish notes', reply: 'Notes published.' }
    ],
    expectFollowUpSummary: [
      'user:Failed opener',
      'turn:failure',
      'status:failed to construct executor',
      'user:Build feature',
      'turn:success',
      'assistant:Built feature.',
      'user:Also check tests',
      'user:Wrap up',
      'turn:success',
      'assistant:Wrapped up.',
      'status:continued-outside',
      'user:Publish notes',
      'assistant:Notes published.'
    ]
  },
  {
    name: 'jointly aligns recorded interrupted turns and an unrecorded steer without tombstoning the final tool turn',
    sessionId: 'session-67001-joint-interrupted-and-steer',
    journal: [
      { kind: 'fail', prompt: 'A', state: 'interrupted' },
      { kind: 'fail', prompt: 'B', state: 'interrupted' },
      { kind: 'ok', prompt: 'A', reply: 'reply-1' },
      { kind: 'steer', prompt: 'B' },
      { kind: 'ok', prompt: 'A', reply: 'reply-2' },
      { kind: 'ok', prompt: 'A', reply: 'reply-3' },
      { kind: 'ok', prompt: 'B', reply: 'reply-4', tool: 'edit_file' }
    ],
    transcript: [
      { prompt: 'A' },
      { prompt: 'B' },
      { prompt: 'A', reply: 'reply-1' },
      { prompt: 'A', reply: 'reply-2' },
      { prompt: 'A', reply: 'reply-3' },
      { prompt: 'B', reply: 'reply-4' }
    ],
    expectNoOp: true,
    expectAllSeededToolsKept: true
  },
  {
    name: 'jointly skips an unrecorded steer followed by an unrecorded failure to keep the matching reply',
    sessionId: 'session-67001-joint-steer-then-failure',
    journal: [
      { kind: 'ok', prompt: 'M', reply: 'reply-m' },
      { kind: 'steer', prompt: 'B' },
      { kind: 'fail', prompt: 'A' },
      { kind: 'ok', prompt: 'B', reply: 'reply-b', tool: 'read_file' }
    ],
    transcript: [
      { prompt: 'M', reply: 'reply-m' },
      { prompt: 'B', reply: 'reply-b' }
    ],
    expectNoOp: true,
    expectAllSeededToolsKept: true
  },
  {
    name: 'preserves a pure tool-call retry turn when the transcript records non-text model tool activity',
    sessionId: 'session-67001-pure-tool-retry',
    journal: [
      { kind: 'fail', prompt: 'P' },
      { kind: 'ok', prompt: 'P', tool: 'run_command' }
    ],
    transcript: [{ prompt: 'P', tool: true }],
    expectNoOp: true,
    expectAllSeededToolsKept: true
  },
  {
    name: 'enters cooldown with zero deletions when a reply-less retry ties ambiguously with a reply-less failure',
    sessionId: 'session-67001-ambiguous-tie-cooldown',
    journal: [
      { kind: 'fail', prompt: 'P' },
      { kind: 'ok', prompt: 'P' }
    ],
    transcript: [{ prompt: 'P' }],
    expectNoOp: true,
    expectCooldown: true
  },
  {
    name: 'keeps a recorded reply-less interrupted turn and rebuilds rewound turns when a later branch diverged',
    sessionId: 'session-67001-rewind-from-recorded-interrupted',
    journal: [
      { kind: 'fail', prompt: 'A', state: 'interrupted' },
      { kind: 'ok', prompt: 'A', reply: 'old-1' },
      { kind: 'ok', prompt: 'B', reply: 'old-2' }
    ],
    transcript: [{ prompt: 'A' }, { prompt: 'B', reply: 'new-2' }],
    expectSummary: [
      'user:A',
      'turn:interrupted',
      'status:continued-outside',
      'user:B',
      'assistant:new-2'
    ]
  },
  {
    name: 'uses exact reply evidence to skip an unrecorded failure and sync a same-prompt external continuation',
    sessionId: 'session-67001-same-prompt-external-continuation',
    journal: [
      { kind: 'fail', prompt: 'A' },
      { kind: 'ok', prompt: 'A', reply: 'ans-1', tool: 'read_file' }
    ],
    transcript: [
      { prompt: 'A', reply: 'ans-1' },
      { prompt: 'A', reply: 'ans-2' }
    ],
    expectAllSeededToolsKept: true,
    expectSummary: [
      'user:A',
      'turn:failure',
      'user:A',
      'turn:success',
      'tool:read_file',
      'assistant:ans-1',
      'status:continued-outside',
      'user:A',
      'assistant:ans-2'
    ]
  },
  {
    name: 'does not let an attachment-only turn wildcard-match a different rewound prompt to skip a failed turn',
    sessionId: 'session-67001-attachment-only-no-wildcard-skip',
    journal: [
      { kind: 'fail', prompt: 'A' },
      { kind: 'ok', prompt: IMAGE_ONLY_PROMPT, reply: 'Image reply' }
    ],
    transcript: [{ prompt: 'Unrelated text question', reply: 'Different reply' }],
    expectSummary: ['user:Unrelated text question', 'assistant:Different reply']
  }
])('$name', async (scenario) => {
  const harness = await setupHarness(scenario.sessionId)
  const live = await harness.openForWrite()
  const { seededToolItemIds } = await seedScriptedJournal(
    live,
    scenario.sessionId,
    scenario.journal
  )
  const cursorBefore = live.cursor()
  await live.close()

  await harness.writeTranscript(buildTranscriptLines(scenario.transcript), 10)
  const reopened = await harness.openAtRest()
  const items = await harness.readItems(reopened.journal)

  if (scenario.expectNoOp) {
    expect(reopened.journal.cursor()).toEqual(cursorBefore)
  }
  if (scenario.expectCooldown) {
    expect(getReconcileCacheEntry(scenario.sessionId)?.outcome).toBe('cooldown')
  }
  if (scenario.expectSummary) {
    expect(summarizeConversation(items)).toEqual(scenario.expectSummary)
  }
  if (scenario.expectAllSeededToolsKept) {
    const survivingIds = new Set(items.map((item) => item.itemId))
    for (const toolId of seededToolItemIds) {
      expect(survivingIds.has(toolId)).toBe(true)
    }
  }
  if (scenario.followUpTranscript && scenario.expectFollowUpSummary) {
    await harness.writeTranscript(buildTranscriptLines(scenario.followUpTranscript), 20)
    await harness.refreshAtRest(reopened)
    expect(summarizeConversation(await harness.readItems(reopened.journal))).toEqual(
      scenario.expectFollowUpSummary
    )
  }
})

it('enters cooldown with zero tombstones when optional alignment exceeds the 4096-state cap', async () => {
  const sessionId = 'session-67001-state-cap-cooldown'
  const harness = await setupHarness(sessionId)
  const live = await harness.openForWrite()
  const steps: SeedStep[] = []
  const transcript: TranscriptSpec[] = []
  for (let i = 0; i < 128; i++) {
    steps.push({ kind: 'fail', prompt: `Prompt-${i}` })
    steps.push({ kind: 'ok', prompt: `Prompt-${i}`, reply: `Reply-${i}` })
    transcript.push({ prompt: `Prompt-${i}`, reply: `Reply-${i}` })
  }
  await seedScriptedJournal(live, sessionId, steps)
  const cursorBefore = live.cursor()
  await live.close()

  await harness.writeTranscript(buildTranscriptLines(transcript), 10)
  const reopened = await harness.openAtRest()
  expect(reopened.journal.cursor()).toEqual(cursorBefore)
  expect(getReconcileCacheEntry(sessionId)?.outcome).toBe('cooldown')

  // Direct boundary check: 127 fail+retry pairs = 4,096 states (aligned); 128 pairs = 4,160 (cooldown).
  const makePairs = (count: number) => {
    const journalTurns = Array.from({ length: count * 2 }, (_, idx) => {
      const pair = Math.floor(idx / 2)
      const isFail = idx % 2 === 0
      return {
        userItemId: `u-${idx}`,
        userTextDigest: `d-${pair}`,
        userTextLength: 4,
        agyRecordedPrompt: null,
        userTextEmpty: false,
        hasNonText: false,
        importedOnly: false,
        hasAssistText: !isFail,
        assistTextDigest: isFail ? null : `a-${pair}`,
        startPosition: { sequence: idx + 1, sequenceIndex: 0 },
        endPosition: { sequence: idx + 1, sequenceIndex: 0 },
        turnItemIds: new Set<string>([`t-${idx}`]),
        unansweredSteer: false,
        ...(isFail ? { unrecordedFailure: true } : {})
      }
    })
    const transcriptTurns = Array.from({ length: count }, (_, pair) => ({
      user: null,
      assistants: [],
      hasAssistText: true,
      fullAssistDigest: `a-${pair}`,
      boundedAssistDigest: `a-${pair}`
    }))
    return { journalTurns, transcriptTurns }
  }
  expect(MAX_OPTIONAL_ALIGNMENT_STATES).toBe(4_096)
  const atCap = makePairs(127)
  expect(alignUnrecordedAntigravityTurns(atCap.journalTurns, atCap.transcriptTurns).kind).toBe(
    'aligned'
  )
  const overCap = makePairs(128)
  expect(alignUnrecordedAntigravityTurns(overCap.journalTurns, overCap.transcriptTurns)).toEqual({
    kind: 'cooldown',
    reason: 'alignment-too-large'
  })
})
