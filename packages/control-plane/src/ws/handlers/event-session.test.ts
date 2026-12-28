import { describe, expect, it, vi } from 'vitest'
import type { AnyFrame } from '@agentconnect.md/protocol'
import type { DaemonConnection } from '../connection.js'
import type { DaemonWsDeps } from '../deps.js'
import type { SessionMetaRecord, SessionMilestoneResult } from '../../persistence/ports.js'
import { SessionId } from '../../domain/ids.js'
import { handleEventSession, handleEventSessionSync } from './event-session.js'
import { buildCpPlatformRegistry } from '../../platforms/registry.js'
import { createSlackCpProvider } from '../../platforms/slack/provider.js'
import { createFeishuCpProvider } from '../../platforms/feishu/provider.js'
import { createTelegramCpProvider } from '../../platforms/telegram/provider.js'
import { createDiscordCpProvider } from '../../platforms/discord/provider.js'
import { createGoogleChatCpProvider } from '../../platforms/googlechat/provider.js'
import { createMsTeamsCpProvider } from '../../platforms/msteams/provider.js'
import { createWeChatCpProvider } from '../../platforms/wechat/provider.js'
import { createEmailCpProvider } from '../../platforms/email/provider.js'
import { createMattermostCpProvider, mattermostExternalAppId } from '../../platforms/mattermost/provider.js'

const DAEMON_ID = 'd1d1d1d1-dddd-4ddd-8ddd-dddddddddddd'
const AGENT_ID = 'a0a0a0a0-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG_ID = 'org-1'
const SESSION_ID = 'session-407'
const INTEGRATION_ID = '11111111-1111-4111-8111-111111111111'
const BOT_ID = '22222222-2222-4222-8222-222222222222'
const HOOK_ID = '33333333-3333-4333-8333-333333333333'
const GITHUB_INSTALLATION_ROW_ID = '44444444-4444-4444-8444-444444444444'

function scopedDeps(extra: Record<string, unknown>): DaemonWsDeps {
  return {
    platforms: buildCpPlatformRegistry([
      createSlackCpProvider({}),
      createGoogleChatCpProvider(),
      createMsTeamsCpProvider(),
      createFeishuCpProvider({}),
      createTelegramCpProvider({
        verifyBot: async () => ({ status: 'invalid' }),
        botSecrets: { get: async () => ({ botToken: '42:synthetic', appToken: null, signingSecret: null }) }
      }),
      createDiscordCpProvider({
        ensureMessageContentIntent: async () => 'ready',
        botSecrets: {
          get: async () => ({
            botToken: `${Buffer.from('100000000000000001').toString('base64url')}.synthetic.token`,
            appToken: null,
            signingSecret: null
          })
        }
      }),
      createMattermostCpProvider()
    ]),
    log: { error: vi.fn() },
    agent: { get: vi.fn().mockResolvedValue({ daemonId: DAEMON_ID }) },
    agentMutations: { tryBeginMutation: vi.fn(() => vi.fn()) },
    hook: { get: vi.fn().mockResolvedValue(null) },
    ...extra
  } as unknown as DaemonWsDeps
}

function eventSessionFrame(type: 'event/session' | 'event/session-sync' = 'event/session'): AnyFrame {
  return {
    v: 1,
    id: crypto.randomUUID(),
    ts: '2026-07-10T00:00:00.000Z',
    type,
    payload: {
      sessionId: 'session-407',
      agentId: AGENT_ID,
      phase: 'start',
      platform: 'slack',
      channel: 'C407',
      title: 'Fresh session',
      ts: '2026-07-10T00:00:00.000Z'
    }
  }
}

/** A minimal `recorded` result: the upsert landed and settled no A2A children. */
function recorded(session: Partial<SessionMetaRecord> = {}): SessionMilestoneResult {
  return {
    recorded: true,
    session: { id: SESSION_ID, agentId: AGENT_ID, parentSessionId: null, ...session } as SessionMetaRecord,
    settled: []
  }
}

describe('handleEventSession', () => {
  it.each(['telegram', 'discord', 'googlechat', 'msteams', 'mattermost'] as const)(
    'validates %s bot realms and quarantines older local milestones',
    async (platform) => {
      const recordMilestone = vi.fn().mockResolvedValue(recorded())
      const mattermostRealm = mattermostExternalAppId('https://chat.example.com')
      const realmKey = {
        telegram: 'bot42',
        discord: 'bot100000000000000001',
        googlechat: '123456789012',
        msteams: '11111111-1111-4111-8111-111111111111',
        mattermost: mattermostRealm
      }[platform]
      const channel = {
        telegram: '-10042',
        discord: '100000000000000004',
        googlechat: 'spaces/AAAAAAAAAAA',
        msteams: '19:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA@thread.tacv2',
        mattermost: 'mmchan1234567890abcdefghij'
      }[platform]
      const deps = scopedDeps({
        session: { recordMilestone },
        integration: {
          get: async () => ({
            id: INTEGRATION_ID,
            agentId: AGENT_ID,
            botId: BOT_ID,
            orgId: ORG_ID,
            platform,
            status: 'active'
          })
        },
        bot: {
          get: async () => ({
            id: BOT_ID,
            orgId: ORG_ID,
            platform,
            revokedAt: null,
            externalAppId: platform === 'mattermost' ? mattermostRealm : '123456789012',
            externalTenantId: '11111111-1111-4111-8111-111111111111',
            ...(platform === 'mattermost' ? { platformConfig: { serverUrl: 'https://chat.example.com' } } : {})
          })
        },
        events: { publish: vi.fn() }
      })
      const frame = eventSessionFrame()
      const payload = frame.payload as Record<string, unknown>
      Object.assign(payload, { platform, channel, sourceBindingKind: 'local' })
      const conn = { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection
      await handleEventSession(frame, conn, deps)
      expect(recordMilestone).toHaveBeenLastCalledWith(
        expect.objectContaining({ externalCandidate: { provider: platform, resolution: 'pending' } })
      )
      payload.externalOrigin = {
        provider: platform,
        realmKey,
        resourceKind: 'conversation',
        resourceKey: channel,
        integrationId: INTEGRATION_ID
      }
      await handleEventSession(frame, conn, deps)
      expect(recordMilestone).toHaveBeenLastCalledWith(
        expect.objectContaining({
          externalCandidate: expect.objectContaining({ provider: platform, resolution: 'settled' })
        })
      )
      if (platform === 'discord') {
        payload.thread = '100000000000000005'
        await handleEventSession(frame, conn, deps)
        expect(recordMilestone).toHaveBeenLastCalledWith(
          expect.objectContaining({ externalCandidate: { provider: platform, resolution: 'invalid' } })
        )
        payload.externalOrigin = { ...(payload.externalOrigin as object), resourceKey: payload.thread }
        await handleEventSession(frame, conn, deps)
        expect(recordMilestone).toHaveBeenLastCalledWith(
          expect.objectContaining({
            externalCandidate: expect.objectContaining({
              resolution: 'settled',
              scope: expect.objectContaining({ resourceKey: payload.thread })
            })
          })
        )
      }
      payload.externalOrigin = { ...(payload.externalOrigin as object), realmKey: 'bot999' }
      await handleEventSession(frame, conn, deps)
      expect(recordMilestone).toHaveBeenLastCalledWith(
        expect.objectContaining({ externalCandidate: { provider: platform, resolution: 'invalid' } })
      )
    }
  )

  it('ACKs a durable snapshot only after metadata and exact-session capture are durable', async () => {
    const order: string[] = []
    let finishPersist!: () => void
    let finishCapture!: () => void
    const recordMilestone = vi.fn(() => {
      order.push('persist:start')
      return new Promise<SessionMilestoneResult>((resolve) => {
        finishPersist = () => {
          order.push('persist:finish')
          resolve(recorded())
        }
      })
    })
    const trackSession = vi.fn(() => {
      order.push('capture:start')
      return new Promise<void>((resolve) => {
        finishCapture = () => {
          order.push('capture:finish')
          resolve()
        }
      })
    })
    const replyTo = vi.fn(() => order.push('ack'))
    const deps = scopedDeps({
      session: { recordMilestone },
      pullRequestFeedback: { trackSession },
      events: { publish: vi.fn(() => order.push('publish')) }
    })
    const frame = eventSessionFrame('event/session-sync')
    const conn = {
      daemonId: DAEMON_ID,
      orgId: ORG_ID,
      replyTo,
      sendError: vi.fn()
    } as unknown as DaemonConnection

    const handling = handleEventSessionSync(frame, conn, deps)
    await vi.waitFor(() => expect(order).toEqual(['persist:start']))
    expect(replyTo).not.toHaveBeenCalled()

    finishPersist()
    await vi.waitFor(() => expect(order).toEqual(['persist:start', 'persist:finish', 'capture:start']))
    expect(replyTo).not.toHaveBeenCalled()

    finishCapture()
    await handling

    expect(order).toEqual(['persist:start', 'persist:finish', 'capture:start', 'capture:finish', 'publish', 'ack'])
    expect(replyTo).toHaveBeenCalledWith(frame, 'ack', { ok: true })
  })

  it('keeps a durable snapshot retryable when persistence fails', async () => {
    const frame = eventSessionFrame('event/session-sync')
    const replyTo = vi.fn()
    const sendError = vi.fn()
    const error = vi.fn()
    const failure = new Error('db unavailable')
    const deps = scopedDeps({
      log: { error },
      session: { recordMilestone: vi.fn().mockRejectedValue(failure) },
      events: { publish: vi.fn() }
    })

    await handleEventSessionSync(
      frame,
      { daemonId: DAEMON_ID, orgId: ORG_ID, replyTo, sendError } as unknown as DaemonConnection,
      deps
    )

    expect(replyTo).not.toHaveBeenCalled()
    expect(sendError).toHaveBeenCalledWith(frame.id, 'INTERNAL', expect.any(String), true)
    expect(error).toHaveBeenCalledWith(
      { err: failure, daemonId: DAEMON_ID, agentId: AGENT_ID, sessionId: SESSION_ID },
      'event/session-sync: session snapshot durability failed'
    )
  })

  it('keeps a durable snapshot retryable when exact-session capture persistence fails', async () => {
    const frame = eventSessionFrame('event/session-sync')
    const replyTo = vi.fn()
    const sendError = vi.fn()
    const failure = new Error('capture queue unavailable')
    const deps = scopedDeps({
      session: {
        recordMilestone: vi
          .fn()
          .mockResolvedValue(recorded({ phase: 'end', workspaceIsolation: 'session', contentPurgedAt: null }))
      },
      pullRequestFeedback: { trackSession: vi.fn().mockRejectedValue(failure) },
      events: { publish: vi.fn() }
    })

    await handleEventSessionSync(
      frame,
      { daemonId: DAEMON_ID, orgId: ORG_ID, replyTo, sendError } as unknown as DaemonConnection,
      deps
    )

    expect(replyTo).not.toHaveBeenCalled()
    expect(sendError).toHaveBeenCalledWith(frame.id, 'INTERNAL', expect.any(String), true)
    expect(deps.events.publish).not.toHaveBeenCalled()
  })

  it('publishes the milestone only after it has been persisted', async () => {
    const order: string[] = []
    let finishPersist!: () => void
    const recordMilestone = vi.fn(() => {
      order.push('persist:start')
      return new Promise<SessionMilestoneResult>((resolve) => {
        finishPersist = () => {
          order.push('persist:finish')
          resolve(recorded())
        }
      })
    })
    const publish = vi.fn(() => {
      order.push('publish')
    })
    const deps = scopedDeps({
      session: { recordMilestone },
      events: { publish }
    })
    const conn = { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection
    const frame = eventSessionFrame()

    const handling = handleEventSession(frame, conn, deps)

    await vi.waitFor(() => expect(order).toEqual(['persist:start']))
    expect(order).toEqual(['persist:start'])
    expect(publish).not.toHaveBeenCalled()

    finishPersist()
    await handling

    expect(order).toEqual(['persist:start', 'persist:finish', 'publish'])
    expect(publish).toHaveBeenCalledWith(DAEMON_ID, frame.payload)
  })

  it('passes the execution-config snapshot through and stamps daemonId from the connection', async () => {
    const recordMilestone = vi.fn().mockResolvedValue(recorded())
    const deps = scopedDeps({
      session: { recordMilestone },
      events: { publish: vi.fn() }
    })
    const frame = eventSessionFrame()
    Object.assign(frame.payload as Record<string, unknown>, {
      runtime: 'claude',
      model: 'opus',
      observedModel: null,
      effort: 'high',
      fastMode: true,
      permissionMode: 'acceptEdits',
      outputMode: 'medium'
    })

    await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(recordMilestone).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime: 'claude',
        // A runtime observation wins over the legacy/config snapshot; null is
        // preserved so persistence can clear a previously named model.
        model: null,
        effort: 'high',
        fastMode: true,
        permissionMode: 'acceptEdits',
        outputMode: 'medium',
        // The reporting daemon is CP-stamped from the authenticated connection,
        // never taken from the frame payload.
        daemonId: DAEMON_ID
      })
    )
  })

  it('inherits an A2A webchat child without treating its synthetic channel as a conversation UUID', async () => {
    const recordMilestone = vi
      .fn()
      .mockResolvedValue(
        recorded({ parentSessionId: SessionId('parent-session'), visibilitySource: 'inherited_pending' })
      )
    const findOwner = vi.fn().mockRejectedValue(new Error('must not query a synthetic A2A channel'))
    const deps = scopedDeps({
      session: { recordMilestone },
      webchatConversation: { findOwner },
      events: { publish: vi.fn() }
    })
    const frame = eventSessionFrame()
    Object.assign(frame.payload as Record<string, unknown>, {
      platform: 'webchat',
      channel: `a2a:${AGENT_ID}`,
      parentSessionId: 'parent-session'
    })

    await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(findOwner).not.toHaveBeenCalled()
    expect(recordMilestone).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSessionId: 'parent-session',
        platform: 'webchat',
        channel: `a2a:${AGENT_ID}`,
        classification: { inherit: true }
      })
    )
  })

  it('classifies a service account’s webchat session org with no owner', async () => {
    const recordMilestone = vi.fn().mockResolvedValue(recorded())
    const isServiceAccount = vi.fn().mockResolvedValue(true)
    const deps = scopedDeps({
      session: { recordMilestone },
      webchatConversation: { findOwner: vi.fn().mockResolvedValue('sa-1') },
      user: { isServiceAccount },
      events: { publish: vi.fn() }
    })
    const frame = eventSessionFrame()
    Object.assign(frame.payload as Record<string, unknown>, {
      platform: 'webchat',
      channel: '0f0f0f0f-0000-4000-8000-0f0f0f0f0f0f'
    })

    await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(isServiceAccount).toHaveBeenCalledWith('sa-1')
    expect(recordMilestone).toHaveBeenCalledWith(
      expect.objectContaining({ classification: { visibility: 'org', ownerIdentity: null, source: 'default' } })
    )
  })

  describe('a schedule’s run takes its schedule’s audience (session-visibility.md §4.6)', () => {
    const CRON_ID = '55555555-5555-4555-8555-555555555555'
    const run = async (opts: {
      cron?: unknown
      payload?: Record<string, unknown>
      session?: Partial<SessionMetaRecord>
    }) => {
      const recordMilestone = vi
        .fn()
        .mockResolvedValue(
          recorded({ triggeredBy: `cron:${CRON_ID}`, visibilityRev: 0, visibilityAckedRev: -1, ...opts.session })
        )
      const get = vi.fn().mockResolvedValue(opts.cron ?? null)
      const notifySessions = vi.fn().mockResolvedValue(undefined)
      const deps = scopedDeps({
        session: { recordMilestone },
        cron: { get },
        visibilityPush: { notifySessions },
        events: { publish: vi.fn() }
      })
      const frame = eventSessionFrame()
      Object.assign(frame.payload as Record<string, unknown>, {
        channel: `cron:${CRON_ID}`,
        triggeredBy: `cron:${CRON_ID}`,
        conversationKind: 'channel',
        sourceBindingKind: 'local',
        ...opts.payload
      })
      await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)
      return { recordMilestone, get, notifySessions }
    }

    it('records the schedule its trigger names when it is the reporting agent’s', async () => {
      const { recordMilestone, get } = await run({ cron: { id: CRON_ID, orgId: ORG_ID, agentId: AGENT_ID } })
      expect(get).toHaveBeenCalledWith(ORG_ID, CRON_ID)
      expect(recordMilestone).toHaveBeenCalledWith(
        expect.objectContaining({
          classification: { visibility: 'schedule', ownerIdentity: null, source: 'default', cronId: CRON_ID }
        })
      )
    })

    it('leaves a run of ours whose trigger names no schedule of the agent to organization owners, never the organization', async () => {
      for (const cron of [null, { id: CRON_ID, orgId: ORG_ID, agentId: 'another-agent' }]) {
        const { recordMilestone } = await run({ cron, payload: { controlPlaneSchedule: true } })
        expect(recordMilestone).toHaveBeenCalledWith(
          expect.objectContaining({
            classification: { visibility: 'schedule', ownerIdentity: null, source: 'default', cronId: null }
          })
        )
      }
    })

    it('takes a meeting’s mark also under the conversation that asked for the meeting, and from nothing else there', async () => {
      const opened = await run({ payload: { meeting: true } })
      expect(opened.recordMilestone).toHaveBeenCalledWith(expect.objectContaining({ meeting: true }))
      const under = await run({ payload: { meeting: true, parentSessionId: 'session-parent' } })
      expect(under.recordMilestone).toHaveBeenCalledWith(expect.objectContaining({ meeting: true }))
      const task = await run({ payload: { parentSessionId: 'session-parent' } })
      expect(task.recordMilestone.mock.calls[0]![0]).not.toHaveProperty('meeting')
    })

    it('keeps a hand-authored schedule’s run org, since there is no schedule here to read an audience from', async () => {
      for (const triggeredBy of [`cron:${CRON_ID}`, 'cron:nightly-digest']) {
        const { recordMilestone } = await run({ payload: { triggeredBy, channel: triggeredBy } })
        expect(recordMilestone).toHaveBeenCalledWith(
          expect.objectContaining({ classification: { visibility: 'org', ownerIdentity: null, source: 'default' } })
        )
      }
    })

    it('keeps a provider-bound conversation’s audience for a run delivered there', async () => {
      const { recordMilestone } = await run({
        cron: { id: CRON_ID, orgId: ORG_ID, agentId: AGENT_ID },
        payload: { channel: 'C407', sourceBindingKind: undefined, conversationKind: undefined }
      })
      expect(recordMilestone).toHaveBeenCalledWith(
        expect.objectContaining({
          externalCandidate: { provider: 'slack', resolution: 'pending' },
          classification: { visibility: 'org', ownerIdentity: null, source: 'default' }
        })
      )
    })

    it('confirms the gate of a run, which its daemon starts excluded, once per revision', async () => {
      const first = await run({ cron: { id: CRON_ID, orgId: ORG_ID, agentId: AGENT_ID } })
      expect(first.notifySessions).toHaveBeenCalledWith([expect.objectContaining({ id: SESSION_ID })])
      const acked = await run({ session: { visibilityAckedRev: 0 } })
      expect(acked.notifySessions).not.toHaveBeenCalled()
    })
  })

  describe('a 1:1 DM is private only where its platform names people', () => {
    // Slack can match chat members; Telegram cannot.
    const platforms = {
      get: (id: string) => (id === 'slack' ? { chatMemberTenant: () => 'T1' } : id === 'telegram' ? {} : undefined)
    }
    async function classifyDm(platform: string, getExternalAccessPolicy: (...args: unknown[]) => Promise<unknown>) {
      const recordMilestone = vi.fn().mockResolvedValue(recorded())
      const policyRead = vi.fn(getExternalAccessPolicy)
      const deps = scopedDeps({
        session: { recordMilestone, getExternalAccessPolicy: policyRead },
        platforms,
        events: { publish: vi.fn() }
      })
      const frame = eventSessionFrame()
      Object.assign(frame.payload as Record<string, unknown>, {
        platform,
        channel: 'D1',
        conversationKind: 'dm',
        transportScope: 'S1',
        triggeredBy: 'U1'
      })
      await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)
      const [call] = recordMilestone.mock.calls[0] as [{ classification: unknown }]
      return { classification: call.classification, policyRead }
    }

    it('opens a Telegram DM to the org and keeps its sender as provenance', async () => {
      const { classification, policyRead } = await classifyDm('telegram', async () => null)
      expect(classification).toEqual({ visibility: 'org', ownerIdentity: 'telegram:S1:U1', source: 'default' })
      expect(policyRead).not.toHaveBeenCalled()
    })

    it('keeps a Slack DM private to its sender while session access sync is on', async () => {
      const { classification, policyRead } = await classifyDm('slack', async () => ({ state: 'enabled' }))
      expect(classification).toEqual({ visibility: 'private', ownerIdentity: 'slack:S1:U1', source: 'default' })
      expect(policyRead).toHaveBeenCalledWith(ORG_ID, 'slack')
    })

    it('opens a Slack DM to the org while session access sync is off', async () => {
      for (const policy of [{ state: 'disabled' }, null]) {
        const { classification } = await classifyDm('slack', async () => policy)
        expect(classification).toEqual({ visibility: 'org', ownerIdentity: 'slack:S1:U1', source: 'default' })
      }
    })

    it('keeps a Slack DM private when the sync state cannot be read', async () => {
      const { classification } = await classifyDm('slack', async () => {
        throw new Error('db unavailable')
      })
      expect(classification).toEqual({ visibility: 'private', ownerIdentity: 'slack:S1:U1', source: 'default' })
    })

    it('leaves a webchat conversation private to its owner', async () => {
      const recordMilestone = vi.fn().mockResolvedValue(recorded())
      const deps = scopedDeps({
        session: { recordMilestone, getExternalAccessPolicy: vi.fn(async () => null) },
        platforms,
        webchatConversation: { findOwner: vi.fn().mockResolvedValue('u1') },
        events: { publish: vi.fn() }
      })
      const frame = eventSessionFrame()
      Object.assign(frame.payload as Record<string, unknown>, {
        platform: 'webchat',
        channel: '0f0f0f0f-0000-4000-8000-0f0f0f0f0f0f',
        conversationKind: 'dm'
      })
      await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)
      expect(recordMilestone).toHaveBeenCalledWith(
        expect.objectContaining({
          classification: { visibility: 'private', ownerIdentity: 'user:u1', source: 'default' }
        })
      )
    })
  })

  describe('a WeChat DM belongs to the member who bound its bot', () => {
    const wechatBot = (platformConfig: Record<string, string>) => ({
      id: BOT_ID,
      orgId: ORG_ID,
      platform: 'wechat',
      platformConfig,
      revokedAt: null
    })
    async function classifyWeChatDm(listForAgent: () => Promise<unknown>, bot: unknown = null) {
      const recordMilestone = vi.fn().mockResolvedValue(recorded())
      const getBot = vi.fn().mockResolvedValue(bot)
      const deps = scopedDeps({
        platforms: buildCpPlatformRegistry([createWeChatCpProvider({})]),
        session: { recordMilestone, getExternalAccessPolicy: vi.fn(async () => null) },
        integration: { listForAgent: vi.fn(listForAgent) },
        bot: { get: getBot },
        events: { publish: vi.fn() }
      })
      const frame = eventSessionFrame()
      Object.assign(frame.payload as Record<string, unknown>, {
        platform: 'wechat',
        channel: 'dm:wx-user@im.wechat',
        conversationKind: 'dm',
        transportScope: 'ilink',
        triggeredBy: 'wx-user@im.wechat'
      })
      await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)
      const [call] = recordMilestone.mock.calls[0] as [{ classification: unknown }]
      return { classification: call.classification, getBot }
    }
    const integration = { id: INTEGRATION_ID, agentId: AGENT_ID, botId: BOT_ID, orgId: ORG_ID, platform: 'wechat' }

    it('keeps the DM private to the member who scanned the bot in', async () => {
      const bot = wechatBot({ wechatUserId: 'wx-user@im.wechat', boundMemberUserId: 'member-1' })
      const { classification, getBot } = await classifyWeChatDm(async () => [integration], bot)
      expect(classification).toEqual({ visibility: 'private', ownerIdentity: 'user:member-1', source: 'default' })
      expect(getBot).toHaveBeenCalledWith(ORG_ID, BOT_ID)
    })

    it('keeps the DM private to its sender when none of the agent’s bots binds that sender', async () => {
      const bot = wechatBot({ wechatUserId: 'someone-else@im.wechat', boundMemberUserId: 'member-1' })
      const { classification } = await classifyWeChatDm(async () => [integration], bot)
      expect(classification).toEqual({
        visibility: 'private',
        ownerIdentity: 'wechat:ilink:wx-user@im.wechat',
        source: 'default'
      })
    })

    it('reads only the agent’s own WeChat integrations in its org', async () => {
      const bot = wechatBot({ wechatUserId: 'wx-user@im.wechat', boundMemberUserId: 'member-1' })
      const others = [
        { ...integration, platform: 'slack' },
        { ...integration, orgId: 'org-2' }
      ]
      const { classification, getBot } = await classifyWeChatDm(async () => others, bot)
      expect(classification).toMatchObject({ visibility: 'private', ownerIdentity: 'wechat:ilink:wx-user@im.wechat' })
      expect(getBot).not.toHaveBeenCalled()
    })

    it('keeps the DM private when the binding cannot be read', async () => {
      const { classification } = await classifyWeChatDm(async () => {
        throw new Error('db unavailable')
      })
      expect(classification).toEqual({
        visibility: 'private',
        ownerIdentity: 'wechat:ilink:wx-user@im.wechat',
        source: 'default'
      })
    })
  })

  describe('a mail session belongs to the member its sender’s address is verified for', () => {
    const ALICE = 'alice@corp.example.test'
    const bot = { id: BOT_ID, orgId: ORG_ID, platform: 'email', externalAppId: 'helper@mail.example.test' }
    const integration = { id: INTEGRATION_ID, agentId: AGENT_ID, botId: BOT_ID, orgId: ORG_ID, platform: 'email' }
    async function classifyMail(
      kind: 'dm' | 'group_dm',
      memberByVerifiedEmail: (orgId: string, email: string) => Promise<{ userId: string } | null>,
      outside: {
        settings?: Record<string, string>
        holders?: (orgId: string, email: string) => Promise<unknown[]>
        active?: string[]
        triggeredBy?: string
      } = {}
    ) {
      const recordMilestone = vi.fn().mockResolvedValue(recorded())
      const deps = scopedDeps({
        platforms: buildCpPlatformRegistry([
          createEmailCpProvider({
            mailDomain: 'mail.example.test',
            memberByVerifiedEmail: memberByVerifiedEmail as never,
            verifiedEmailHolders: (outside.holders ??
              (async (orgId: string, email: string) => {
                const member = await memberByVerifiedEmail(orgId, email)
                return member ? [member] : []
              })) as never,
            activeMember: (async (_orgId: string, userId: string) =>
              (outside.active ?? ['member-adder']).includes(userId) ? { userId } : null) as never
          })
        ]),
        session: { recordMilestone, getExternalAccessPolicy: vi.fn(async () => null) },
        integration: { listForAgent: vi.fn(async () => [integration]) },
        bot: { get: vi.fn().mockResolvedValue({ ...bot, platformConfig: outside.settings ?? null }) },
        events: { publish: vi.fn() }
      })
      const frame = eventSessionFrame()
      Object.assign(frame.payload as Record<string, unknown>, {
        platform: 'email',
        channel: kind === 'dm' ? `dm:${ALICE}` : 'group:m1@corp.example.test',
        conversationKind: kind,
        transportScope: 'mail.example.test',
        triggeredBy: outside.triggeredBy ?? ALICE
      })
      await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)
      const [call] = recordMilestone.mock.calls[0] as [{ classification: unknown }]
      return call.classification
    }
    const verified = async (orgId: string, email: string) =>
      orgId === ORG_ID && email === ALICE ? { userId: 'member-1' } : null
    const tuple = `email:mail.example.test:${ALICE}`

    it('keeps a direct conversation and a group conversation private to that member', async () => {
      const owned = { visibility: 'private', ownerIdentity: 'user:member-1', source: 'default' }
      expect(await classifyMail('dm', verified)).toEqual(owned)
      expect(await classifyMail('group_dm', verified)).toEqual(owned)
    })

    it('keeps both private to the address, never the organization’s, when no member matches', async () => {
      const unowned = { visibility: 'private', ownerIdentity: tuple, source: 'default' }
      expect(await classifyMail('dm', async () => null)).toEqual(unowned)
      expect(await classifyMail('group_dm', async () => null)).toEqual(unowned)
    })

    it('keeps both private when the member cannot be read', async () => {
      const failing = async () => {
        throw new Error('db unavailable')
      }
      expect(await classifyMail('dm', failing)).toMatchObject({ visibility: 'private', ownerIdentity: tuple })
      expect(await classifyMail('group_dm', failing)).toMatchObject({ visibility: 'private', ownerIdentity: tuple })
    })

    it('keeps a started thread private to the member its session names, whatever the address’s setting (§5.3)', async () => {
      const stranger = async () => null
      const settings = { whoMayWrite: 'anyone', outsideSessions: 'org' }
      const owned = { visibility: 'private', ownerIdentity: 'user:member-2', source: 'default' }
      const named = { settings, active: ['member-2'], triggeredBy: 'user:member-2' }
      expect(await classifyMail('dm', stranger, named)).toEqual(owned)
      expect(await classifyMail('group_dm', stranger, named)).toEqual(owned)
      // A member no longer active owns nothing, and the row stays private, never the organization's.
      const gone = await classifyMail('group_dm', stranger, { ...named, active: [] })
      expect(gone).toMatchObject({ visibility: 'private' })
      expect(gone).not.toMatchObject({ ownerIdentity: 'user:member-2' })
    })

    describe('under Anyone, an outside sender’s session follows the address’s setting (email-integration.md §5.3)', () => {
      const stranger = async () => null
      const picked = { visibility: 'private', ownerIdentity: 'user:member-adder', source: 'default' }

      it('is seen by the agent’s editors by default, direct or group, and that stays so with no member to pick', async () => {
        const settings = { whoMayWrite: 'anyone' }
        const editors = { visibility: 'editors', ownerIdentity: tuple, source: 'default' }
        expect(await classifyMail('dm', stranger, { settings })).toEqual(editors)
        expect(await classifyMail('group_dm', stranger, { settings })).toEqual(editors)
        expect(await classifyMail('dm', stranger, { settings, active: [] })).toEqual(editors)
        const stored = { whoMayWrite: 'anyone', outsideSessions: 'editors' }
        expect(await classifyMail('dm', stranger, { settings: stored })).toEqual(editors)
      })

      it('is private to the picked member when the setting names one', async () => {
        const settings = { whoMayWrite: 'anyone', outsideSessions: 'user:member-adder' }
        expect(await classifyMail('dm', stranger, { settings })).toEqual(picked)
        expect(await classifyMail('group_dm', stranger, { settings })).toEqual(picked)
      })

      it('is the organization’s when the setting says so', async () => {
        const settings = { whoMayWrite: 'anyone', outsideSessions: 'org' }
        const org = { visibility: 'org', ownerIdentity: tuple, source: 'default' }
        expect(await classifyMail('dm', stranger, { settings })).toEqual(org)
        expect(await classifyMail('group_dm', stranger, { settings })).toEqual(org)
      })

      it('stays private to the address under Members, for a departed pick, or when no answer says it is outside', async () => {
        const unowned = { visibility: 'private', ownerIdentity: tuple, source: 'default' }
        expect(await classifyMail('dm', stranger, { settings: { whoMayWrite: 'members' } })).toEqual(unowned)
        const departed = { whoMayWrite: 'anyone', outsideSessions: 'user:member-adder' }
        expect(await classifyMail('dm', stranger, { settings: departed, active: [] })).toEqual(unowned)
        const failing = async () => {
          throw new Error('db unavailable')
        }
        const org = { whoMayWrite: 'anyone', outsideSessions: 'org' }
        expect(await classifyMail('dm', stranger, { settings: org, holders: failing })).toEqual(unowned)
        // Two members hold the address: it is nobody's, and not outside either.
        const two = async () => [{ userId: 'a' }, { userId: 'b' }]
        expect(await classifyMail('group_dm', stranger, { settings: org, holders: two })).toEqual(unowned)
      })
    })
  })

  it('binds a Slack audience only after validating its integration and workspace', async () => {
    const recordMilestone = vi.fn().mockResolvedValue(recorded())
    const deps = scopedDeps({
      session: { recordMilestone },
      integration: {
        get: vi.fn().mockResolvedValue({
          id: INTEGRATION_ID,
          agentId: AGENT_ID,
          botId: BOT_ID,
          orgId: 'org-1',
          platform: 'slack',
          status: 'active'
        })
      },
      bot: {
        get: vi.fn().mockResolvedValue({
          id: BOT_ID,
          orgId: 'org-1',
          platform: 'slack',
          workspaceId: 'T407',
          teamId: null,
          revokedAt: null
        })
      },
      events: { publish: vi.fn() }
    })
    const frame = eventSessionFrame()
    Object.assign(frame.payload as Record<string, unknown>, {
      externalOrigin: {
        provider: 'slack',
        realmKey: 'T407',
        resourceKind: 'conversation',
        resourceKey: 'C407',
        integrationId: INTEGRATION_ID
      }
    })

    await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(recordMilestone).toHaveBeenCalledWith(
      expect.objectContaining({
        externalCandidate: {
          provider: 'slack',
          resolution: 'settled',
          scope: {
            realmKey: 'T407',
            resourceKind: 'conversation',
            resourceKey: 'C407',
            credentialKind: 'bot',
            credentialId: BOT_ID
          }
        }
      })
    )
  })

  it('binds a Feishu/Lark audience to the registered Bot app', async () => {
    const recordMilestone = vi.fn().mockResolvedValue(recorded())
    const deps = scopedDeps({
      session: { recordMilestone },
      integration: {
        get: vi.fn().mockResolvedValue({
          id: INTEGRATION_ID,
          agentId: AGENT_ID,
          botId: BOT_ID,
          orgId: 'org-1',
          platform: 'feishu',
          status: 'active'
        })
      },
      bot: {
        get: vi.fn().mockResolvedValue({
          id: BOT_ID,
          orgId: 'org-1',
          platform: 'feishu',
          feishuRegion: 'lark',
          feishuAppId: 'cli_platform',
          revokedAt: null
        })
      },
      events: { publish: vi.fn() }
    })
    const frame = eventSessionFrame()
    Object.assign(frame.payload as Record<string, unknown>, {
      platform: 'feishu',
      channel: 'oc_chat',
      externalOrigin: {
        provider: 'feishu',
        realmKey: 'lark:cli_platform',
        resourceKind: 'conversation',
        resourceKey: 'oc_chat',
        integrationId: INTEGRATION_ID
      }
    })

    await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(recordMilestone).toHaveBeenCalledWith(
      expect.objectContaining({
        externalCandidate: {
          provider: 'feishu',
          resolution: 'settled',
          scope: {
            realmKey: 'lark:cli_platform',
            resourceKind: 'conversation',
            resourceKey: 'oc_chat',
            credentialKind: 'bot',
            credentialId: BOT_ID
          }
        }
      })
    )
  })

  it('binds a user-built Feishu/Lark app without matching the login App ID', async () => {
    const recordMilestone = vi.fn().mockResolvedValue(recorded())
    const deps = scopedDeps({
      session: { recordMilestone },
      integration: {
        get: vi.fn().mockResolvedValue({
          id: INTEGRATION_ID,
          agentId: AGENT_ID,
          botId: BOT_ID,
          orgId: 'org-1',
          platform: 'feishu',
          status: 'active'
        })
      },
      bot: {
        get: vi.fn().mockResolvedValue({
          id: BOT_ID,
          orgId: 'org-1',
          platform: 'feishu',
          feishuRegion: 'lark',
          feishuAppId: 'cli_custom',
          revokedAt: null
        })
      },
      events: { publish: vi.fn() }
    })
    const frame = eventSessionFrame()
    Object.assign(frame.payload as Record<string, unknown>, {
      platform: 'feishu',
      channel: 'oc_chat',
      externalOrigin: {
        provider: 'feishu',
        realmKey: 'lark:cli_custom',
        resourceKind: 'conversation',
        resourceKey: 'oc_chat',
        integrationId: INTEGRATION_ID
      }
    })

    await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(recordMilestone).toHaveBeenCalledWith(
      expect.objectContaining({
        externalCandidate: {
          provider: 'feishu',
          resolution: 'settled',
          scope: {
            realmKey: 'lark:cli_custom',
            resourceKind: 'conversation',
            resourceKey: 'oc_chat',
            credentialKind: 'bot',
            credentialId: BOT_ID
          }
        }
      })
    )
  })

  it('keeps a root shared Slack session from an older daemon as an unresolved candidate', async () => {
    const recordMilestone = vi.fn().mockResolvedValue(recorded())
    const deps = scopedDeps({
      session: { recordMilestone },
      events: { publish: vi.fn() }
    })

    await handleEventSession(eventSessionFrame(), { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(recordMilestone).toHaveBeenCalledWith(
      expect.objectContaining({ externalCandidate: { provider: 'slack', resolution: 'pending' } })
    )
  })

  it('does not treat an explicitly local platform-shaped session as a Slack candidate', async () => {
    const recordMilestone = vi.fn().mockResolvedValue(
      recorded({
        visibility: 'org',
        externalProvider: null,
        visibilityRev: 1,
        visibilityAckedRev: 0
      })
    )
    const deps = scopedDeps({
      session: { recordMilestone },
      events: { publish: vi.fn() }
    })
    const frame = eventSessionFrame()
    Object.assign(frame.payload as Record<string, unknown>, { sourceBindingKind: 'local' })

    await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    const milestone = recordMilestone.mock.calls[0]![0]
    expect(milestone).not.toHaveProperty('externalCandidate')
  })

  it('marks a forged Slack workspace binding invalid', async () => {
    const recordMilestone = vi.fn().mockResolvedValue(recorded())
    const deps = scopedDeps({
      session: { recordMilestone },
      integration: {
        get: vi.fn().mockResolvedValue({
          id: INTEGRATION_ID,
          agentId: AGENT_ID,
          botId: BOT_ID,
          orgId: 'org-1',
          platform: 'slack',
          status: 'active'
        })
      },
      bot: {
        get: vi.fn().mockResolvedValue({
          id: BOT_ID,
          orgId: 'org-1',
          platform: 'slack',
          workspaceId: 'T407',
          teamId: null,
          revokedAt: null
        })
      },
      events: { publish: vi.fn() }
    })
    const frame = eventSessionFrame()
    Object.assign(frame.payload as Record<string, unknown>, {
      externalOrigin: {
        provider: 'slack',
        realmKey: 'T-FORGED',
        resourceKind: 'conversation',
        resourceKey: 'C407',
        integrationId: INTEGRATION_ID
      }
    })

    await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(recordMilestone).toHaveBeenCalledWith(
      expect.objectContaining({ externalCandidate: { provider: 'slack', resolution: 'invalid' } })
    )
  })

  it.each(['valid', 'other-host', 'other-project', 'other-org', 'stale-hook'])(
    'fences a GitLab audience against its accepted run and project binding: %s',
    async (scenario) => {
      const recordMilestone = vi.fn().mockResolvedValue(recorded())
      const deps = scopedDeps({
        session: { recordMilestone },
        hook: {
          get: vi.fn().mockResolvedValue({
            kind: 'gitlab',
            agentId: AGENT_ID,
            repoId: scenario === 'other-project' ? 999n : 123n,
            configRevision: 1n
          }),
          getRun: vi.fn().mockResolvedValue({
            orgId: scenario === 'other-org' ? 'other' : ORG_ID,
            agentId: AGENT_ID,
            configRevision: scenario === 'stale-hook' ? 2n : 1n
          })
        },
        gitlabBaseUrl: 'https://gitlab.example.test',
        gitlabProjectBinding: { byProject: vi.fn().mockResolvedValue({ id: 'binding' }) },
        events: { publish: vi.fn() }
      })
      const frame = eventSessionFrame()
      Object.assign(frame.payload as Record<string, unknown>, {
        externalOrigin: {
          provider: 'gitlab',
          realmKey: scenario === 'other-host' ? 'https://other.example.test' : 'https://gitlab.example.test',
          resourceKind: 'repository',
          resourceKey: '123',
          hookId: HOOK_ID,
          deliveryKey: 'delivery-1'
        }
      })
      await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)
      expect(recordMilestone).toHaveBeenCalledWith(
        expect.objectContaining({
          externalCandidate: expect.objectContaining({
            provider: 'gitlab',
            resolution: scenario === 'valid' ? 'settled' : 'invalid',
            ...(scenario === 'valid'
              ? {
                  scope: {
                    realmKey: 'https://gitlab.example.test',
                    resourceKind: 'repository',
                    resourceKey: '123',
                    credentialKind: 'gitlab_project_binding',
                    credentialId: 'binding'
                  }
                }
              : {})
          })
        })
      )
    }
  )

  it('binds a GitHub audience only to the accepted delivery snapshot and installation claim', async () => {
    const recordMilestone = vi.fn().mockResolvedValue(recorded())
    const deps = scopedDeps({
      session: { recordMilestone },
      hook: {
        getRun: vi.fn().mockResolvedValue({
          orgId: 'org-1',
          agentId: AGENT_ID,
          repoId: 123n,
          repoFullName: 'acme/repo',
          sourceInstallationId: 456n
        })
      },
      githubInstallation: {
        getByInstallationId: vi.fn().mockResolvedValue({
          id: GITHUB_INSTALLATION_ROW_ID,
          orgId: 'org-1'
        })
      },
      events: { publish: vi.fn() }
    })
    const frame = eventSessionFrame()
    Object.assign(frame.payload as Record<string, unknown>, {
      externalOrigin: {
        provider: 'github',
        realmKey: 'github.com',
        resourceKind: 'repository',
        resourceKey: '123',
        hookId: HOOK_ID,
        deliveryKey: 'delivery-1',
        sourceInstallationId: '456',
        repoFullName: 'acme/repo'
      }
    })

    await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(recordMilestone).toHaveBeenCalledWith(
      expect.objectContaining({
        externalCandidate: {
          provider: 'github',
          resolution: 'settled',
          scope: {
            realmKey: 'github.com',
            resourceKind: 'repository',
            resourceKey: '123',
            credentialKind: 'github_installation',
            credentialId: GITHUB_INSTALLATION_ROW_ID
          }
        }
      })
    )
  })

  it('rejects a GitHub audience that differs from the accepted delivery snapshot', async () => {
    const recordMilestone = vi.fn().mockResolvedValue(recorded())
    const getByInstallationId = vi.fn()
    const deps = scopedDeps({
      session: { recordMilestone },
      hook: {
        getRun: vi.fn().mockResolvedValue({
          orgId: 'org-1',
          agentId: AGENT_ID,
          repoId: 999n,
          repoFullName: 'acme/repo',
          sourceInstallationId: 456n
        })
      },
      githubInstallation: { getByInstallationId },
      events: { publish: vi.fn() }
    })
    const frame = eventSessionFrame()
    Object.assign(frame.payload as Record<string, unknown>, {
      externalOrigin: {
        provider: 'github',
        realmKey: 'github.com',
        resourceKind: 'repository',
        resourceKey: '123',
        hookId: HOOK_ID,
        deliveryKey: 'delivery-1',
        sourceInstallationId: '456',
        repoFullName: 'acme/repo'
      }
    })

    await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(recordMilestone).toHaveBeenCalledWith(
      expect.objectContaining({ externalCandidate: { provider: 'github', resolution: 'invalid' } })
    )
    expect(getByInstallationId).not.toHaveBeenCalled()
  })

  it('keeps a GitHub hook session from an older daemon unresolved', async () => {
    const recordMilestone = vi.fn().mockResolvedValue(recorded())
    const deps = scopedDeps({
      session: { recordMilestone },
      hook: {
        get: vi.fn().mockResolvedValue({ kind: 'github', agentId: AGENT_ID })
      },
      events: { publish: vi.fn() }
    })
    const frame = eventSessionFrame()
    Object.assign(frame.payload as Record<string, unknown>, {
      platform: 'hook',
      channel: HOOK_ID,
      triggeredBy: `hook:${HOOK_ID}`
    })

    await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(recordMilestone).toHaveBeenCalledWith(
      expect.objectContaining({ externalCandidate: { provider: 'github', resolution: 'pending' } })
    )
  })

  it('inherits a hook A2A child audience without querying its synthetic channel as a hook id', async () => {
    const recordMilestone = vi.fn().mockResolvedValue(recorded({ parentSessionId: SessionId('parent-session') }))
    const get = vi.fn().mockRejectedValue(new Error('synthetic channel reached HookRepo'))
    const replyTo = vi.fn()
    const sendError = vi.fn()
    const deps = scopedDeps({
      session: { recordMilestone },
      hook: { get },
      events: { publish: vi.fn() }
    })
    const frame = eventSessionFrame('event/session-sync')
    Object.assign(frame.payload as Record<string, unknown>, {
      platform: 'hook',
      channel: `a2a:${AGENT_ID}`,
      parentSessionId: 'parent-session',
      triggeredBy: undefined
    })

    await handleEventSessionSync(
      frame,
      { daemonId: DAEMON_ID, orgId: ORG_ID, replyTo, sendError } as unknown as DaemonConnection,
      deps
    )

    expect(get).not.toHaveBeenCalled()
    expect(recordMilestone).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSessionId: 'parent-session',
        classification: expect.objectContaining({ inherit: true })
      })
    )
    expect(recordMilestone.mock.calls[0]![0].externalCandidate).toBeUndefined()
    expect(replyTo).toHaveBeenCalledWith(frame, 'ack', { ok: true })
    expect(sendError).not.toHaveBeenCalled()
  })

  it('treats a non-UUID legacy hook coordinate as a miss', async () => {
    const recordMilestone = vi.fn().mockResolvedValue(recorded())
    const get = vi.fn().mockRejectedValue(new Error('invalid hook id reached Prisma'))
    const deps = scopedDeps({
      session: { recordMilestone },
      hook: { get },
      events: { publish: vi.fn() }
    })
    const frame = eventSessionFrame()
    Object.assign(frame.payload as Record<string, unknown>, {
      platform: 'hook',
      channel: `a2a:${AGENT_ID}`,
      triggeredBy: undefined
    })

    await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(get).not.toHaveBeenCalled()
    expect(recordMilestone.mock.calls[0]![0].externalCandidate).toBeUndefined()
  })

  it('pokes the session-access warmer only after the commit-then-publish point', async () => {
    const order: string[] = []
    const poke = vi.fn(() => {
      order.push('poke')
    })
    const recordMilestone = vi.fn().mockResolvedValue(
      recorded({
        orgId: 'org-1' as SessionMetaRecord['orgId'],
        visibility: 'external',
        externalScopeId: 'scope-1'
      })
    )
    const deps = scopedDeps({
      session: { recordMilestone },
      events: { publish: vi.fn(() => order.push('publish')) },
      sessionAccessWarmer: { poke }
    })

    await handleEventSession(eventSessionFrame(), { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(order).toEqual(['publish', 'poke'])
    expect(poke).toHaveBeenCalledWith('org-1', 'scope-1')
  })

  it('does not poke the warmer for a non-external milestone', async () => {
    const poke = vi.fn()
    const deps = scopedDeps({
      session: {
        recordMilestone: vi.fn().mockResolvedValue(recorded({ visibility: 'org', externalScopeId: null }))
      },
      events: { publish: vi.fn() },
      sessionAccessWarmer: { poke }
    })

    await handleEventSession(eventSessionFrame(), { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(poke).not.toHaveBeenCalled()
  })

  // §4.2(6): a CP restart drains daemon outboxes as `event/session-sync` — one
  // frame per active session, against cold cooldown state. Replays never poke.
  it('never pokes the warmer from a replayed event/session-sync snapshot', async () => {
    const poke = vi.fn()
    const deps = scopedDeps({
      session: {
        recordMilestone: vi.fn().mockResolvedValue(
          recorded({
            orgId: 'org-1' as SessionMetaRecord['orgId'],
            visibility: 'external',
            externalScopeId: 'scope-1'
          })
        )
      },
      events: { publish: vi.fn() },
      sessionAccessWarmer: { poke }
    })

    await handleEventSessionSync(
      eventSessionFrame('event/session-sync'),
      { daemonId: DAEMON_ID, orgId: ORG_ID, replyTo: vi.fn(), sendError: vi.fn() } as unknown as DaemonConnection,
      deps
    )

    expect(poke).not.toHaveBeenCalled()
  })

  it('captures PR ownership only from the exact session lifecycle snapshot', async () => {
    const trackSession = vi.fn()
    const deps = scopedDeps({
      session: { recordMilestone: vi.fn().mockResolvedValue(recorded({ phase: 'end' })) },
      events: { publish: vi.fn() },
      pullRequestFeedback: { trackSession }
    })

    await handleEventSession(eventSessionFrame(), { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)
    expect(trackSession).toHaveBeenCalledOnce()

    trackSession.mockClear()
    await handleEventSessionSync(
      eventSessionFrame('event/session-sync'),
      { daemonId: DAEMON_ID, orgId: ORG_ID, replyTo: vi.fn(), sendError: vi.fn() } as unknown as DaemonConnection,
      deps
    )
    expect(trackSession).toHaveBeenCalledOnce()
  })

  it('does not publish when persistence fails', async () => {
    const failure = new Error('write failed')
    const publish = vi.fn()
    const deps = scopedDeps({
      session: { recordMilestone: vi.fn().mockRejectedValue(failure) },
      events: { publish }
    })

    await expect(
      handleEventSession(eventSessionFrame(), { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)
    ).rejects.toBe(failure)
    expect(publish).not.toHaveBeenCalled()
  })

  it('does not publish a milestone rejected by the session ownership fence', async () => {
    const publish = vi.fn()
    const deps = scopedDeps({
      session: { recordMilestone: vi.fn().mockResolvedValue({ recorded: false, session: null, settled: [] }) },
      events: { publish }
    })

    await handleEventSession(eventSessionFrame(), { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(publish).not.toHaveBeenCalled()
  })

  it.each(['end', 'problem'] as const)(
    'releases the Computer leases of a turn that ends with %s, at its daemon-clock stamp',
    async (phase) => {
      const sessionEnded = vi.fn().mockResolvedValue(1)
      const deps = scopedDeps({
        session: { recordMilestone: vi.fn().mockResolvedValue(recorded()) },
        events: { publish: vi.fn() },
        computerLeases: { sessionEnded }
      })
      const base = eventSessionFrame()
      const frame = { ...base, payload: { ...(base.payload as Record<string, unknown>), phase } } as AnyFrame
      await handleEventSession(frame, { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)
      expect(sessionEnded).toHaveBeenCalledWith(SESSION_ID, AGENT_ID, Date.parse('2026-07-10T00:00:00.000Z'))
    }
  )

  it('keeps Computer leases through a start or plan milestone', async () => {
    const sessionEnded = vi.fn()
    const deps = scopedDeps({
      session: { recordMilestone: vi.fn().mockResolvedValue(recorded()) },
      events: { publish: vi.fn() },
      computerLeases: { sessionEnded }
    })
    await handleEventSession(eventSessionFrame(), { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)
    expect(sessionEnded).not.toHaveBeenCalled()
  })

  it('drops a milestone for an agent not placed on the reporting daemon', async () => {
    const release = vi.fn()
    const recordMilestone = vi.fn()
    const publish = vi.fn()
    const deps = scopedDeps({
      agent: { get: vi.fn().mockResolvedValue({ daemonId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }) },
      agentMutations: { tryBeginMutation: vi.fn(() => release) },
      session: { recordMilestone },
      events: { publish }
    })

    await handleEventSession(eventSessionFrame(), { daemonId: DAEMON_ID, orgId: ORG_ID } as DaemonConnection, deps)

    expect(recordMilestone).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
  })
})
