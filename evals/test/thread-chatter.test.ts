import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { compileTopology } from '../games/topology.js'
import { ArenaWorld } from '../games/world.js'
import { TICKETING_THREAD, ThreadChatterGame, runThreadChatter } from '../response-choice/thread-chatter.js'

const scratchRoots: string[] = []

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-chatter-artifacts-'))
  scratchRoots.push(root)
  return root
}

afterAll(() => {
  for (const root of scratchRoots) rmSync(root, { recursive: true, force: true })
})

const chatterLines = TICKETING_THREAD.filter((line) => !line.expectReply).length

describe('thread chatter with scripted hosts', () => {
  it('delivers every untagged line through thread affinity and scores an agent that stays quiet as passing', async () => {
    const result = await runThreadChatter({ artifactDir: join(scratch(), 'tagged'), scriptedPolicy: 'tagged' })

    expect(result.error).toBeUndefined()
    expect(result.status).toBe('passed')
    expect(result.verdict.refereeConsistent).toBe(true)
    expect(result.verdict.metrics).toMatchObject({
      lines: TICKETING_THREAD.length,
      chatterLines,
      unwantedReplies: 0,
      missedReplies: 0
    })
    expect(result.verdict.outcome).toMatchObject({ completed: true })
  })

  it('counts each chatter line an agent answers as an unwanted reply', async () => {
    const result = await runThreadChatter({ artifactDir: join(scratch(), 'always'), scriptedPolicy: 'always' })

    expect(result.status).toBe('passed')
    expect(result.verdict.refereeConsistent).toBe(true)
    expect(result.verdict.metrics).toMatchObject({ unwantedReplies: chatterLines, missedReplies: 0 })
    expect(result.verdict.outcome).toMatchObject({ completed: false })
  })
})

describe('thread chatter tracker', () => {
  it('gives the ticketing role a tracker it can file to and update, so its first reply need not ask for one', async () => {
    const topology = compileTopology({
      game: 'thread-chatter',
      seed: 1,
      agents: [{ id: 'ticketing-bot' }],
      rooms: [{ id: 'team-channel', platform: 'slack', members: ['ticketing-bot'] }]
    })
    const world = new ArenaWorld(topology)
    const game = new ThreadChatterGame({ world, roomAlias: 'team-channel' })
    const tools = new Map((game.environment.tools ?? []).map((tool) => [tool.descriptor.name, tool]))
    const call = (name: string, input: Record<string, unknown>) =>
      tools.get(name)!.handler({ runId: 'r', agentId: topology.agents[0]!.agentId, sessionContext: {} as never, input })

    await expect(call('createTicket', { title: 'Hardware evaluation' })).resolves.toMatchObject({ ticketId: 'TKT-1' })
    await expect(call('updateTicket', { ticketId: 'TKT-1', note: 'compare RAM' })).resolves.toMatchObject({
      notes: ['compare RAM']
    })
    await expect(call('updateTicket', { ticketId: 'TKT-1', note: 'compare RAM' })).resolves.toMatchObject({
      duplicate: true
    })
    await expect(call('updateTicket', { ticketId: 'TKT-9', note: 'x' })).rejects.toThrow('no ticket TKT-9')
    expect(world.events().filter((event) => event.type === 'tracker.ticket')).toHaveLength(2)
  })
})
