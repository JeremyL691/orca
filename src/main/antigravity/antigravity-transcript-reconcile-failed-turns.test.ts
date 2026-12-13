import { afterEach, expect, it } from 'vitest'
import {
  AGENT_JOURNAL_THREAD_SCOPE,
  type AgentJournalRenderItem,
  type AgentJournalTurnLifecycle
} from '../../shared/agent-session/journal/agent-session-journal-types'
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

afterEach(cleanupAntigravityReconcileHarnesses)

type LiveJournal = Awaited<ReturnType<Awaited<ReturnType<typeof setupHarness>>['openForWrite']>>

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

async function seedFailedNativeTurn(
  live: LiveJournal,
  input: {
    sessionId: string
    clientMessageId: string
    prompt: string
    turnIndex: number
    state?: AgentJournalTurnLifecycle['state']
    outcome?: AgentJournalTurnLifecycle['outcome']
    errorText?: string
    toolCall?: { id: string; name: string }
    partialReply?: string
  }
) {
  const userItem = await live.appendItem(
    { provider: 'orca', clientMessageId: input.clientMessageId },
    { kind: 'message', role: 'user', blocks: [{ type: 'text', text: input.prompt }] },
    { fence: 1, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
  )
  const turnKey = `p:${PROVIDER_SESSION_ID}:prompt:${input.clientMessageId}`
  const state = input.state ?? 'completed'
  const outcome = input.state === undefined ? (input.outcome ?? 'failure') : input.outcome
  const turnItem = await live.appendItem(
    {
      provider: 'legacy',
      agent: 'antigravity',
      sessionId: input.sessionId,
      recordId: `turn-lifecycle:${turnKey}`
    },
    {
      kind: 'turn',
      turnId: turnKey,
      state,
      ...(outcome ? { outcome } : {}),
      startedAt: NOW + input.turnIndex * 1000,
      completedAt: NOW + input.turnIndex * 1000 + 200,
      userItemId: userItem.itemId
    },
    { fence: 1, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
  )
  if (input.toolCall) {
    await live.appendItem(
      {
        provider: 'legacy',
        agent: 'antigravity',
        sessionId: input.sessionId,
        recordId: `item:p:${PROVIDER_SESSION_ID}:tool:${input.toolCall.id}`
      },
      {
        kind: 'tool-call',
        callId: input.toolCall.id,
        name: input.toolCall.name,
        input: { cmd: 'pnpm migrate' },
        state: 'failed'
      },
      { fence: 1, turnScope: { kind: 'turn', turnItemId: turnItem.itemId } }
    )
  }
  if (input.partialReply) {
    await live.appendItem(
      {
        provider: 'legacy',
        agent: 'antigravity',
        sessionId: input.sessionId,
        recordId: `item:p:${PROVIDER_SESSION_ID}:reply:${input.clientMessageId}`
      },
      { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: input.partialReply }] },
      { fence: 1, turnScope: { kind: 'turn', turnItemId: turnItem.itemId } }
    )
  }
  if (input.errorText) {
    await live.appendItem(
      {
        provider: 'legacy',
        agent: 'antigravity',
        sessionId: input.sessionId,
        recordId: `item:p:${PROVIDER_SESSION_ID}:error:${input.clientMessageId}`
      },
      { kind: 'status', tone: 'error', text: input.errorText },
      { fence: 1, turnScope: { kind: 'turn', turnItemId: turnItem.itemId } }
    )
  }
  return { userItem, turnItem }
}

it('preserves a successful retry with the identical prompt after an unrecorded failed first turn, including drift, continuation, and genuine rewind', async () => {
  const sessionId = 'session-67001-failed-first-identical-retry'
  const harness = await setupHarness(sessionId)

  const live = await harness.openForWrite()
  await seedFailedNativeTurn(live, {
    sessionId,
    clientMessageId: 'msg-fail-1',
    prompt: 'Investigate the flaky test',
    turnIndex: 1,
    errorText: 'failed to construct executor: plan model not specified'
  })
  await seedCompletedNativeTurn(live, {
    sessionId,
    clientMessageId: 'msg-ok-2',
    prompt: 'Investigate the flaky test',
    reply: 'Found the race condition.',
    toolCall: { id: 'tool-read-1', name: 'read_file' },
    turnIndex: 2
  })
  const cursorBefore = live.cursor()
  await live.close()

  // Exact match: agy recorded only the successful retry in transcript_full.jsonl.
  await harness.writeTranscript(
    [
      agyUserLine(0, 'Investigate the flaky test', 10),
      agyReplyLine(1, 'Found the race condition.', 20)
    ],
    10
  )

  const reopened = await harness.openAtRest()
  expect(reopened.journal.cursor()).toEqual(cursorBefore)
  const expectedBase = [
    'user:Investigate the flaky test',
    'turn:failure',
    'status:failed to construct executor: plan model not specified',
    'user:Investigate the flaky test',
    'turn:success',
    'tool:read_file',
    'assistant:Found the race condition.'
  ]
  expect(summarizeConversation(await harness.readItems(reopened.journal))).toEqual(expectedBase)

  // Minor assistant-text drift on the long successful turn must still keep both turns untouched.
  await harness.writeTranscript(
    [
      agyUserLine(0, 'Investigate the flaky test', 10),
      agyReplyLine(1, 'Found the race condition and wrote notes.', 25)
    ],
    20
  )
  await harness.refreshAtRest(reopened)
  expect(reopened.journal.cursor()).toEqual(cursorBefore)
  expect(summarizeConversation(await harness.readItems(reopened.journal))).toEqual(expectedBase)

  // External continuation appends cleanly without losing the failed notice or native tool call.
  await harness.writeTranscript(
    [
      agyUserLine(0, 'Investigate the flaky test', 10),
      agyReplyLine(1, 'Found the race condition.', 20),
      agyUserLine(2, 'Draft the follow-up', 30),
      agyReplyLine(3, 'Draft ready.', 35)
    ],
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
    [agyUserLine(0, 'Start a different task', 40), agyReplyLine(1, 'Started.', 45)],
    40
  )
  await harness.refreshAtRest(reopened)
  expect(summarizeConversation(await harness.readItems(reopened.journal))).toEqual([
    'user:Start a different task',
    'assistant:Started.'
  ])
})

it('skips mid-history and consecutive unrecorded failure/interruption retries while still detecting a genuine rewind of a later turn', async () => {
  const sessionId = 'session-67001-mid-history-consecutive-failures'
  const harness = await setupHarness(sessionId)

  const live = await harness.openForWrite()
  await seedCompletedNativeTurn(live, {
    sessionId,
    clientMessageId: 'msg-1',
    prompt: 'Inspect repo',
    reply: 'Inspected.',
    toolCall: { id: 'tool-1', name: 'read_file' },
    turnIndex: 1
  })
  await seedFailedNativeTurn(live, {
    sessionId,
    clientMessageId: 'msg-2-fail',
    prompt: 'Apply patch',
    turnIndex: 2,
    errorText: 'failed to construct executor: plan model not specified'
  })
  await seedFailedNativeTurn(live, {
    sessionId,
    clientMessageId: 'msg-3-interrupted',
    prompt: 'Apply patch',
    turnIndex: 3,
    state: 'interrupted'
  })
  await seedCompletedNativeTurn(live, {
    sessionId,
    clientMessageId: 'msg-4-ok',
    prompt: 'Apply patch',
    reply: 'Patch applied.',
    toolCall: { id: 'tool-2', name: 'edit_file' },
    turnIndex: 4
  })
  await seedCompletedNativeTurn(live, {
    sessionId,
    clientMessageId: 'msg-5-later',
    prompt: 'Run smoke check',
    reply: 'Smoke check passed.',
    turnIndex: 5
  })
  const cursorBefore = live.cursor()
  await live.close()

  await harness.writeTranscript(
    [
      agyUserLine(0, 'Inspect repo', 1),
      agyReplyLine(1, 'Inspected.', 2),
      agyUserLine(2, 'Apply patch', 10),
      agyReplyLine(3, 'Patch applied.', 11),
      agyUserLine(4, 'Run smoke check', 20),
      agyReplyLine(5, 'Smoke check passed.', 21)
    ],
    10
  )

  const reopened = await harness.openAtRest()
  expect(reopened.journal.cursor()).toEqual(cursorBefore)

  // Rewinding only the final turn removes Turn 5 while preserving the earlier failed retries and Turn 4.
  await harness.writeTranscript(
    [
      agyUserLine(0, 'Inspect repo', 1),
      agyReplyLine(1, 'Inspected.', 2),
      agyUserLine(2, 'Apply patch', 10),
      agyReplyLine(3, 'Patch applied.', 11)
    ],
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

it('skips consecutive unrecorded failed turns with different prompts before a succeeding turn', async () => {
  const sessionId = 'session-67001-different-prompt-failures'
  const harness = await setupHarness(sessionId)

  const live = await harness.openForWrite()
  await seedFailedNativeTurn(live, {
    sessionId,
    clientMessageId: 'msg-fail-a',
    prompt: 'Draft one',
    turnIndex: 1,
    errorText: 'failed to construct executor: plan model not specified'
  })
  await seedFailedNativeTurn(live, {
    sessionId,
    clientMessageId: 'msg-fail-b',
    prompt: 'Draft two',
    turnIndex: 2,
    errorText: 'failed to construct executor: plan model not specified'
  })
  await seedCompletedNativeTurn(live, {
    sessionId,
    clientMessageId: 'msg-ok-c',
    prompt: 'Final prompt',
    reply: 'Final reply.',
    toolCall: { id: 'tool-c', name: 'read_file' },
    turnIndex: 3
  })
  const cursorBefore = live.cursor()
  await live.close()

  await harness.writeTranscript(
    [agyUserLine(0, 'Final prompt', 10), agyReplyLine(1, 'Final reply.', 11)],
    10
  )

  const reopened = await harness.openAtRest()
  expect(reopened.journal.cursor()).toEqual(cursorBefore)
  expect(summarizeConversation(await harness.readItems(reopened.journal))).toEqual([
    'user:Draft one',
    'turn:failure',
    'status:failed to construct executor: plan model not specified',
    'user:Draft two',
    'turn:failure',
    'status:failed to construct executor: plan model not specified',
    'user:Final prompt',
    'turn:success',
    'tool:read_file',
    'assistant:Final reply.'
  ])
})

it('still tombstones a later identical-prompt turn when rewound back to an earlier recorded failed turn', async () => {
  // Case A: transcript holds the prompt with no assistant reply -> matches the failed turn, not the succeeded retry.
  const noReplyHarness = await setupHarness('session-67001-rewind-to-failed-no-reply')
  const liveA = await noReplyHarness.openForWrite()
  await seedFailedNativeTurn(liveA, {
    sessionId: 'session-67001-rewind-to-failed-no-reply',
    clientMessageId: 'msg-a1',
    prompt: 'Deploy release',
    turnIndex: 1,
    errorText: 'Provider returned an error.'
  })
  await seedCompletedNativeTurn(liveA, {
    sessionId: 'session-67001-rewind-to-failed-no-reply',
    clientMessageId: 'msg-a2',
    prompt: 'Deploy release',
    reply: 'Deployed.',
    toolCall: { id: 'tool-deploy', name: 'run_command' },
    turnIndex: 2
  })
  await liveA.close()
  await noReplyHarness.writeTranscript([agyUserLine(0, 'Deploy release', 1)], 10)
  const openedA = await noReplyHarness.openAtRest()
  expect(summarizeConversation(await noReplyHarness.readItems(openedA.journal))).toEqual([
    'user:Deploy release',
    'turn:failure',
    'status:Provider returned an error.'
  ])

  // Case B: failed turn ran a tool (proving delivery to agy), and transcript holds its reply after rewinding the retry.
  const toolFailHarness = await setupHarness('session-67001-rewind-to-failed-with-tool')
  const liveB = await toolFailHarness.openForWrite()
  await seedFailedNativeTurn(liveB, {
    sessionId: 'session-67001-rewind-to-failed-with-tool',
    clientMessageId: 'msg-b1',
    prompt: 'Apply migration',
    turnIndex: 1,
    toolCall: { id: 'tool-migrate', name: 'run_command' }
  })
  await seedCompletedNativeTurn(liveB, {
    sessionId: 'session-67001-rewind-to-failed-with-tool',
    clientMessageId: 'msg-b2',
    prompt: 'Apply migration',
    reply: 'Migration applied cleanly.',
    turnIndex: 2
  })
  await liveB.close()
  await toolFailHarness.writeTranscript(
    [agyUserLine(0, 'Apply migration', 1), agyReplyLine(1, 'Migration failed midway.', 2)],
    10
  )
  const openedB = await toolFailHarness.openAtRest()
  expect(summarizeConversation(await toolFailHarness.readItems(openedB.journal))).toEqual([
    'user:Apply migration',
    'turn:failure',
    'tool:run_command'
  ])

  // Case C: failed turn already streamed partial assistant text (proving delivery to agy).
  const partialFailHarness = await setupHarness('session-67001-rewind-to-failed-with-partial')
  const liveC = await partialFailHarness.openForWrite()
  await seedFailedNativeTurn(liveC, {
    sessionId: 'session-67001-rewind-to-failed-with-partial',
    clientMessageId: 'msg-c1',
    prompt: 'Analyze logs',
    turnIndex: 1,
    partialReply: 'Started reading logs...'
  })
  await seedCompletedNativeTurn(liveC, {
    sessionId: 'session-67001-rewind-to-failed-with-partial',
    clientMessageId: 'msg-c2',
    prompt: 'Analyze logs',
    reply: 'Full log analysis.',
    turnIndex: 2
  })
  await liveC.close()
  await partialFailHarness.writeTranscript(
    [agyUserLine(0, 'Analyze logs', 1), agyReplyLine(1, 'Started reading logs...', 2)],
    10
  )
  const openedC = await partialFailHarness.openAtRest()
  expect(summarizeConversation(await partialFailHarness.readItems(openedC.journal))).toEqual([
    'user:Analyze logs',
    'turn:failure',
    'assistant:Started reading logs...'
  ])
})

it('omits an earlier unrecorded failed turn before steer alignment so a recorded mid-turn steer stays aligned', async () => {
  const sessionId = 'session-67001-failure-before-recorded-steer'
  const harness = await setupHarness(sessionId)

  const live = await harness.openForWrite()
  await seedFailedNativeTurn(live, {
    sessionId,
    clientMessageId: 'msg-fail-0',
    prompt: 'Failed opener',
    turnIndex: 1,
    errorText: 'failed to construct executor: plan model not specified'
  })
  const mainTurn = await seedCompletedNativeTurn(live, {
    sessionId,
    clientMessageId: 'msg-main-1',
    prompt: 'Build feature',
    reply: 'Built feature.',
    turnIndex: 2
  })
  // Mid-turn steer that agy actually recorded in transcript_full.jsonl.
  await live.appendItem(
    { provider: 'orca', clientMessageId: 'msg-steer-2' },
    { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Also check tests' }] },
    { fence: 1, turnScope: { kind: 'turn', turnItemId: mainTurn.turnItem.itemId } }
  )
  await seedCompletedNativeTurn(live, {
    sessionId,
    clientMessageId: 'msg-after-3',
    prompt: 'Wrap up',
    reply: 'Wrapped up.',
    turnIndex: 4
  })
  const cursorBefore = live.cursor()
  await live.close()

  await harness.writeTranscript(
    [
      agyUserLine(0, 'Build feature', 5),
      agyReplyLine(1, 'Built feature.', 6),
      agyUserLine(2, 'Also check tests', 7),
      agyUserLine(3, 'Wrap up', 10),
      agyReplyLine(4, 'Wrapped up.', 11)
    ],
    10
  )

  const reopened = await harness.openAtRest()
  expect(reopened.journal.cursor()).toEqual(cursorBefore)
  const expectedBeforeContinue = [
    'user:Failed opener',
    'turn:failure',
    'status:failed to construct executor: plan model not specified',
    'user:Build feature',
    'turn:success',
    'assistant:Built feature.',
    'user:Also check tests',
    'user:Wrap up',
    'turn:success',
    'assistant:Wrapped up.'
  ]
  expect(summarizeConversation(await harness.readItems(reopened.journal))).toEqual(
    expectedBeforeContinue
  )

  // Appending a real continuation proves alignment succeeded instead of hitting unconfirmed-rewind cooldown.
  await harness.writeTranscript(
    [
      agyUserLine(0, 'Build feature', 5),
      agyReplyLine(1, 'Built feature.', 6),
      agyUserLine(2, 'Also check tests', 7),
      agyUserLine(3, 'Wrap up', 10),
      agyReplyLine(4, 'Wrapped up.', 11),
      agyUserLine(5, 'Publish notes', 15),
      agyReplyLine(6, 'Notes published.', 16)
    ],
    20
  )
  await harness.refreshAtRest(reopened)
  expect(summarizeConversation(await harness.readItems(reopened.journal))).toEqual([
    ...expectedBeforeContinue,
    'status:continued-outside',
    'user:Publish notes',
    'assistant:Notes published.'
  ])
})
