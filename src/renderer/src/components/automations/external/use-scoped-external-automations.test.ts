// @vitest-environment happy-dom
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EXTERNAL_AUTOMATION_SCOPE_CODES,
  ExternalAutomationScopeError
} from '../../../../../shared/automations/external/external-automation-scope'
import type { AutomationOwnerRef } from '../../../../../shared/automations/ownership/automation-owner-ref'
import type { AutomationHostCatalogEntry } from '../hosts/automation-host-catalog-types'
import { externalAutomationScopeKey } from './external-automation-scope-keys'
import { useScopedExternalAutomations } from './use-scoped-external-automations'

const owner: AutomationOwnerRef = { authority: { kind: 'desktop' }, selector: { kind: 'self' } }
const entries = [
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a partial catalog entry; the hook reads only owner, kind and label to build scopes.
  {
    owner,
    stableRef: { authority: { kind: 'desktop' }, selector: { kind: 'self' } },
    kind: 'self',
    label: 'This computer'
  } as AutomationHostCatalogEntry
]
const scopeKey = externalAutomationScopeKey({ owner, provider: 'openclaw' })

type Entry = { manager: null; error: string | null; updatedAt: number }

// Main's manager cache in miniature: a plain read replays the cached answer, `refresh` probes again.
let cached: Entry | null
let probe: () => Promise<Entry>

beforeEach(() => {
  cached = null
  probe = async () => ({ manager: null, error: 'openclaw exited with code 1', updatedAt: 1 })
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      automations: {
        retainExternalScopes: async () => undefined,
        listExternalManagerForOwner: async (request: { refresh?: boolean }) => {
          if (cached && !request.refresh) {
            return cached
          }
          const next = await probe()
          cached = next
          return next
        }
      }
    }
  })
})

const recovered = async (): Promise<Entry> => ({ manager: null, error: null, updatedAt: 2 })

describe('useScopedExternalAutomations retry', () => {
  it('probes a failed scope afresh instead of replaying the cached failure', async () => {
    const { result } = renderHook(() => useScopedExternalAutomations({ scopeEntries: entries }))
    await act(() => result.current.reload())
    expect(result.current.failures).toHaveLength(1)

    probe = recovered
    await act(() => result.current.reload())
    expect(result.current.failures).toHaveLength(1)

    await act(() => result.current.reload({ refreshScopeKeys: [scopeKey] }))
    expect(result.current.failures).toHaveLength(0)
  })

  it('skips probing and retaining a managed SSH target and clears scope-denied pre-hydration probes', async () => {
    const managedOwner: AutomationOwnerRef = {
      authority: { kind: 'desktop' },
      selector: { kind: 'ssh', targetId: 'managed-box', targetGeneration: 1 }
    }
    const retainExternalScopes = vi.fn(async () => undefined)
    const listExternalManagerForOwner = vi.fn(
      async (request: { owner: AutomationOwnerRef; refresh?: boolean }) => {
        if (request.owner.selector.kind === 'ssh') {
          throw new ExternalAutomationScopeError(EXTERNAL_AUTOMATION_SCOPE_CODES.targetHidden)
        }
        return { manager: null, error: null, updatedAt: 1 }
      }
    )
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        automations: {
          retainExternalScopes,
          listExternalManagerForOwner
        }
      }
    })

    // Before runtime catalog settles, entry lacks servedBy; main's targetHidden denial must not surface as a failure.
    const unhydratedManaged: AutomationHostCatalogEntry = {
      owner: managedOwner,
      stableRef: {
        authority: { kind: 'desktop' },
        selector: { kind: 'ssh', targetId: 'managed-box' }
      },
      stableKey: 'host:desktop:ssh:managed-box',
      kind: 'ssh',
      label: 'managed-box',
      authorityLabel: 'This computer',
      catalogState: 'authoritative',
      authorityHealth: 'fresh',
      executionHealth: 'connected',
      querySupport: 'scoped'
    }
    const hydratedManaged: AutomationHostCatalogEntry = {
      ...unhydratedManaged,
      servedBy: 'host:runtime:env-1:self'
    }

    const { result, rerender } = renderHook(
      ({ scopeEntries }: { scopeEntries: readonly AutomationHostCatalogEntry[] }) =>
        useScopedExternalAutomations({ scopeEntries }),
      { initialProps: { scopeEntries: [...entries, unhydratedManaged] } }
    )
    await act(() => result.current.reload())
    expect(result.current.failures).toEqual([])

    listExternalManagerForOwner.mockClear()
    retainExternalScopes.mockClear()

    // Once servedBy arrives, the managed SSH target is excluded from both probes and retention.
    await act(async () => {
      rerender({ scopeEntries: [...entries, hydratedManaged] })
    })

    expect(retainExternalScopes).toHaveBeenLastCalledWith({ owners: [owner] })
    expect(listExternalManagerForOwner).toHaveBeenCalledTimes(1)
    expect(listExternalManagerForOwner).toHaveBeenCalledWith({
      owner,
      provider: 'openclaw'
    })
    expect(result.current.failures).toEqual([])
  })
})
