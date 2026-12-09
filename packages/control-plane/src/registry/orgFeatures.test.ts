import { describe, expect, it, vi } from 'vitest'
import type { BotRecord } from '../persistence/ports.js'
import { orgFeatures, settleOrgFeatures, settleOrgSso, type OrgFeatureSettleDeps } from './orgFeatures.js'

const listed = (features: readonly string[] | null) => orgFeatures({ features: async () => features })

function deps(features: readonly string[] | null, memberSource: 'invite' | 'domain' = 'domain') {
  const calls: unknown[][] = []
  const settle: OrgFeatureSettleDeps = {
    features: listed(features),
    bots: {
      listForOrg: async () =>
        [
          { id: 'bot-http', transport: 'http' },
          { id: 'bot-socket', transport: 'socket' }
        ] as BotRecord[]
    },
    syncBot: vi.fn(async (botId: string) => void calls.push(['syncBot', botId])),
    ssoDomains: {
      memberSource: async () => memberSource,
      setMemberSource: vi.fn(async (...args: unknown[]) => void calls.push(['setMemberSource', ...args])) as never
    },
    ssoConnections: {
      deactivate: vi.fn(async (...args: unknown[]) => void calls.push(['deactivate', ...args])) as never
    }
  }
  return { settle, calls }
}

describe('organization features', () => {
  it('leaves every feature available without a policy list, and otherwise only the listed ones', async () => {
    expect(await orgFeatures().has('org-1', 'email')).toBe(true)
    expect(await listed(null).has('org-1', 'organizationSso')).toBe(true)
    expect(await listed([]).has('org-1', 'email')).toBe(false)
    expect(await listed(['email']).has('org-1', 'email')).toBe(true)
    expect(await listed(['email']).has('org-1', 'organizationSso')).toBe(false)
  })

  it('deactivates single sign-on and stops domain joins when the plan drops it, as the deployment', async () => {
    const { settle, calls } = deps(['email'])
    await settleOrgSso(settle, 'org-1')
    expect(calls).toEqual([
      ['deactivate', 'org-1', null],
      ['setMemberSource', 'org-1', 'invite', null]
    ])
  })

  it('leaves single sign-on alone while the plan includes it, and an invite-only org’s member source alone', async () => {
    const kept = deps(['organizationSso'])
    await settleOrgSso(kept.settle, 'org-1')
    expect(kept.calls).toEqual([])
    const invite = deps([], 'invite')
    await settleOrgSso(invite.settle, 'org-1')
    expect(invite.calls).toEqual([['deactivate', 'org-1', null]])
  })

  it('re-syncs the organization’s HTTP bots after settling, so their platforms re-read the plan', async () => {
    const { settle, calls } = deps(['organizationSso'])
    await settleOrgFeatures(settle, 'org-1')
    expect(calls).toEqual([['syncBot', 'bot-http']])
  })
})
