// What a meeting's in-call session may look up (google-meeting-service.md §8.5): each call's checks, in order, and the bounds of what a channel gives.
import { describe, expect, it, vi } from 'vitest'
import {
  CALL_CHANNEL_TOOLS,
  CALL_HISTORY_MAX_MESSAGES,
  CALL_HISTORY_WINDOW_MS,
  CallLookups,
  LOOKUPS_OFF,
  callLookupTools,
  type CallChannel
} from '../src/meetings/call-lookups.js'
import { executeTool, TOOL_ARG_SCHEMAS, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import { callCoordinate } from '../src/session/subsession-coordinate.js'
import { toolsForIntegrations } from '../src/mcp/tools.js'
import { openTestStore } from './store-support.js'

const NOW = Date.parse('2026-12-23T14:00:00Z')
const MEETING = '00000000-0000-4000-8000-0000000000b1'
const CTX = {
  agentId: 'agent-1',
  platform: 'slack',
  integrationId: 'int-1',
  channel: 'C-OWN',
  thread: callCoordinate(MEETING)
} as SessionContext
const ts = (agoMs: number) => String((NOW - agoMs) / 1000)
const message = (n: number, agoMs = n * 1000) => ({
  sender: `U${n}`,
  senderName: `Person ${n}`,
  ts: ts(agoMs),
  text: `line ${n}`
})

function harness() {
  const h = {
    on: true,
    all: [
      { integrationId: 'int-1', channel: 'C1', name: 'release' },
      { integrationId: 'int-1', channel: 'C2', name: 'partners' }
    ] as CallChannel[],
    internal: new Set(['C1']),
    history: vi.fn(async () => ({ messages: [message(1)], hasMore: false }) as any),
    thread: vi.fn(async () => [message(1)] as any),
    registered: { findKnowledge: vi.fn(async () => ({ hits: [] })) },
    taken: 0
  }
  const lookups = new CallLookups({
    on: async () => h.on,
    channels: () => h.all,
    internal: async (_agentId, at) => h.internal.has(at.channel),
    history: async (...args) => await (h.history as any)(...args),
    thread: async (...args) => await (h.thread as any)(...args),
    take: async (_agentId, _meetingId, _channel, count, most) => {
      const taken = Math.min(count, most - h.taken)
      h.taken += taken
      return taken
    },
    now: () => NOW
  })
  const run = async (
    name: string,
    args: Record<string, unknown> = {},
    registered = async (): Promise<unknown> => ({})
  ) => (await lookups.run(CTX, name, args, registered)) as any
  return Object.assign(h, { lookups, run })
}

describe('what is offered', () => {
  const tools = toolsForIntegrations([], { organizationKnowledge: true })

  it('is the lookups alone, each source only where the agent has it', () => {
    const names = (at: Partial<Parameters<typeof callLookupTools>[0]>) =>
      callLookupTools({ tools, channels: false, codeHosts: false, ...at }).map((tool) => tool.name)
    expect(names({})).toEqual(expect.arrayContaining(['findKnowledge', 'listKnowledge']))
    expect(names({})).toHaveLength(2)
    expect(names({ tools: [], channels: true })).toEqual(['listChannels', 'getChannelHistory', 'getThreadHistory'])
    expect(names({ tools: [], codeHosts: true })).toEqual(['listCodeHostRepositories', 'listPullRequests'])
  })
})

describe('each call', () => {
  it('refuses every tool that is not a lookup, by name, whatever the switch says', async () => {
    const h = harness()
    const names = [...TOOL_ARG_SCHEMAS.keys()].filter(
      (name) =>
        !callLookupTools({
          tools: toolsForIntegrations([], { organizationKnowledge: true }),
          channels: true,
          codeHosts: true
        })
          .map((tool) => tool.name)
          .includes(name)
    )
    expect(names).toEqual(expect.arrayContaining(['recall', 'readCodeHostRepository']))
    const deps = {
      callLookup: (ctx, name, args, registered) => h.lookups.run(ctx, name, args, registered)
    } as Partial<OpsDeps> as OpsDeps
    for (const on of [true, false]) {
      h.on = on
      for (const name of [...names, 'sendMessage', 'joinMeeting', 'setMeetingLookups', 'mcp__x__y'])
        await expect(executeTool(CTX, name, {}, deps), name).rejects.toThrow(
          'not available to questions asked in a meeting'
        )
    }
  })

  it('refuses any lookup while the switch is off, before it looks at the source', async () => {
    const h = harness()
    h.on = false
    const registered = vi.fn(async () => ({}))
    for (const name of ['findKnowledge', 'listKnowledge', 'listCodeHostRepositories', 'listPullRequests'])
      await expect(h.run(name, {}, registered)).rejects.toThrow(LOOKUPS_OFF)
    for (const tool of CALL_CHANNEL_TOOLS)
      await expect(h.run(tool.name, { channel: 'C2' })).rejects.toThrow(LOOKUPS_OFF)
    expect(registered).not.toHaveBeenCalled()
    expect(h.history).not.toHaveBeenCalled()
  })

  it('hands nothing over when the switch went off while the source answered', async () => {
    const h = harness()
    await expect(
      h.run('findKnowledge', {}, async () => {
        h.on = false
        return { hits: ['x'] }
      })
    ).rejects.toThrow(LOOKUPS_OFF)
  })

  it('lists and reads only channels confirmed internal: a private, shared or guest one, the conversation’s own included, reads as none', async () => {
    const h = harness()
    h.all.push({ integrationId: 'int-1', channel: 'C-OWN', name: 'own' })
    expect(await h.run('listChannels')).toEqual({ channels: [{ id: 'C1', name: 'release' }] })
    for (const channel of ['C2', 'partners', '#partners', 'C-OWN', 'own', 'C-UNKNOWN']) {
      await expect(h.run('getChannelHistory', { channel })).rejects.toThrow(`there is no channel "${channel}"`)
      await expect(h.run('getThreadHistory', { channel, thread: '1' })).rejects.toThrow('there is no channel')
    }
    expect(h.history).not.toHaveBeenCalled()
    expect(h.thread).not.toHaveBeenCalled()
  })

  it('reads a channel by id or name, thirty days back, without the ids of people', async () => {
    const h = harness()
    h.history.mockResolvedValue({
      messages: [message(1), message(2, CALL_HISTORY_WINDOW_MS + 1000)],
      hasMore: true,
      nextCursor: 'n'
    })
    for (const channel of ['C1', 'release', '#Release'])
      expect(await h.run('getChannelHistory', { channel })).toEqual({
        channel: 'release',
        // The older one ends the read, so no next page is named.
        messages: [{ from: 'Person 1', at: new Date(NOW - 1000).toISOString(), ts: ts(1000), text: 'line 1' }]
      })
    expect(h.history).toHaveBeenCalledWith(expect.objectContaining({ channel: 'C1' }), {
      limit: 50,
      oldest: String((NOW - CALL_HISTORY_WINDOW_MS) / 1000)
    })
  })

  it('gives at most five hundred messages of a channel a meeting, threads included', async () => {
    const h = harness()
    h.history.mockResolvedValue({
      messages: Array.from({ length: 200 }, (_, n) => message(n + 1)),
      hasMore: true,
      nextCursor: 'n'
    })
    const counts = []
    for (let i = 0; i < 4; i++)
      counts.push((await h.run('getChannelHistory', { channel: 'C1', limit: 200 })).messages.length)
    expect(counts).toEqual([200, 200, 100, 0])
    expect(counts.reduce((a, b) => a + b)).toBe(CALL_HISTORY_MAX_MESSAGES)
    expect((await h.run('getThreadHistory', { channel: 'C1', thread: ts(1000) })).messages).toEqual([])
  })

  it('counts those messages in the store, so a restart gives no more of them', async () => {
    const store = await openTestStore()
    try {
      const at = { agentId: 'agent-1', meetingId: MEETING }
      const take = (channel: string, count: number) =>
        store.meetingService.takeMessages(at.agentId, at.meetingId, channel, count, 500)
      expect(await take('int-1/C1', 10)).toBe(0)
      const call = { meetingId: MEETING, sessionId: 's', requesterUserId: 'u', dueAt: null, after: null, rounds: 0 }
      await store.meetingService.putTicket({
        ticketId: 't',
        agentId: at.agentId,
        highestSeq: 0,
        woken: [],
        updatedAt: 1
      })
      await store.meetingService.updateCall('t', (c) => c, { ...call, told: [] })
      expect(await Promise.all([take('int-1/C1', 300), take('int-1/C1', 300)])).toEqual([300, 200])
      expect([await take('int-1/C1', 50), await take('int-1/C2', 50)]).toEqual([0, 50])
      expect((await store.meetingService.ticket('t'))?.call?.read).toEqual({ 'int-1/C1': 500, 'int-1/C2': 50 })
    } finally {
      await store.close()
    }
  })

  it('notes what was read for the record, and nothing that was refused or failed', async () => {
    const h = harness()
    const sources = h.lookups.round('agent-1', MEETING)
    await h.run('findKnowledge')
    await h.run('getChannelHistory', { channel: 'C1' })
    await h.run('listPullRequests', { repository: 'EXAMPLE-org/payments' }, async () => ({
      repository: 'example-org/payments'
    }))
    await h.run('getChannelHistory', { channel: 'C2' }).catch(() => undefined)
    await h
      .run('listPullRequests', { repository: 'example-org/other' }, async () => {
        throw new Error('nothing was read')
      })
      .catch(() => undefined)
    expect(sources).toEqual(['organization knowledge', '#release', 'pull requests of example-org/payments'])
  })

  it('says which argument is wrong', async () => {
    await expect(harness().run('getChannelHistory', { channel: 'C1', limit: 9999 })).rejects.toThrow(
      'getChannelHistory: argument limit must be an integer between 1 and 200'
    )
  })
})
