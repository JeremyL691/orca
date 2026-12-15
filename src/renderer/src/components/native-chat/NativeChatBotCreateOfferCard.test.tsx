// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppStore } from '@/store'
import { createCompatibleRuntimeStatusResponse } from '@/runtime/rpc/testing/runtime-compatibility-test-fixture'
import { clearRuntimeCompatibilityCache } from '@/runtime/rpc/compatibility/runtime-compatibility-cache'
import { replaceRuntimeEnvironmentRevisions } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import {
  BOTS_CREATE_RUNTIME_CAPABILITY,
  BOTS_OFFER_ANSWER_RUNTIME_CAPABILITY,
  BOTS_REMOTE_OFFER_ACCEPT_RUNTIME_CAPABILITY
} from '../../../../shared/bot-runtime-capabilities'
import type { Bot } from '../../../../shared/bot-types'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import type { BotAgentMenu } from '../bots/use-bot-agent-choices'
import {
  withBotOfferAnswer,
  type BotOfferAnswer,
  type BotOfferAnswerUpdate
} from '../../../../shared/bots/bot-offer-answers'
import type { BotCreateOfferRecord } from '../../../../shared/bots/bot-proposal'
import type { BotOfferSourceState } from '../../../../shared/rpc-contract/bot-remote-offer-params'
import {
  NativeChatBotKickoffContext,
  type NativeChatBotKickoffView
} from './native-chat-bot-kickoff-view'
import '../bots/NewBotDialog'
import { NativeChatBotCreateOfferCard } from './NativeChatBotCreateOfferCard'

const catalog = vi.hoisted(() => {
  type CatalogBot = {
    hostId: string
    id: string
    name: string
    agent: string
    offerAnswers?: BotOfferAnswer[]
    shareViewer?: Bot['shareViewer']
  }
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of listeners) {
      listener()
    }
  }
  const state: {
    source: CatalogBot
    localCollision: CatalogBot
    open: ReturnType<typeof vi.fn<(_ref: unknown, _options?: unknown) => Promise<boolean>>>
    create: ReturnType<typeof vi.fn<(_hostId: unknown, _params: unknown) => Promise<CatalogBot>>>
    refresh: ReturnType<typeof vi.fn<() => Promise<undefined>>>
    updates: BotOfferAnswerUpdate[]
    subscribe: (listener: () => void) => () => void
    setSource: (next: CatalogBot) => void
    notify: () => void
  } = {
    source: { hostId: 'local', id: 'source', name: 'Atlas', agent: 'claude' },
    localCollision: {
      hostId: 'local',
      id: 'created',
      name: 'Ledger',
      agent: 'claude'
    },
    open: vi.fn(async (_ref: unknown, _options?: unknown) => true),
    create: vi.fn(async (_hostId: unknown, _params: unknown) => state.localCollision),
    refresh: vi.fn(async () => undefined),
    updates: [],
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setSource: (next: CatalogBot) => {
      state.source = next
      notify()
    },
    notify
  }
  return state
})
vi.mock('@/lib/bot-catalog', () => ({
  useBots: () => {
    const source = useSyncExternalStore(catalog.subscribe, () => catalog.source)
    return [source, catalog.localCollision]
  },
  useCardBot: () => {
    const bot = useSyncExternalStore(catalog.subscribe, () => catalog.source)
    return { bot, ref: { hostId: bot.hostId, id: bot.id } }
  },
  useHostBots: () => [],
  readHostBots: (hostId: string) =>
    hostId === 'runtime:studio' ? [{ ...catalog.localCollision, hostId }] : [],
  refreshBotHost: catalog.refresh,
  createBot: catalog.create,
  openBotHomeTabById: catalog.open,
  openBotHomeTab: catalog.open,
  updateBot: async (_ref: unknown, updates: { offerAnswer?: BotOfferAnswerUpdate }) => {
    if (updates.offerAnswer) {
      catalog.updates.push(updates.offerAnswer)
      catalog.setSource({
        ...catalog.source,
        offerAnswers: withBotOfferAnswer(catalog.source.offerAnswers, updates.offerAnswer)
      })
    }
    return catalog.source
  }
}))

function settledBotAgentMenu(hostId: ExecutionHostId): BotAgentMenu {
  return {
    choices: ['claude', 'codex', 'antigravity'],
    defaultAgent: 'antigravity',
    model: {
      state: 'settled',
      rows: [
        { kind: 'chat', agent: 'claude', executionHostId: hostId },
        { kind: 'chat', agent: 'codex', executionHostId: hostId },
        { kind: 'chat', agent: 'antigravity', executionHostId: hostId }
      ],
      detection: {
        detectedIds: ['claude', 'codex', 'antigravity'],
        isLoading: false,
        detectionFailed: false,
        isRefreshing: false,
        needsServerUpdate: false,
        refresh: async () => ['claude', 'codex', 'antigravity']
      },
      defaultTuiAgent: 'antigravity',
      pickerContext: {
        key: `bot:${hostId}`,
        executionHostId: hostId,
        workspace: { kind: 'folder', executionHostId: hostId },
        settings: useAppStore.getState().settings
      }
    }
  }
}

vi.mock('../bots/use-bot-agent-choices', () => ({
  useNewBotAgentMenu: (hostId: ExecutionHostId) => settledBotAgentMenu(hostId)
}))

const localInstallationId = 'a1111111-b111-4111-8111-111111111111'
const installationId = 'a2222222-b222-4222-8222-222222222222'
const key = { botId: 'source', offerId: 'offer' }
const offer: BotCreateOfferRecord = {
  ...key,
  offeredAt: 1,
  proposal: {
    name: 'Ledger',
    purpose: 'Reconcile the fixtures.',
    agent: 'claude',
    destination: { version: 1, installationId, label: 'Studio server' }
  }
}
const reservation = {
  offer: key,
  sourceInstallationId: localInstallationId,
  destinationInstallationId: installationId,
  attemptId: 'a3333333-b333-4333-8333-333333333333',
  digest: '0'.repeat(64)
}
const receipt = {
  reservation,
  result: { state: 'created', botId: 'created' }
} satisfies BotOfferSourceState
const environment = {
  id: 'studio',
  name: 'Studio server',
  createdAt: 1,
  updatedAt: 1,
  lastUsedAt: null,
  runtimeId: 'studio-runtime',
  endpoints: [],
  preferredEndpointId: 'studio'
}
const originalApi: unknown = window.api
const originalStore = useAppStore.getState()
let calls: { host: string; method: string; params: unknown }[]
let sourceState: BotOfferSourceState | null
let beforeCreate: Promise<void>

function setHost(mode: 'ready' | 'offline' | 'older' | 'replaced') {
  const status = createCompatibleRuntimeStatusResponse(environment.runtimeId).result
  status.hostDescriptor = {
    installationId: mode === 'replaced' ? localInstallationId : installationId
  }
  status.capabilities = [
    ...(status.capabilities ?? []),
    BOTS_CREATE_RUNTIME_CAPABILITY,
    BOTS_OFFER_ANSWER_RUNTIME_CAPABILITY,
    BOTS_REMOTE_OFFER_ACCEPT_RUNTIME_CAPABILITY
  ].filter(
    (capability) => mode !== 'older' || capability !== BOTS_REMOTE_OFFER_ACCEPT_RUNTIME_CAPABILITY
  )
  useAppStore.setState({
    runtimeEnvironments: [environment],
    runtimeStatusByEnvironmentId: new Map([
      [environment.id, { status: mode === 'offline' ? null : status, checkedAt: 1 }]
    ])
  })
  replaceRuntimeEnvironmentRevisions([environment])
  return status
}

beforeEach(() => {
  const status = setHost('ready')
  calls = []
  sourceState = null
  beforeCreate = Promise.resolve()
  const answer = async (host: string, { method, params }: { method: string; params?: unknown }) => {
    calls.push({ host, method, params })
    let result: unknown
    switch (`${host}:${method}`) {
      case 'local:status.get':
        result = { hostDescriptor: { installationId: localInstallationId } }
        break
      case 'studio:status.get':
        result = status
        break
      case 'studio:agentSession.agents':
        result = { agents: [] }
        break
      case 'studio:bots.agentChoices':
        result = {
          agents: ['claude'],
          offer: { botsEnabled: true, accountReady: true, nameTaken: false }
        }
        break
      case 'local:bots.offer.reservation':
        result = sourceState
        break
      case 'local:bots.offer.reserve':
        sourceState = { reservation }
        result = sourceState
        break
      case 'studio:bots.offer.create':
        await beforeCreate
        result = receipt
        break
      case 'studio:bots.offer.lookup':
        result = receipt
        break
      case 'local:bots.offer.settle':
        sourceState = receipt
        result = sourceState
        break
      case 'local:bots.offer.answer':
        result = { sent: true }
        break
      default:
        throw new Error(`Unexpected call ${host}:${method}`)
    }
    return { id: method, ok: true, result, _meta: { runtimeId: environment.runtimeId } }
  }
  Reflect.set(window, 'api', {
    runtime: { call: (request: { method: string; params: unknown }) => answer('local', request) },
    runtimeEnvironments: {
      call: (request: { method: string; params: unknown }) => answer('studio', request)
    }
  })
})

afterEach(() => {
  cleanup()
  Reflect.set(window, 'api', originalApi)
  useAppStore.setState(originalStore)
  replaceRuntimeEnvironmentRevisions([])
  clearRuntimeCompatibilityCache()
  catalog.open.mockClear()
  catalog.create.mockClear()
  catalog.updates.length = 0
  catalog.setSource({ hostId: 'local', id: 'source', name: 'Atlas', agent: 'claude' })
})

function kickoffContext(sessionId: string): NativeChatBotKickoffView {
  return {
    live: false,
    bot: null,
    sessionId,
    firstScreen: null,
    firstKickoffId: null,
    send: async () => true,
    sendBlockedReason: () => undefined
  }
}

function card(input?: BotCreateOfferRecord | string) {
  const record = typeof input === 'object' ? input : offer
  const sessionId = typeof input === 'string' ? input : undefined
  const content = (
    <TooltipProvider>
      <NativeChatBotCreateOfferCard offer={record} messageId="card" fallback="A bot offer" />
    </TooltipProvider>
  )
  const kickoff = sessionId ? kickoffContext(sessionId) : null
  return render(
    kickoff ? (
      <NativeChatBotKickoffContext.Provider value={kickoff}>
        {content}
      </NativeChatBotKickoffContext.Provider>
    ) : (
      content
    )
  )
}

it('keeps the full purpose readable on a local offer without any details', () => {
  const purpose = 'Reconciles expenses against receipts and reviews mismatches at month end.'
  const { container } = card({ ...offer, proposal: { name: 'Finch', purpose } })
  expect(screen.getByText(purpose)).toBeTruthy()
  expect(screen.queryByText(/^Runs on/)).toBeNull()
  expect(container.querySelector('[aria-expanded], dl')).toBeNull()
})

it('only shows a detailed offer’s facts while Details is expanded', async () => {
  const user = userEvent.setup()
  const watches = 'Receipts in the Finance inbox'
  card({ ...offer, proposal: { ...offer.proposal, watches } })
  const details = screen.getByRole('button', { name: 'Details of Ledger' })
  expect(details.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByText(watches)).toBeNull()
  await user.click(details)
  expect(details.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByText(watches)).toBeTruthy()
  await user.click(details)
  expect(details.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByText(watches)).toBeNull()
})

it('opens the prefilled edit dialog from the header pencil by keyboard', async () => {
  const user = userEvent.setup()
  card()
  const edit = screen.getByRole('button', { name: 'Edit' })
  expect(edit.textContent).toBe('')
  expect(screen.getByText('New bot').parentElement?.contains(edit)).toBe(true)
  await user.tab()
  expect(document.activeElement).toBe(edit)
  await user.keyboard('{Enter}')
  expect(await screen.findByRole('dialog', { name: 'New bot' })).toBeTruthy()
  expect(screen.getByDisplayValue('Ledger')).toBeTruthy()
})

it('does not create an offer when Edit wins the same-frame race', async () => {
  card()
  const edit = screen.getByRole<HTMLButtonElement>('button', { name: 'Edit' })
  const create = screen.getByRole<HTMLButtonElement>('button', { name: 'Create bot' })
  await waitFor(() => expect(create.disabled).toBe(false))
  await act(async () => {
    edit.click()
    create.click()
  })
  await screen.findByRole('dialog', { name: 'New bot' })
  expect(calls.some(({ method }) => method === 'bots.offer.reserve')).toBe(false)
})

it('keeps Edit and Create from racing, and reopens by the destination receipt even with a local ID and name collision', async () => {
  const createWait = Promise.withResolvers<void>()
  beforeCreate = createWait.promise
  const first = card()
  const create = screen.getByRole<HTMLButtonElement>('button', { name: 'Create bot' })
  await waitFor(() => expect(create.disabled).toBe(false))
  expect(screen.queryByRole('button', { name: 'Details of Ledger' })).toBeNull()
  act(() => {
    create.click()
    create.click()
    screen.getByRole('button', { name: 'Edit' }).click()
  })
  await waitFor(() => expect(calls.some(({ method }) => method === 'bots.offer.create')).toBe(true))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(calls.filter(({ method }) => method === 'bots.offer.reserve')).toHaveLength(1)
  createWait.resolve()
  expect((await screen.findByRole('button', { name: 'Open Ledger' })).textContent).toBe('Open')
  expect(screen.getByText('Created')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  first.unmount()
  card()
  fireEvent.click(await screen.findByRole('button', { name: 'Open Ledger' }))
  await waitFor(() => expect(catalog.open).toHaveBeenCalled())
  expect(catalog.open.mock.calls[0]?.[0]).toMatchObject({ hostId: 'runtime:studio', id: 'created' })
  expect(catalog.open.mock.calls[0]?.[1]).toMatchObject({
    rpc: { expectedEnvironmentRuntimeId: environment.runtimeId }
  })
  expect(
    calls
      .filter(
        ({ method }) => method.startsWith('bots.offer.') && method !== 'bots.offer.reservation'
      )
      .map(({ host, method }) => [host, method])
  ).toEqual([
    ['local', 'bots.offer.reserve'],
    ['studio', 'bots.offer.create'],
    ['local', 'bots.offer.settle']
  ])
  expect(
    calls
      .filter(({ method }) => method === 'bots.agentChoices')
      .every(({ host }) => host === 'studio')
  ).toBe(true)
})

it.each(['offline', 'older', 'replaced'] as const)(
  'refuses an %s target before any write',
  async (mode) => {
    setHost(mode)
    card()
    await waitFor(() =>
      expect(calls.some(({ method }) => method === 'bots.offer.reservation')).toBe(true)
    )
    const create = screen.getByRole<HTMLButtonElement>('button', { name: 'Create bot' })
    expect(create.disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Edit' }).disabled).toBe(false)
    fireEvent.click(create)
    expect(
      calls.some(
        ({ method }) => method.startsWith('bots.create') || method === 'bots.offer.reserve'
      )
    ).toBe(false)
  }
)

it('settles a reservation left pending from the destination receipt instead of creating again', async () => {
  sourceState = { reservation }
  card()
  fireEvent.click(await screen.findByRole('button', { name: 'Check creation' }))
  await screen.findByRole('button', { name: 'Open Ledger' })
  expect(
    calls
      .filter(
        ({ method }) => method.startsWith('bots.offer.') && method !== 'bots.offer.reservation'
      )
      .map(({ host, method }) => [host, method])
  ).toEqual([
    ['studio', 'bots.offer.lookup'],
    ['local', 'bots.offer.settle']
  ])
  expect(
    calls.some(({ method }) => method === 'bots.offer.create' || method === 'bots.create')
  ).toBe(false)
})

it('shows the owner Create bot and Edit without Not now', async () => {
  card('owner-home')
  const create = screen.getByRole<HTMLButtonElement>('button', { name: 'Create bot' })
  await waitFor(() => expect(create.disabled).toBe(false))
  expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull()
})

it('shows a teammate only Not now, hides create actions, and records their decline', async () => {
  catalog.setSource({
    hostId: 'local',
    id: 'source',
    name: 'Atlas',
    agent: 'claude',
    shareViewer: { accountId: 'acct-mate', ownerName: 'Sam', teammates: [] }
  })
  card('mate-home')

  const decline = screen.getByRole('button', { name: 'Not now' })
  expect(screen.queryByRole('button', { name: 'Create bot' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Rename' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Check creation' })).toBeNull()
  expect(
    calls.some(
      ({ method }) => method === 'bots.offer.reservation' || method === 'bots.agentChoices'
    )
  ).toBe(false)

  fireEvent.click(decline)

  await waitFor(() => expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull())
  expect(catalog.updates).toEqual([{ cardId: 'card', dismissed: true, claim: true }])
  expect(calls.filter(({ method }) => method === 'bots.offer.answer')).toEqual([
    {
      host: 'local',
      method: 'bots.offer.answer',
      params: { botId: 'source', sessionId: 'mate-home', text: 'Dismiss' }
    }
  ])
})

it('prefills Edit with the proposer agent when a local offer omits --agent and keeps edits across re-renders', async () => {
  const localOffer: BotCreateOfferRecord = {
    botId: 'source',
    offerId: 'offer-local-default-agent',
    offeredAt: 1,
    proposal: { name: 'Finch', purpose: 'Tracks weekly releases.' }
  }
  card(localOffer)

  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  const dialog = await screen.findByRole('dialog', { name: 'New bot' })
  const trigger = dialog.querySelector<HTMLButtonElement>('[data-agent-launch-picker-trigger]')
  expect(trigger?.textContent).toContain('Claude')
  expect(trigger?.textContent).not.toContain('Chat default')
  expect(screen.queryByText(/Atlas asked for/)).toBeNull()

  const nameInput = screen.getByLabelText<HTMLInputElement>('Name')
  fireEvent.change(nameInput, { target: { value: 'Finch Edited' } })
  // Unrelated proposer catalog update while Edit is open must not reset in-progress edits.
  act(() => {
    catalog.setSource({
      ...catalog.source,
      offerAnswers: [{ cardId: 'other-card', dismissed: true }]
    })
  })
  expect(nameInput.value).toBe('Finch Edited')
  expect(trigger?.textContent).toContain('Claude')

  fireEvent.click(screen.getByRole('button', { name: /^Create/ }))
  await waitFor(() => expect(catalog.create).toHaveBeenCalledTimes(1))
  expect(catalog.create).toHaveBeenCalledWith(
    LOCAL_EXECUTION_HOST_ID,
    expect.objectContaining({ name: 'Finch Edited', agent: 'claude' })
  )
})

it('preserves proposal.launch on a local offer omitting --agent in both direct Create and Edit', async () => {
  const launch = { model: 'claude-sonnet-4-6', options: { effort: 'high' } }
  const localLaunchOffer: BotCreateOfferRecord = {
    botId: 'source',
    offerId: 'offer-local-launch',
    offeredAt: 1,
    proposal: { name: 'Finch', purpose: 'Tracks weekly releases.', launch }
  }
  const first = card(localLaunchOffer)
  fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))
  await waitFor(() => expect(catalog.create).toHaveBeenCalledTimes(1))
  expect(catalog.create).toHaveBeenCalledWith(
    LOCAL_EXECUTION_HOST_ID,
    expect.objectContaining({ name: 'Finch', agent: 'claude', launch })
  )

  catalog.create.mockClear()
  first.unmount()
  card(localLaunchOffer)
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  await screen.findByRole('dialog', { name: 'New bot' })
  fireEvent.click(screen.getByRole('button', { name: /^Create/ }))
  await waitFor(() => expect(catalog.create).toHaveBeenCalledTimes(1))
  expect(catalog.create).toHaveBeenCalledWith(
    LOCAL_EXECUTION_HOST_ID,
    expect.objectContaining({ name: 'Finch', agent: 'claude', launch })
  )
})

it('respects switching to Chat default or another agent in Edit and keeps the pick across re-renders', async () => {
  const localOffer: BotCreateOfferRecord = {
    botId: 'source',
    offerId: 'offer-local-override',
    offeredAt: 1,
    proposal: { name: 'Finch', purpose: 'Tracks weekly releases.' }
  }
  const first = card(localOffer)
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  let dialog = await screen.findByRole('dialog', { name: 'New bot' })
  let trigger = dialog.querySelector<HTMLButtonElement>('[data-agent-launch-picker-trigger]')
  expect(trigger?.textContent).toContain('Claude')

  fireEvent.pointerDown(trigger!, { button: 0, ctrlKey: false })
  fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Chat default' }))
  expect(trigger?.textContent).toContain('Chat default')
  act(() => {
    catalog.setSource({
      ...catalog.source,
      offerAnswers: [{ cardId: 'other-card', dismissed: true }]
    })
  })
  expect(trigger?.textContent).toContain('Chat default')

  fireEvent.click(screen.getByRole('button', { name: /^Create/ }))
  await waitFor(() => expect(catalog.create).toHaveBeenCalledTimes(1))
  expect(catalog.create).toHaveBeenCalledWith(
    LOCAL_EXECUTION_HOST_ID,
    expect.objectContaining({ agent: 'antigravity' })
  )

  catalog.create.mockClear()
  first.unmount()
  card(localOffer)
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  dialog = await screen.findByRole('dialog', { name: 'New bot' })
  trigger = dialog.querySelector<HTMLButtonElement>('[data-agent-launch-picker-trigger]')
  fireEvent.pointerDown(trigger!, { button: 0, ctrlKey: false })
  const codexTab = await screen.findByRole('tab', { name: 'Codex' })
  fireEvent.click(codexTab)
  fireEvent.keyDown(codexTab, { key: 'Escape' })
  expect(trigger?.textContent).toContain('Codex')
  fireEvent.click(screen.getByRole('button', { name: /^Create/ }))
  await waitFor(() => expect(catalog.create).toHaveBeenCalledTimes(1))
  expect(catalog.create).toHaveBeenCalledWith(
    LOCAL_EXECUTION_HOST_ID,
    expect.objectContaining({ agent: 'codex' })
  )
})

it('preserves explicit --agent with launch and falls back to Chat default when proposer agent is unknown', async () => {
  const launch = { model: 'gpt-5.6-sol', options: { effort: 'medium' } }
  const explicitOffer: BotCreateOfferRecord = {
    botId: 'source',
    offerId: 'offer-local-explicit',
    offeredAt: 1,
    proposal: { name: 'Finch', purpose: 'Tracks weekly releases.', agent: 'codex', launch }
  }
  const first = card(explicitOffer)
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  let dialog = await screen.findByRole('dialog', { name: 'New bot' })
  let trigger = dialog.querySelector<HTMLButtonElement>('[data-agent-launch-picker-trigger]')
  expect(trigger?.textContent).toContain('Codex')
  expect(screen.getByText('Atlas asked for Codex.')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /^Create/ }))
  await waitFor(() => expect(catalog.create).toHaveBeenCalledTimes(1))
  expect(catalog.create).toHaveBeenCalledWith(
    LOCAL_EXECUTION_HOST_ID,
    expect.objectContaining({ agent: 'codex', launch })
  )

  catalog.create.mockClear()
  first.unmount()
  catalog.setSource({ hostId: 'local', id: 'source', name: 'Atlas', agent: 'future-agent' })
  card({
    botId: 'source',
    offerId: 'offer-unknown-proposer-agent',
    offeredAt: 1,
    proposal: { name: 'Finch', purpose: 'Tracks weekly releases.' }
  })
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  dialog = await screen.findByRole('dialog', { name: 'New bot' })
  trigger = dialog.querySelector<HTMLButtonElement>('[data-agent-launch-picker-trigger]')
  expect(trigger?.textContent).toContain('Chat default')
})
