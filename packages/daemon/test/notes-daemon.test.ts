// Notes through a whole daemon (notes.md §4): the watch finds a WeCom bot's archive, and a due conversation becomes a real headless turn.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NOTES_V1_FEATURE, type EventSession } from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import type { PlatformChannelListOptions } from '../src/platforms/contract.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'

const AGENT = 'agent'
const INT = '00000000-0000-4000-8000-0000000000b1'
const GROUP = 'archive:chat-example-group'
const MINUTE = 60_000

const roots: string[] = []
const daemons: Daemon[] = []
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A WeCom connection's archive ports and its Notes setting: one group conversation, quiet for `quietMinutes`, with two messages. */
function archiveConnection(now: number, quietMinutes: number, notesEnabled: boolean) {
  const lastActivityAt = now - quietMinutes * MINUTE
  return {
    notesSetting: () => ({ enabled: notesEnabled, quietMinutes: 30 as const }),
    isArchivedConversation: (channel: string) => channel.startsWith('archive:'),
    listChannels: vi.fn(async (_options?: PlatformChannelListOptions) => [
      { id: GROUP, isPrivate: true, readOnly: true, lastActivityAt: new Date(lastActivityAt).toISOString() }
    ]),
    getChannelHistory: vi.fn(async () => ({
      messages: [
        { ts: String(lastActivityAt), sender: 'user-bob', text: 'Friday works for the review.', outside: true },
        { ts: String(lastActivityAt - MINUTE), sender: 'user-alice', text: 'Can we move the review?' }
      ],
      hasMore: false
    })),
    getChannelInfo: vi.fn(async (id: string) => ({ id, isIm: false })),
    getUserProfile: vi.fn(async (id: string) => ({ id, name: id === 'user-alice' ? 'Alice Example' : 'Bob Example' })),
    nameArchivedConversation: vi.fn(async () => 'Design review'),
    archiveGap: () => undefined
  }
}

/** A daemon booted on a Slack bot, with a WeCom bot and its archive added afterwards so nothing dials WeCom. */
async function boot(quietMinutes: number, notesEnabled = true) {
  const root = mkdtempSync(join(tmpdir(), 'ac-notes-'))
  roots.push(root)
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { claude: { command: 'node', args: ['unused'] } }
    })
  )
  const adir = join(root, 'agents', AGENT)
  mkdirSync(adir, { recursive: true })
  writeFileSync(
    join(adir, 'agent.json'),
    JSON.stringify({
      id: AGENT,
      name: 'agent',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: join(adir, 'workspace') },
      integrations: [
        {
          id: 'int-slack',
          platform: 'slack',
          core: { bindRules: [] },
          config: { botToken: 'xoxb-example', appToken: 'xapp-example' }
        }
      ],
      output: { mode: 'low' }
    })
  )
  const prompts: string[] = []
  const daemon: any = new Daemon({
    root,
    slackAppFactory: fakeSlackAppFactory(),
    hostFactory: () =>
      ({
        __started: true,
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
        hasSession: () => true,
        newSession: vi.fn(async () => 'acp-notes-1'),
        prompt: vi.fn(async (_sessionId: string, blocks: Array<{ text?: string }>) => {
          prompts.push(blocks.map((b) => b.text ?? '').join('\n'))
          return { stopReason: 'end_turn' }
        })
      }) as never
  })
  daemons.push(daemon)
  await daemon.start()
  const events: EventSession[] = []
  daemon.cpClient = {
    stop: async () => {},
    connected: () => true,
    supportsArtifacts: () => true,
    supportsServerFeature: (feature: string) => feature === NOTES_V1_FEATURE,
    grantsRooms: () => false,
    emitIntegrationChannels: () => {},
    emitSessionActivity: () => {},
    emitUsageReport: () => {},
    emitEventSession: (event: EventSession) => events.push(event)
  }
  daemon.agents.get(AGENT).integrations.push({
    id: INT,
    platform: 'wecom',
    core: { bindRules: [] },
    config: { botId: 'aibot-example', secret: 'secret-placeholder' }
  })
  const now = Date.now()
  const conn = archiveConnection(now, quietMinutes, notesEnabled)
  daemon.weComConnByIntegration.set(INT, conn)
  // The watch began two hours ago, so the conversation's activity is news to it.
  await daemon.store.notesRecords.watch(AGENT, INT, now - 120 * MINUTE)
  return { daemon, conn, prompts, events }
}

describe('Notes through a whole daemon', () => {
  it('looks at a WeCom bot’s archive and runs a quiet conversation as a headless turn that reports its source', async () => {
    const { daemon, conn, prompts, events } = await boot(45)
    await daemon.notesWatch.sweep()
    expect(conn.listChannels).toHaveBeenCalledWith(expect.objectContaining({ archived: 'all' }))
    await vi.waitFor(() => expect(prompts).toHaveLength(1), { timeout: 10_000 })
    // The daemon read the conversation itself and handed it over as data.
    expect(prompts[0]).toContain('Friday works for the review.')
    expect(prompts[0]).toContain('Alice Example')
    // One session, on coordinates no conversation has, titled by the conversation's name.
    const sessions = await daemon.store.listSessions(AGENT)
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({ platform: 'wecom', channel: `notes:${INT}` })
    await vi.waitFor(() =>
      expect(events.find((e) => e.notesSource)).toMatchObject({
        notesSource: { integrationId: INT, conversationId: GROUP, kind: 'group' }
      })
    )
    // Nothing was posted to a person, and the run ended, so the conversation is covered.
    await vi.waitFor(async () => expect(await daemon.store.notesRecords.uncovered(AGENT)).toEqual([]))
  })

  it('leaves a conversation alone until it has been quiet for the interval', async () => {
    const { daemon, conn, prompts } = await boot(5)
    await daemon.notesWatch.sweep()
    expect(conn.listChannels).toHaveBeenCalled()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(prompts).toEqual([])
    expect(await daemon.store.listSessions(AGENT)).toEqual([])
  })

  it('does not look at a bot whose archive has Notes off', async () => {
    const { daemon, conn, prompts } = await boot(45, false)
    await daemon.notesWatch.sweep()
    expect(conn.listChannels).not.toHaveBeenCalled()
    expect(prompts).toEqual([])
  })
})
