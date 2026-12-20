// Changing the agent's scheduled tasks from chat is a settings change ("What people can do in chat", capability-requests.md §4.13).
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  AGENT_CRON_TOOLS_V2_FEATURE,
  AGENT_CRON_UNTIL_FEATURE,
  AGENT_CRON_TOOLS_FEATURE,
  CHAT_ACTOR_V1_FEATURE,
  type AgentCronReq,
  type ChatActions,
  type ChatCallerRole
} from '@agentconnect.md/protocol'
import { CHAT_LINK_HINT } from '../src/agents/chat-actions.js'
import { scheduleRefusalText } from '../src/agents/schedule-changes.js'
import { messageForTask } from '../src/auto-session/coordinator-sessions.js'
import { ConfigSchema } from '../src/config/config-schema.js'
import { Daemon } from '../src/daemon.js'
import type { SessionContext } from '../src/mcp/ops/context.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { LocalStore, sessionKey } from '../src/store/local-store.js'
import { SqliteAsyncDatabase } from '../src/store/sqlite-async-database.js'

const AGENT = 'agent-1'
/** A Slack bot whose organization syncs its permissions with the console. */
const SYNCED = 'int-synced'
/** A Telegram bot without that sync. */
const OPEN = 'int-open'
const CRON = '7f3a1c56-8a2b-4c3d-9e4f-0a1b2c3d4e5f'
const SCHEDULES = 'https://console.example.test/crons'
/** Members linked to an editor of the agent. */
const EDITORS = new Set(['U-EDITOR', 'U-EDITOR-2'])
/** A member linked to a console account that cannot edit the agent. */
const MEMBER = 'U-MEMBER'
/** A member linked to no console account. */
const STRANGER = 'U-STRANGER'

const save: AgentCronReq = {
  op: 'save',
  agentId: AGENT,
  cron: { cronId: CRON, schedule: '0 9 * * *', timezone: 'UTC', trigger: 'post the weekly digest' }
}
const remove: AgentCronReq = { op: 'delete', agentId: AGENT, cronId: CRON }

function integration(id: string, platform: string, chatAuthority: 'editors' | 'participants', core = {}) {
  return {
    id,
    platform,
    core: {
      mode: 'direct',
      bindRules: [],
      mutedChannels: [],
      gated: false,
      sessionModes: [],
      externalChannels: [],
      decisions: { bindings: [], definitions: [] },
      chatAuthority,
      ...core
    }
  }
}

type Sent = { source?: string; sender: string; isBot?: boolean; integrationId?: string; cronId?: string }

/** The console user who last edited the schedule CRON, whom its runs read as. */
const CRON_EDITOR = 'user-cron-editor'

/** A daemon serving one agent at `level`, with a Control Plane that knows who edits it and takes `cron/self`. */
function world(
  opts: { level?: ChatActions; cpDown?: boolean; features?: string[]; syncedCore?: object; openCore?: object } = {}
) {
  const daemon: any = new Daemon({ sandboxMechanism: null })
  daemon.cfg = { ...ConfigSchema.parse({ version: 1 }), webAppUrl: 'https://console.example.test' }
  daemon.agents.set(AGENT, {
    id: AGENT,
    name: 'Butler',
    chatActions: opts.level ?? 'settings',
    integrations: [
      integration(SYNCED, 'slack', 'editors', opts.syncedCore),
      integration(OPEN, 'telegram', 'participants', opts.openCore)
    ]
  })
  // Slack says C1 holds only the organization's own members.
  daemon.connByIntegration.set(SYNCED, { getChannelInfo: async () => ({ isIm: false, externalReason: null }) })
  daemon.cpCrons = { askerOf: (cronId: string) => (cronId === CRON ? CRON_EDITOR : undefined) }
  const approvalRoute = vi.fn(async (payload: { requestId: string; verify?: { userId: string } }) => {
    if (opts.cpDown) throw new Error('control plane unreachable')
    const userId = payload.verify?.userId ?? ''
    return EDITORS.has(userId)
      ? { requestId: payload.requestId, allowed: true }
      : { requestId: payload.requestId, allowed: false, linked: userId === MEMBER }
  })
  const agentCron = vi.fn(async (_req: AgentCronReq) => ({ status: 'ok' as const }))
  const features = new Set(
    opts.features ?? [
      AGENT_CRON_TOOLS_FEATURE,
      AGENT_CRON_TOOLS_V2_FEATURE,
      AGENT_CRON_UNTIL_FEATURE,
      CHAT_ACTOR_V1_FEATURE
    ]
  )
  daemon.cpClient = { supportsServerFeature: (f: string) => features.has(f), approvalRoute, agentCron }

  /** A live turn in a chat conversation answering these messages, the first one starting it. */
  const chat = (integrationId: string, messages: Sent[], extra: { externallyShared?: boolean } = {}) => {
    const platform = integrationId === SYNCED ? 'slack' : 'telegram'
    const ctx = {
      agentId: AGENT,
      platform,
      integrationId,
      channel: 'C1',
      thread: '100.1',
      isDm: false
    } as SessionContext
    const [head, ...folded] = messages.map((m) => ({
      msg: {
        msgId: `m-${m.sender}`,
        source: m.source ?? 'user',
        platform,
        channel: 'C1',
        thread: '100.1',
        sender: { id: m.sender, isBot: m.isBot === true },
        text: 'change the weekly digest',
        mentionedBots: [],
        isDm: false,
        ...(m.cronId ? { cronRun: { cronId: m.cronId, firedAt: '2026-12-02T09:00:00.000Z' } } : {}),
        ...extra
      },
      integrationId: m.integrationId ?? integrationId
    }))
    daemon.activeGateEntries.set(sessionKey(platform, 'C1', '100.1', AGENT, undefined), {
      ...head,
      foldedMessages: folded
    })
    return ctx
  }

  /** A console user's webchat message, carrying the role the relay verified, if any. */
  const consoleMessage = (userId: string, callerRole?: ChatCallerRole): NormalizedMessage => ({
    msgId: `webchat:conv-1:${userId}`,
    traceId: 't-1',
    source: 'user',
    platform: 'webchat',
    channel: 'conv-1',
    thread: 'conv-1',
    sender: { id: userId, isBot: false },
    text: 'set up a weekly digest',
    mentionedBots: [],
    isDm: false,
    ...(callerRole ? { callerRole } : {})
  })

  /** A live webchat turn on the browser turn that sent the message. */
  const webchat = (userId: string, callerRole?: ChatCallerRole) => {
    const ctx = {
      agentId: AGENT,
      platform: 'webchat',
      channel: 'conv-1',
      thread: 'conv-1',
      isDm: false
    } as SessionContext
    daemon.activeGateEntries.set(sessionKey('webchat', 'conv-1', 'conv-1', AGENT, undefined), {
      msg: consoleMessage(userId, callerRole),
      webchat: { conversationId: 'conv-1', turnId: 't-1' }
    })
    return ctx
  }

  /** A task's turn on the message its coordinator handed it, on a post-only context with no browser turn. */
  const handedToTask = (userId: string, callerRole?: ChatCallerRole) => {
    const task = 'subsession:digest'
    const ctx = { agentId: AGENT, platform: 'webchat', channel: 'conv-1', thread: task, isDm: false } as SessionContext
    daemon.activeGateEntries.set(sessionKey('webchat', 'conv-1', task, AGENT, undefined), {
      msg: messageForTask(consoleMessage(userId, callerRole), { sessionThread: task, title: 'Weekly digest' }),
      webchat: { conversationId: 'conv-1', turnId: 't-2', initiator: 'agent' }
    })
    return ctx
  }

  const call = async (ctx: SessionContext, req: AgentCronReq) => await daemon.agentCronCall(ctx, req)
  const sentEditedBy = () => (agentCron.mock.calls.at(-1)?.[0] as { editedBy?: unknown } | undefined)?.editedBy
  const lastSent = () => agentCron.mock.calls.at(-1)?.[0]
  return { daemon, agentCron, chat, webchat, handedToTask, call, sentEditedBy, lastSent }
}

const list: AgentCronReq = { op: 'list', agentId: AGENT }

describe('listing schedules', () => {
  it('names the one person the turn reads as, whom the Control Plane shows what the console would', async () => {
    const w = world({ level: 'approve' })
    await w.call(w.chat(SYNCED, [{ sender: MEMBER }]), list)
    expect(w.lastSent()).toEqual({ ...list, asker: { integrationId: SYNCED, memberId: MEMBER } })
    // An unlinked sender is named too; the Control Plane finds no console user and shows only Everyone's.
    await w.call(w.chat(OPEN, [{ sender: STRANGER }]), list)
    expect(w.lastSent()).toEqual({ ...list, asker: { integrationId: OPEN, memberId: STRANGER } })
    await w.call(w.webchat('user-guest', 'participant'), list)
    expect(w.lastSent()).toEqual({ ...list, asker: { consoleUserId: 'user-guest' } })
  })

  it('names a schedule’s own run as its last editor, and no one for a turn with none or several people behind it', async () => {
    const w = world()
    await w.call(w.chat(OPEN, [{ source: 'cron', sender: AGENT, isBot: true, cronId: CRON }]), list)
    expect(w.lastSent()).toEqual({ ...list, asker: { consoleUserId: CRON_EDITOR } })
    for (const turn of [[{ source: 'hook', sender: 'github' }], [{ sender: MEMBER }, { sender: 'U-EDITOR' }]]) {
      await w.call(w.chat(OPEN, turn), list)
      expect(w.lastSent()).toEqual(list)
    }
  })

  it('asks for none in a conversation shared with another organization', async () => {
    const w = world({ openCore: { externalChannels: ['C1'] } })
    await w.call(w.chat(OPEN, [{ sender: STRANGER }]), list)
    expect(w.lastSent()).toMatchObject({ ...list, external: true })
  })
})

const refused = (text: string) => ({ status: 'refused', message: text })
const NOT_EDITOR = `Only an Agent editor can change scheduled tasks from chat. They can change them in the console under Schedules: ${SCHEDULES}`

describe('a schedule change from a platform whose permissions are synced', () => {
  it('is made for a linked Agent editor, and the Control Plane is told whom to check the schedule’s own edit right for', async () => {
    const w = world()
    for (const req of [save, remove]) {
      expect(await w.call(w.chat(SYNCED, [{ sender: 'U-EDITOR' }]), req)).toEqual({ status: 'ok' })
      expect(w.sentEditedBy()).toEqual([{ integrationId: SYNCED, memberId: 'U-EDITOR' }])
    }
    // The save is still that editor's edit, as #4605 stamps it.
    expect(w.agentCron.mock.calls[0]![0]).toMatchObject({ asker: { integrationId: SYNCED, memberId: 'U-EDITOR' } })
  })

  it('is refused to anyone else, saying who may, where, and how someone unlinked links an account', async () => {
    const w = world()
    expect(await w.call(w.chat(SYNCED, [{ sender: MEMBER }]), save)).toEqual(refused(NOT_EDITOR))
    expect(await w.call(w.chat(SYNCED, [{ sender: STRANGER }]), remove)).toEqual(
      refused(`${NOT_EDITOR}\n${CHAT_LINK_HINT}`)
    )
    // Every person on the turn must be allowed.
    expect(await w.call(w.chat(SYNCED, [{ sender: 'U-EDITOR' }, { sender: MEMBER }]), save)).toEqual(
      refused(NOT_EDITOR)
    )
    expect(w.agentCron).not.toHaveBeenCalled()
  })

  it('is refused when who someone is cannot be checked', async () => {
    const w = world({ cpDown: true })
    expect(await w.call(w.chat(SYNCED, [{ sender: 'U-EDITOR' }]), save)).toEqual(
      refused(
        `Who is asking can't be checked right now, so scheduled tasks can't be changed here. Try again in a moment, or change them in the console under Schedules: ${SCHEDULES}`
      )
    )
    expect(w.agentCron).not.toHaveBeenCalled()
  })

  it('is refused in a conversation that takes no settings changes: muted, or shared with another organization', async () => {
    const closed = `Scheduled tasks can't be changed from this conversation. Someone who can edit them changes them in the console under Schedules: ${SCHEDULES}`
    const muted = world({ syncedCore: { mutedChannels: ['C1'] } })
    expect(await muted.call(muted.chat(SYNCED, [{ sender: 'U-EDITOR' }]), save)).toEqual(refused(closed))
    const shared = world()
    expect(await shared.call(shared.chat(SYNCED, [{ sender: 'U-EDITOR' }], { externallyShared: true }), save)).toEqual(
      refused(closed)
    )
  })
})

describe('a schedule change from a platform without that sync', () => {
  it('is made for anyone who can talk to the agent there, naming no one for the Control Plane to check', async () => {
    const w = world()
    for (const sender of [STRANGER, MEMBER, 'U-EDITOR']) {
      expect(await w.call(w.chat(OPEN, [{ sender }]), save)).toEqual({ status: 'ok' })
      expect(w.sentEditedBy()).toBeUndefined()
    }
    expect(await w.call(w.chat(OPEN, [{ sender: STRANGER }]), remove)).toEqual({ status: 'ok' })
  })

  it('sends a save that names an end only to a Control Plane that stores it', async () => {
    const ending = { ...save, cron: { ...save.cron, until: '2099-01-01T00:00:00.000Z' } } as AgentCronReq
    const stores = world()
    expect(await stores.call(stores.chat(OPEN, [{ sender: MEMBER }]), ending)).toEqual({ status: 'ok' })
    const drops = world({ features: [AGENT_CRON_TOOLS_FEATURE, AGENT_CRON_TOOLS_V2_FEATURE, CHAT_ACTOR_V1_FEATURE] })
    const refused = await drops.call(drops.chat(OPEN, [{ sender: MEMBER }]), ending)
    expect(refused).toMatchObject({ status: 'refused', message: expect.stringMatching(/nothing was saved/) })
    expect(drops.agentCron).not.toHaveBeenCalled()
    // One with no end is saved as before.
    expect(await drops.call(drops.chat(OPEN, [{ sender: MEMBER }]), save)).toEqual({ status: 'ok' })
  })
})

describe('a schedule change from webchat', () => {
  it('is made for the agent’s editors and the conversation’s owner, as themselves', async () => {
    const w = world()
    for (const role of ['owner', 'editor'] as const) {
      expect(await w.call(w.webchat(`user-${role}`, role), save)).toEqual({ status: 'ok' })
      expect(w.sentEditedBy()).toEqual([{ consoleUserId: `user-${role}` }])
    }
  })

  it('is refused to another participant, and to a message whose role was not verified', async () => {
    const w = world()
    const participant = `Only an Agent editor or this conversation’s owner can change scheduled tasks from chat. They can change them in the console under Schedules: ${SCHEDULES}`
    expect(await w.call(w.webchat('user-guest', 'participant'), remove)).toEqual(refused(participant))
    expect(await w.call(w.webchat('user-unknown'), save)).toEqual(refused(participant))
    expect(w.agentCron).not.toHaveBeenCalled()
  })

  it('keeps the verified role when a coordinator hands the message to a task with no browser turn', async () => {
    const w = world()
    const participant = `Only an Agent editor or this conversation’s owner can change scheduled tasks from chat. They can change them in the console under Schedules: ${SCHEDULES}`
    expect(await w.call(w.handedToTask('user-owner', 'owner'), save)).toEqual({ status: 'ok' })
    expect(w.lastSent()).toMatchObject({
      asker: { consoleUserId: 'user-owner' },
      editedBy: [{ consoleUserId: 'user-owner' }]
    })
    expect(await w.call(w.handedToTask('user-guest', 'participant'), save)).toEqual(refused(participant))
    expect(w.agentCron).toHaveBeenCalledTimes(1)
  })
})

describe('below the "Talk, approve and change settings" level', () => {
  it('nobody changes schedules from chat, on any surface, while listing them still works', async () => {
    const text = `This agent's scheduled tasks are not changed from chat. Someone who can edit them changes them in the console under Schedules: ${SCHEDULES}`
    for (const level of ['talk', 'approve'] as const) {
      const w = world({ level })
      for (const ctx of [
        w.chat(SYNCED, [{ sender: 'U-EDITOR' }]),
        w.chat(OPEN, [{ sender: STRANGER }]),
        w.webchat('user-owner', 'owner')
      ]) {
        expect(await w.call(ctx, save)).toEqual(refused(text))
        expect(await w.call(ctx, remove)).toEqual(refused(text))
      }
      expect(w.agentCron).not.toHaveBeenCalled()
      expect(await w.call(w.chat(OPEN, [{ sender: STRANGER }]), { op: 'list', agentId: AGENT })).toEqual({
        status: 'ok'
      })
    }
  })

  it('offers only listSchedules, and all three at that level toward a Control Plane that judges changes', async () => {
    const store = await LocalStore.open({ database: SqliteAsyncDatabase.adopt(new DatabaseSync(':memory:')) })
    const offered = (level: ChatActions, features?: string[]) => {
      const w = world({ level, ...(features ? { features } : {}) })
      w.daemon.store = store
      return w.daemon
        .sessionBridgeTools(w.daemon.agents.get(AGENT), {
          platform: 'slack',
          channel: 'C1',
          thread: '100.1',
          isDm: false
        })
        .map((t: { name: string }) => t.name)
        .filter((name: string) => name.endsWith('Schedule') || name.endsWith('Schedules'))
    }
    expect(offered('approve')).toEqual(['listSchedules'])
    expect(offered('talk')).toEqual(['listSchedules'])
    expect(offered('settings')).toEqual(['listSchedules', 'saveSchedule', 'deleteSchedule'])
    // A Control Plane that would list every schedule to anyone is offered none of them.
    expect(offered('settings', [AGENT_CRON_TOOLS_FEATURE])).toEqual([])
  })
})

describe('a turn no person is behind', () => {
  it('changes no schedule: a schedule’s run, a hook, another agent’s message, or no live turn at all', async () => {
    const text = `Scheduled tasks change only at a person’s own request in chat, and no person’s message is behind this turn. They can be changed in the console under Schedules: ${SCHEDULES}`
    const w = world()
    for (const turn of [
      { source: 'cron', sender: AGENT, isBot: true },
      { source: 'hook', sender: 'github' },
      { source: 'agent', sender: 'agent-2', isBot: true },
      { source: 'user', sender: 'B-BOT', isBot: true }
    ])
      expect(await w.call(w.chat(OPEN, [turn]), save)).toEqual(refused(text))
    w.daemon.activeGateEntries.clear()
    expect(
      await w.call(
        {
          agentId: AGENT,
          platform: 'telegram',
          integrationId: OPEN,
          channel: 'C1',
          thread: '100.1',
          isDm: false
        } as SessionContext,
        remove
      )
    ).toEqual(refused(text))
    expect(w.agentCron).not.toHaveBeenCalled()
  })
})

describe('the refusal texts', () => {
  it('each name who may and the console’s Schedules, and only an unlinked member is told how to link', () => {
    for (const why of ['level', 'nobody', 'closed', 'participant', 'not-editor', 'unlinked', 'unavailable'] as const) {
      const text = scheduleRefusalText(why, SCHEDULES)
      expect(text).toContain(`in the console under Schedules: ${SCHEDULES}`)
      expect(text.includes(CHAT_LINK_HINT)).toBe(why === 'unlinked')
    }
  })
})
