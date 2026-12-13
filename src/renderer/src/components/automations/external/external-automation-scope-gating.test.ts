import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EXTERNAL_AUTOMATION_SCOPE_CODES,
  ExternalAutomationScopeError
} from '../../../../../shared/automations/external/external-automation-scope'
import type { AutomationHostCatalogEntry } from '../hosts/automation-host-catalog-types'
import {
  externalAutomationScopes,
  listScopedExternalAutomationManagers
} from './external-automation-scope-client'
import {
  externalAutomationProbeOwners,
  resolveExternalAutomationScopeGate
} from './external-automation-scope-gating'

function desktopSelfEntry(): AutomationHostCatalogEntry {
  const authority = { kind: 'desktop' } as const
  const selector = { kind: 'self' } as const
  return {
    kind: 'self',
    stableRef: { authority, selector },
    owner: { authority, selector },
    stableKey: 'host:desktop:self',
    label: 'This computer',
    authorityLabel: 'This computer',
    catalogState: 'authoritative',
    authorityHealth: 'fresh',
    executionHealth: 'connected',
    querySupport: 'scoped'
  }
}

function desktopSshEntry(
  targetId: string,
  extra: Partial<AutomationHostCatalogEntry> = {}
): AutomationHostCatalogEntry {
  const authority = { kind: 'desktop' } as const
  const selector = { kind: 'ssh', targetId } as const
  return {
    kind: 'ssh',
    stableRef: { authority, selector },
    owner: { authority, selector: { ...selector, targetGeneration: 1 } },
    stableKey: `host:desktop:ssh:${targetId}`,
    label: targetId,
    authorityLabel: 'This computer',
    catalogState: 'authoritative',
    authorityHealth: 'fresh',
    executionHealth: 'connected',
    querySupport: 'scoped',
    ...extra
  }
}

function runtimeSelfEntry(environmentId: string): AutomationHostCatalogEntry {
  const authority = { kind: 'runtime', environmentId } as const
  const selector = { kind: 'self' } as const
  return {
    kind: 'self',
    stableRef: { authority, selector },
    owner: { authority: { kind: 'runtime', environmentId, pairingRevision: 1 }, selector },
    stableKey: `host:runtime:${environmentId}:self`,
    label: environmentId,
    authorityLabel: environmentId,
    catalogState: 'authoritative',
    authorityHealth: 'fresh',
    executionHealth: 'connected',
    querySupport: 'scoped'
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('external automation scope gating', () => {
  it('skips managed desktop SSH targets when gating, probing, and retaining external managers', () => {
    const local = desktopSelfEntry()
    const managedConnected = desktopSshEntry('managed-online', {
      servedBy: 'host:runtime:env-1:self'
    })
    const managedUnavailable = desktopSshEntry('managed-offline', {
      servedBy: 'host:runtime:env-2:self',
      executionHealth: 'unavailable'
    })
    const plainSsh = desktopSshEntry('plain-ssh')
    const runtime = runtimeSelfEntry('env-1')
    const entries = [local, managedConnected, managedUnavailable, plainSsh, runtime]

    expect(resolveExternalAutomationScopeGate(managedConnected)).toEqual({
      status: 'not-listed',
      probeOwner: null,
      code: EXTERNAL_AUTOMATION_SCOPE_CODES.targetHidden
    })
    expect(resolveExternalAutomationScopeGate(managedUnavailable)).toEqual({
      status: 'not-listed',
      probeOwner: null,
      code: EXTERNAL_AUTOMATION_SCOPE_CODES.targetHidden
    })
    expect(resolveExternalAutomationScopeGate(plainSsh)).toEqual({
      status: 'listed',
      probeOwner: plainSsh.owner,
      code: null
    })
    expect(externalAutomationProbeOwners(entries)).toEqual([local.owner, plainSsh.owner])
    expect(externalAutomationScopes(entries)).toEqual([
      { owner: local.owner, provider: 'openclaw' },
      { owner: plainSsh.owner, provider: 'openclaw' }
    ])
  })

  it('ignores main-process scope denials instead of reporting them as unchecked host failures, while preserving genuine probe errors', async () => {
    const hiddenSsh = desktopSshEntry('provisioning-ssh')
    const failingSsh = desktopSshEntry('flaky-ssh')
    const scopes = [
      { owner: hiddenSsh.owner!, provider: 'openclaw' as const },
      { owner: failingSsh.owner!, provider: 'openclaw' as const }
    ]

    const listExternalManagerForOwner = vi.fn(
      async (request: { owner: { selector: { kind: string; targetId?: string } } }) => {
        if (
          request.owner.selector.kind === 'ssh' &&
          request.owner.selector.targetId === 'provisioning-ssh'
        ) {
          const inner = new ExternalAutomationScopeError(
            EXTERNAL_AUTOMATION_SCOPE_CODES.targetHidden
          )
          throw new Error(
            `Error invoking remote method 'automations:listExternalManagerForOwner': ${inner.name}: ${inner.message}`
          )
        }
        throw new Error(
          'Remote connection dropped. Click Reconnect on the SSH target before retrying.'
        )
      }
    )
    vi.stubGlobal('window', {
      api: { automations: { listExternalManagerForOwner } }
    })

    const result = await listScopedExternalAutomationManagers(scopes)

    expect(result.managers).toEqual([])
    expect(result.failures).toEqual([
      {
        scope: scopes[1],
        message: 'Remote connection dropped. Click Reconnect on the SSH target before retrying.'
      }
    ])
  })
})
