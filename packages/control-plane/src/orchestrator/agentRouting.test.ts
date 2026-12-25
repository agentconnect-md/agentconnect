import { describe, expect, it } from 'vitest'
import { FakeClock } from '../../test/fakes/fake-clock.js'
import { AgentId, BotId, OrgId } from '../domain/ids.js'
import type { AgentRecord, IntegrationRecord } from '../persistence/ports.js'
import { AgentRoutingConverger, convergeAgentRouting, type RoutingProjections } from './agentRouting.js'

const ORG_A = OrgId('org-a')
const ORG_B = OrgId('org-b')

/** Each agent's org and the bots it is installed on; a bot named `socket-*` is not HTTP. */
type Fleet = Record<string, { orgId: OrgId; botIds?: string[] }>

function setup(fleet: Fleet, overrides: Partial<RoutingProjections> = {}) {
  const calls: string[] = []
  const warnings: Array<Record<string, unknown>> = []
  const clock = new FakeClock()
  const failingLookups = new Set<string>()
  const converger = new AgentRoutingConverger({
    httpBot: { syncBot: async (botId) => void calls.push(`bot:${botId}`) },
    hooks: { rebroadcastForAgent: async (agentId) => void calls.push(`hooks:${agentId}`) },
    collabRoutes: { broadcast: async (orgIds) => void calls.push(`collab:${orgIds.join('+')}`) },
    ...overrides,
    agents: {
      listByIds: async (ids) => ids.flatMap((id) => (fleet[id] ? [{ id, orgId: fleet[id].orgId } as AgentRecord] : []))
    },
    integrations: {
      listForAgent: async (agentId) => {
        if (failingLookups.has(agentId)) throw new Error('lookup failed')
        return (fleet[agentId]!.botIds ?? []).map((botId) => ({ botId: BotId(botId) }) as IntegrationRecord)
      }
    },
    bots: { getUnscoped: async (botId) => ({ transport: botId.startsWith('socket-') ? 'socket' : 'http' }) },
    clock,
    delayMs: 250,
    log: { warn: (obj) => void warnings.push(obj as Record<string, unknown>) }
  })
  return { converger, calls, warnings, clock, failingLookups }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => (resolve = done))
  return { promise, resolve }
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('AgentRoutingConverger', () => {
  it('syncs every distinct HTTP bot of the batch before any hook rule or the snapshot', async () => {
    const t = setup({
      a1: { orgId: ORG_A, botIds: ['shared', 'socket-1'] },
      a2: { orgId: ORG_A, botIds: ['shared', 'own'] },
      a3: { orgId: ORG_A }
    })

    await t.converger.converge(['a1', 'a2', 'a3'])

    expect(t.calls.slice(0, 2)).toEqual(['bot:shared', 'bot:own'])
    expect(t.calls.slice(2).sort()).toEqual(['collab:org-a', 'hooks:a1', 'hooks:a2', 'hooks:a3'])
  })

  it('pushes one collaboration snapshot for a whole takeover, naming every org in it', async () => {
    const agents = Array.from({ length: 330 }, (_, i) => `a${i}`)
    const t = setup(Object.fromEntries(agents.map((id, i) => [id, { orgId: i % 2 ? ORG_B : ORG_A }])))

    await t.converger.converge(agents)

    expect(t.calls.filter((call) => call.startsWith('collab:'))).toEqual(['collab:org-a+org-b'])
    expect(t.calls.filter((call) => call.startsWith('hooks:'))).toHaveLength(agents.length)
  })

  it('pushes the snapshot while a hook rule still waits on its daemon', async () => {
    const hook = deferred()
    const calls: string[] = []
    const t = setup(
      { a1: { orgId: ORG_A } },
      {
        hooks: { rebroadcastForAgent: () => hook.promise },
        collabRoutes: { broadcast: async () => void calls.push('collab') }
      }
    )

    const batch = t.converger.converge(['a1'])
    await settle()
    expect(calls).toEqual(['collab'])

    hook.resolve()
    await batch
  })

  it('logs each failed push and still runs all the others', async () => {
    const calls: string[] = []
    const t = setup(
      { a1: { orgId: ORG_A, botIds: ['b1'] }, a2: { orgId: ORG_B, botIds: ['b2'] }, a3: { orgId: ORG_A } },
      {
        httpBot: {
          syncBot: async (botId) => {
            calls.push(`bot:${botId}`)
            if (botId === 'b1') throw new Error('sync failed')
          }
        },
        hooks: {
          rebroadcastForAgent: async (agentId) => {
            calls.push(`hooks:${agentId}`)
            if (agentId === 'a1') throw new Error('rebroadcast failed')
          }
        },
        collabRoutes: {
          broadcast: async () => {
            calls.push('collab')
            throw new Error('broadcast failed')
          }
        }
      }
    )

    await t.converger.converge(['a1', 'a2', 'a3'])

    expect([...calls].sort()).toEqual(['bot:b1', 'bot:b2', 'collab', 'hooks:a1', 'hooks:a2', 'hooks:a3'])
    expect(t.warnings).toHaveLength(3)
    expect(t.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ agentIds: ['a1'], job: 'HTTP bot b1' }),
        expect.objectContaining({ agentId: 'a1', job: 'hook routes' }),
        expect.objectContaining({ orgIds: [ORG_A, ORG_B], job: 'collaboration routes' })
      ])
    )
  })

  it('keeps converging the batch when the bots of one agent cannot be read', async () => {
    const t = setup({ a1: { orgId: ORG_A, botIds: ['b1'] }, a2: { orgId: ORG_A, botIds: ['b2'] } })
    t.failingLookups.add('a1')

    await t.converger.converge(['a1', 'a2'])

    expect([...t.calls].sort()).toEqual(['bot:b2', 'collab:org-a', 'hooks:a1', 'hooks:a2'])
    expect(t.warnings).toEqual([expect.objectContaining({ agentId: 'a1', job: 'HTTP bot lookup' })])
  })

  it('pushes nothing for agents that no longer exist', async () => {
    const t = setup({})
    await t.converger.converge(['deleted'])
    expect(t.calls).toEqual([])
  })

  it('does not hold the bots of a later batch behind the hook rules of an earlier one', async () => {
    const hook = deferred()
    const calls: string[] = []
    const t = setup(
      { a1: { orgId: ORG_A }, a2: { orgId: ORG_A, botIds: ['b2'] } },
      {
        hooks: { rebroadcastForAgent: () => hook.promise },
        httpBot: { syncBot: async (botId) => void calls.push(botId) }
      }
    )

    const first = t.converger.converge(['a1'])
    await settle()
    const second = t.converger.converge(['a2'])
    await settle()
    expect(calls).toEqual(['b2'])

    hook.resolve()
    await Promise.all([first, second])
  })

  it.each(['bot', 'hook'] as const)(
    'lands the newest %s route when a confirmation overtakes the slow push of its grant',
    async (projection) => {
      // Reads the holder first and sends it later, as `syncBot` and a hook compile do.
      let holder = 'departed'
      const slow = deferred()
      const waits = [slow.promise, Promise.resolve()]
      const sent: string[] = []
      const push = async () => {
        const read = holder
        await waits.shift()
        sent.push(read)
      }
      const t = setup(
        { a1: { orgId: ORG_A, botIds: ['b1'] } },
        projection === 'bot' ? { httpBot: { syncBot: push } } : { hooks: { rebroadcastForAgent: push } }
      )

      t.converger.kick(['a1'])
      t.clock.advance(250)
      await settle()
      holder = 'successor'
      t.converger.kick(['a1'])
      t.clock.advance(250)
      await settle()
      slow.resolve()
      await settle()

      expect(sent).toEqual(['departed', 'successor'])
    }
  )

  it('still runs the next push of a bot whose earlier one failed', async () => {
    let attempts = 0
    const sent: number[] = []
    const t = setup(
      { a1: { orgId: ORG_A, botIds: ['b1'] } },
      {
        httpBot: {
          syncBot: async () => {
            attempts += 1
            if (attempts === 1) throw new Error('sync failed')
            sent.push(attempts)
          }
        }
      }
    )

    await Promise.all([t.converger.converge(['a1']), t.converger.converge(['a1'])])

    expect(sent).toEqual([2])
    expect(t.warnings).toHaveLength(1)
  })
})

describe('convergeAgentRouting', () => {
  it('converges a single moved agent through the same three pushes', async () => {
    const calls: string[] = []
    await convergeAgentRouting(
      {
        httpBot: { syncBot: async (botId) => void calls.push(`bot:${botId}`) },
        hooks: { rebroadcastForAgent: async (agentId) => void calls.push(`hooks:${agentId}`) },
        collabRoutes: { broadcast: async (orgIds) => void calls.push(`collab:${orgIds.join('+')}`) }
      },
      [{ agentId: AgentId('a1'), orgId: ORG_A, httpBotIds: ['b1'] }]
    )
    expect(calls).toEqual(['bot:b1', 'hooks:a1', 'collab:org-a'])
  })
})
