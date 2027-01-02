import { describe, it, expect, beforeEach, vi } from 'vitest'
import { HttpBotOrchestrator } from './httpBot.js'
import { AgentDelivery } from './agentDelivery.js'
import type { PlacementResolver } from './placementResolver.js'
import type { GatedDmSeedResolver } from './linkedDm.js'
import { RelayRegistry, type RelayChannel } from '../ws/relay-registry.js'
import {
  DECISION_ROUTING_FORWARD_V1_FEATURE,
  DECISION_ROUTING_V1_FEATURE,
  DECISION_TRIGGER_V1_FEATURE,
  OWNER_DEFAULT_DECISION_V1_FEATURE,
  SESSION_MODE_AUTO_V1_FEATURE,
  type DecisionBundleDefinition,
  type IntegrationSpec,
  type RcBotAssign,
  type RcRoutes,
  type RelayCpFrameType
} from '@agentconnect.md/protocol'
import { AgentId, BotId, DaemonId, IntegrationId, OrgId } from '../domain/ids.js'
import { openConversationSessionMode, openConversationTrigger } from '../domain/conversation-defaults.js'
import type {
  BotRepo,
  BotRecord,
  BotCredentialCheck,
  BotRevocationRecord,
  BotSecretMaterial,
  BotSecretStore,
  BotCredentialWriter,
  IntegrationRepo,
  IntegrationRecord,
  IntegrationChannelRepo,
  IntegrationChannelRecord,
  AgentRepo,
  AgentRecord,
  ThreadAffinityStore,
  SessionRepo,
  BotDecisionRoutingRecord
} from '../persistence/ports.js'
import type { CpPlatformProvider } from '../platforms/provider.js'
import { buildCpPlatformRegistry } from '../platforms/registry.js'
import { createSlackCpProvider } from '../platforms/slack/provider.js'
import { createTelegramCpProvider } from '../platforms/telegram/provider.js'
import { createDiscordCpProvider } from '../platforms/discord/provider.js'
import { createFeishuCpProvider } from '../platforms/feishu/provider.js'
import { createGoogleChatCpProvider } from '../platforms/googlechat/provider.js'

// §9: both `rc/bot-assign` bags and every send-only spec payload come from the
// platform provider. Offline stubs — the projectors reach no provider API.
const PLATFORMS = buildCpPlatformRegistry([
  createSlackCpProvider({}),
  createTelegramCpProvider({ verifyBot: async () => ({ status: 'unreachable' }) }),
  createDiscordCpProvider({ ensureMessageContentIntent: async () => 'ready' }),
  createFeishuCpProvider({})
])

// ── ids ──────────────────────────────────────────────────────────────────────
const ORG = OrgId('11111111-1111-4111-8111-111111111111')
const BOT = BotId('22222222-2222-4222-8222-222222222222')
const OTHER_BOT = BotId('22222222-2222-4222-8222-222222222223')
const RELAY = '55555555-5555-4555-8555-555555555555'
const D1 = '33333333-3333-4333-8333-333333333331'
const D2 = '33333333-3333-4333-8333-333333333332'
const ALICE = AgentId('44444444-4444-4444-8444-444444444441')
const BOB = AgentId('44444444-4444-4444-8444-444444444442')
const INT_A = IntegrationId('66666666-6666-4666-8666-666666666661')
const INT_B = IntegrationId('66666666-6666-4666-8666-666666666662')

// ── a recording relay channel + a control-sender spy ──────────────────────────
class FakeChannel implements RelayChannel {
  sends: { type: RelayCpFrameType; payload: unknown }[] = []
  constructor(
    readonly relayId: string,
    readonly features?: readonly string[]
  ) {}
  send(type: RelayCpFrameType, payload: unknown): void {
    this.sends.push({ type, payload })
  }
  close(): void {}
}

function bot(over: Partial<BotRecord> = {}): BotRecord {
  return {
    id: BOT,
    orgId: ORG,
    platform: 'slack',
    name: 'support-bot',
    prebuilt: false,
    slackAppId: null,
    teamId: null,
    botUserId: null,
    revokedAt: null,
    credentialRevision: 1,
    credentialInstalledAt: null,
    discordAppId: null,
    shareable: true,
    transport: 'http',
    createdBy: null,
    lastUsedAt: null,
    lastAgentName: null,
    agentIds: [ALICE, BOB],
    inUseByAgentId: null,
    createdAt: new Date(0),
    ...over
  } as BotRecord
}

function integration(id: IntegrationId, agentId: AgentId): IntegrationRecord {
  return {
    id,
    orgId: ORG,
    agentId,
    botId: BOT,
    platform: 'slack',
    name: 'support-bot',
    status: 'active',
    createdAt: new Date(0)
  }
}

function agent(id: AgentId, name: string, daemonId: string | null): AgentRecord {
  // Only the fields the orchestrator reads.
  return { id, name, daemonId } as unknown as AgentRecord
}

function channel(over: Partial<IntegrationChannelRecord>): IntegrationChannelRecord {
  return {
    integrationId: INT_B,
    channelId: 'C1',
    name: '#deploys',
    isPrivate: false,
    kind: 'channel',
    trigger: 'mention',
    dmUserId: null,
    sessionMode: 'createNew',
    blockedBotSenders: [],
    triggerChosen: false,
    decisionBinding: null,
    decisionNeedsReview: false,
    decisionDefinition: null,
    agentId: null,
    ...over
  } as IntegrationChannelRecord
}

describe('HttpBotOrchestrator — attributed route compilation (§10)', () => {
  let relayReg: RelayRegistry
  let ch: FakeChannel
  let botRow: BotRecord
  let siblingBots: BotRecord[]
  let integrations: IntegrationRecord[]
  let channels: IntegrationChannelRecord[]
  let upserts: {
    daemonId: string
    spec: { platform: string; core?: { mode?: string }; config?: unknown }
  }[]
  let secretMaterial: BotSecretMaterial
  // Drives the SessionRepo.findThreadOwner fallback in lookupThread (null = no daemon session).
  // The AGENT alone: which member serves it is resolved live, so a pool agent resolves too.
  let threadOwner: { agentId: string } | null
  let threadOwnerLookup: { botId: BotId; channel: string; thread: string } | null
  // §14: agents whose AgentRepo.get returns visibility 'restricted' (⇒ gated).
  let gatedAgents: Set<string>
  // Agents switched into assistant mode, which keys their places on one session and gates nothing (#2979 B7).
  let assistantAgents: Set<string>
  // Agents reported with no daemonId — not placed, so they compile no routes.
  let unplacedAgents: Set<string>
  // Drives ThreadAffinityStore.get (null = affinity miss → SessionMeta fallback).
  let threadBinding: { agentId: AgentId; daemonId: DaemonId } | null
  let threadParticipants: Awaited<ReturnType<ThreadAffinityStore['participantsForBot']>>
  // revokeBot recordings: the Bot revocation stamp + integration/remove pushes.
  let botRevokedAt: Date | null
  // What the committed revocation recorded, and every credential check the repo was asked to apply.
  let botRevocation: BotRevocationRecord | null
  let credentialChecks: (BotCredentialCheck & { relayId: string })[]
  let removals: { daemonId: string; integrationId: string }[]
  // One-shot barrier for deterministic channel-mutation concurrency tests.
  let blockNextChannelList: (() => Promise<void>) | null
  // When set, `bots.get` reports a BUMPED generation from its second call on —
  // a re-install landing between revokeBot's commit and its external effects.
  let bumpRevisionAfterFirstGet: boolean
  // Operator-facing diagnostics the orchestrator emitted — the completeness
  // gate's message and its bindings ARE the contract for an operator debugging
  // "why is my bot not receiving anything".
  let warns: { bindings: Record<string, unknown>; message: string }[]
  // What each daemon advertised (ControlSender.daemonFeatures) and the Decisions the channel join resolves.
  let daemonFeatures: Record<string, readonly string[]>
  let decisionDefinitions: Record<string, DecisionBundleDefinition>
  // The bot router, READY daemons, stored Daemon.createdAt, and extra duty holders per agent.
  let routingRecord: BotDecisionRoutingRecord | null
  let liveDaemons: Set<string>
  let daemonCreatedAt: Record<string, number>
  let dutyHolders: Record<string, string[]>

  /** `placement` stands in for the duty ledger: absent ⇒ placement alone, which is what every
   *  expectation predating the pool was written against. */
  function makeOrch(
    platforms = PLATFORMS,
    placement?: Pick<PlacementResolver, 'routableDaemon'> & Partial<Pick<PlacementResolver, 'dispatchDaemon'>>,
    gatedDmSeeds?: GatedDmSeedResolver
  ): HttpBotOrchestrator {
    const agents: Record<string, AgentRecord> = {
      [ALICE]: agent(ALICE, 'alice', unplacedAgents.has(ALICE) ? null : D1),
      [BOB]: agent(BOB, 'bob', unplacedAgents.has(BOB) ? null : D2)
    }
    let getCalls = 0
    const bots: Pick<
      BotRepo,
      'getUnscoped' | 'listForOrg' | 'listHttpActive' | 'revokeIfCurrent' | 'recordCredentialCheck'
    > = {
      getUnscoped: async () => {
        getCalls += 1
        if (bumpRevisionAfterFirstGet && getCalls > 1) {
          return { ...botRow, credentialRevision: botRow.credentialRevision + 1 }
        }
        return botRow
      },
      listForOrg: async () => [botRow, ...siblingBots],
      listHttpActive: async () => [botRow],
      // Mirrors the SQL CAS: both arms conjunctive, each skipped when the report
      // didn't carry it, and `credentialInstalledAt: null` passes the time arm.
      revokeIfCurrent: async (_id, at, fence, record) => {
        if (fence.revision !== undefined && fence.revision !== botRow.credentialRevision) return false
        if (fence.eventAt && botRow.credentialInstalledAt && botRow.credentialInstalledAt >= fence.eventAt) return false
        botRevokedAt = at
        botRevocation = record
        return true
      },
      // The revision CAS alone; the mark's own semantics are the repository's and are covered against Postgres.
      recordCredentialCheck: async (_id, relayId, check) => {
        credentialChecks.push({ relayId, ...check })
        return check.revision === botRow.credentialRevision
      }
    }
    const botSecret: Pick<BotSecretStore, 'get'> = {
      get: async () => secretMaterial
    }
    const threads: ThreadAffinityStore = {
      upsert: async () => {},
      get: async () => threadBinding,
      listForBot: async () => [],
      upsertParticipant: async (_botId, sessionKey, agentId, daemonId) => {
        const current = threadParticipants.find((p) => p.sessionKey === sessionKey && p.agentId === agentId)
        if (current) current.daemonId = daemonId
        else threadParticipants.push({ sessionKey, agentId, daemonId })
      },
      participants: async (_botId, sessionKey) =>
        threadParticipants
          .filter((participant) => participant.sessionKey === sessionKey)
          .map(({ agentId, daemonId }) => ({ agentId, daemonId })),
      participantsForBot: async () => threadParticipants
    }
    const intRepo: Pick<IntegrationRepo, 'listForBot' | 'markRevokedForBot'> = {
      listForBot: async () => integrations.filter((i) => i.status === 'active'),
      markRevokedForBot: async () => {
        const flipped = integrations.filter((i) => i.status === 'active')
        for (const i of flipped) i.status = 'revoked'
        return flipped.map((i) => i.id)
      }
    }
    const chRepo: Pick<
      IntegrationChannelRepo,
      | 'listForBot'
      | 'replaceSnapshot'
      | 'setAgent'
      | 'setTrigger'
      | 'setSessionMode'
      | 'setBlockedBotSenders'
      | 'upsertAgent'
      | 'upsertConversation'
    > = {
      listForBot: async () => {
        const block = blockNextChannelList
        blockNextChannelList = null
        if (block) await block()
        return channels
      },
      replaceSnapshot: async (integrationId, reported, opts) => {
        channels = channels.filter(
          (row) => row.integrationId !== integrationId || reported.some((candidate) => candidate.id === row.channelId)
        )
        for (const candidate of reported) {
          let row = channels.find((item) => item.integrationId === integrationId && item.channelId === candidate.id)
          if (!row) {
            row = channel({
              integrationId,
              channelId: candidate.id,
              trigger: opts?.defaultTrigger ?? openConversationTrigger(candidate),
              sessionMode: openConversationSessionMode(candidate, opts?.autoKinds),
              externalReason: candidate.externalReason ?? null
            })
            channels.push(row)
          }
          row.name = candidate.name ?? null
          row.isPrivate = candidate.isPrivate ?? false
        }
        return { externalChanged: false }
      },
      setAgent: async (integrationId, channelId, agentId) => {
        const row = channels.find((c) => c.integrationId === integrationId && c.channelId === channelId)
        if (!row) return null
        row.agentId = agentId
        return row
      },
      setBlockedBotSenders: async (integrationId, channelId, senders) => {
        const row = channels.find((c) => c.integrationId === integrationId && c.channelId === channelId)
        if (!row) return null
        row.blockedBotSenders = senders
        return row
      },
      setSessionMode: async (integrationId, channelId, sessionMode) => {
        const row = channels.find((c) => c.integrationId === integrationId && c.channelId === channelId)
        if (!row) return null
        row.sessionMode = sessionMode
        return row
      },
      setTrigger: async (integrationId, channelId, activation, opts) => {
        const row = channels.find((c) => c.integrationId === integrationId && c.channelId === channelId)
        if (!row) return null
        row.trigger = activation.trigger
        // One write for the trigger and its binding, exactly like the repo; the definition is the join.
        row.decisionBinding = activation.trigger === 'decision' ? activation.decisionBinding : null
        row.decisionNeedsReview = activation.trigger === 'decision' ? activation.decisionNeedsReview : false
        row.decisionDefinition =
          activation.trigger === 'decision' && activation.decisionBinding.type === 'gate'
            ? (decisionDefinitions[activation.decisionBinding.decisionId] ?? null)
            : null
        // Set-only, exactly like the repo: a decision does not expire.
        if (opts?.chosen) row.triggerChosen = true
        return row
      },
      upsertConversation: async (integrationId, conversation, opts) => {
        let row = channels.find((c) => c.integrationId === integrationId && c.channelId === conversation.id)
        if (!row) {
          row = channel({
            integrationId,
            channelId: conversation.id,
            name: conversation.name ?? null,
            kind: conversation.kind ?? 'channel',
            dmUserId: conversation.dmUserId ?? null,
            externalReason: conversation.externalReason ?? null,
            trigger: opts?.defaultTrigger ?? openConversationTrigger(conversation),
            sessionMode: openConversationSessionMode(conversation, opts?.autoKinds)
          })
          channels.push(row)
        } else {
          if (conversation.name) row.name = conversation.name
          if (conversation.dmUserId) row.dmUserId = conversation.dmUserId
        }
        return row
      },
      upsertAgent: async (integrationId, channelId, agentId, opts) => {
        let row = channels.find((c) => c.integrationId === integrationId && c.channelId === channelId)
        if (!row) {
          row = channel({ integrationId, channelId, agentId, trigger: opts?.defaultTrigger ?? 'mention' })
          channels.push(row)
        } else row.agentId = agentId
        return row
      }
    }
    const agentRepo: Pick<AgentRepo, 'getUnscoped'> = {
      getUnscoped: async (id) => {
        const a = agents[id]
        if (!a) return null
        return {
          ...a,
          visibility: gatedAgents.has(id) ? 'restricted' : 'org',
          ...(assistantAgents.has(id) ? { assistantMode: { enabled: true } } : {})
        } as AgentRecord
      }
    }
    const control = {
      daemonFeatures: (daemonId: string) => daemonFeatures[daemonId],
      daemonLive: (daemonId: string) => liveDaemons.has(daemonId),
      integrationUpsert: async (daemonId: string, spec: unknown) =>
        void upserts.push({ daemonId, spec: spec as never }),
      integrationRemove: async (daemonId: string, r: { integrationId: string }) =>
        void removals.push({ daemonId, integrationId: r.integrationId })
    }
    const sessions: Pick<SessionRepo, 'findThreadOwner' | 'getExternalAccessPolicy'> = {
      findThreadOwner: async (botId, channel, thread) => {
        threadOwnerLookup = { botId, channel, thread }
        return threadOwner
      },
      getExternalAccessPolicy: async () => null
    }
    // The credential writer is the transaction owner in prod; here it stands in
    // for that one atomic step — CAS, then (only if it applied) the integration
    // flip, which is exactly what the real transaction commits together.
    const botCredential: BotCredentialWriter = {
      install: async () => {
        botRow = { ...botRow, credentialRevision: botRow.credentialRevision + 1 }
        return botRow.credentialRevision
      },
      restampSigningSecret: async () => null,
      revoke: async (id, at, fence, record) => {
        const applied = await bots.revokeIfCurrent!(id, at, fence, record)
        if (!applied) return { applied: false, integrationIds: [] }
        return {
          applied: true,
          integrationIds: await intRepo.markRevokedForBot!(id, botRow.credentialRevision)
        }
      }
    }
    return new HttpBotOrchestrator(
      bots as BotRepo,
      botSecret as BotSecretStore,
      botCredential,
      intRepo as IntegrationRepo,
      chRepo as IntegrationChannelRepo,
      agentRepo as AgentRepo,
      relayReg,
      control as never,
      threads,
      sessions as SessionRepo,
      { listForPlatform: async () => [] },
      {
        info() {},
        warn(bindings: Record<string, unknown>, message: string) {
          warns.push({ bindings, message })
        },
        debug() {}
      },
      platforms,
      // No duty ledger wired ⇒ the delivery set is the placement alone, which is
      // exactly what every expectation in this file was written against.
      new AgentDelivery({
        control: control as never,
        specs: undefined as never,
        ...(Object.keys(dutyHolders).length > 0
          ? {
              placement: {
                servingDaemons: async (a: { id: string; daemonId?: string | null }) => [
                  ...(a.daemonId ? [a.daemonId] : []),
                  ...(dutyHolders[a.id] ?? [])
                ]
              } as never
            }
          : {})
      }),
      // No live member to rendezvous at unless a test names one: dispatch falls back to the routable member.
      placement ? { dispatchDaemon: placement.routableDaemon, ...placement } : undefined,
      gatedDmSeeds,
      {
        routings: {
          getUnscoped: async () => routingRecord,
          save: async () => {
            throw new Error('not used')
          }
        },
        daemons: {
          getUnscoped: async (id) =>
            daemonCreatedAt[id] === undefined ? null : ({ createdAt: new Date(daemonCreatedAt[id]!) } as never)
        }
      },
      { slugById: async (orgId) => (orgId === ORG ? 'example-org' : null) }
    )
  }

  beforeEach(() => {
    relayReg = new RelayRegistry()
    ch = new FakeChannel(RELAY)
    relayReg.add(ch)
    botRow = bot()
    siblingBots = []
    integrations = [integration(INT_A, ALICE), integration(INT_B, BOB)]
    channels = [channel({ integrationId: INT_B, channelId: 'C1', agentId: BOB, trigger: 'mention' })]
    upserts = []
    secretMaterial = { botToken: 'xoxb-x', appToken: 'xapp-x', signingSecret: 'shh-x' }
    threadOwner = null
    threadOwnerLookup = null
    gatedAgents = new Set()
    assistantAgents = new Set()
    unplacedAgents = new Set()
    threadBinding = null
    threadParticipants = []
    blockNextChannelList = null
    bumpRevisionAfterFirstGet = false
    botRevokedAt = null
    botRevocation = null
    credentialChecks = []
    removals = []
    warns = []
    daemonFeatures = {}
    decisionDefinitions = {}
    routingRecord = null
    liveDaemons = new Set()
    daemonCreatedAt = {}
    dutyHolders = {}
  })

  describe('lookupThread — SessionMeta fallback on affinity miss (§7.2 case 2a)', () => {
    const SK = 'C1/1784297789.871789' // sessionKeyOf({channel:'C1', thread:'1784297789.871789'})

    // The fake ThreadAffinityStore.get always returns null, so every lookup here exercises the
    // fallback: a daemon-created thread (an agent's own channel-root post) that never went through
    // the relay's REPORT leg is still resolved from the daemon-reported SessionMeta.
    it('falls back to the daemon-reported SessionMeta owner (channel/thread parsed from sessionKey)', async () => {
      const orch = makeOrch()
      threadOwner = { agentId: ALICE }
      const res = await orch.lookupThread({ botId: BOT, sessionKey: SK })
      expect(res).toEqual({
        botId: BOT,
        sessionKey: SK,
        target: { agentId: ALICE, daemonId: D1 },
        participants: [{ agentId: ALICE, daemonId: D1 }]
      })
      expect(threadOwnerLookup).toEqual({ botId: BOT, channel: 'C1', thread: '1784297789.871789' })
    })

    it('resolves a POOL owner through the placement resolver, which the agent row cannot name', async () => {
      // The blind spot: the lookup used to require a non-null `agent.daemonId`, so a pool agent —
      // placed on a set, naming no machine — never resolved and its own thread's un-mentioned
      // follow-ups were dropped.
      unplacedAgents = new Set([ALICE])
      const orch = makeOrch(PLATFORMS, {
        routableDaemon: async (a) => (a.id === ALICE ? DaemonId(D1) : null)
      })
      threadOwner = { agentId: ALICE }
      const res = await orch.lookupThread({ botId: BOT, sessionKey: SK })
      expect(res.target).toEqual({ agentId: ALICE, daemonId: D1 })
    })

    it('still names nobody while no member is routable for the owning agent', async () => {
      // Fail closed, not stale: between a lapsed lease and the next grant the honest answer is
      // "no target", which the relay retries — never a member that has stopped serving it.
      unplacedAgents = new Set([ALICE])
      const orch = makeOrch(PLATFORMS, { routableDaemon: async () => null })
      threadOwner = { agentId: ALICE }
      const res = await orch.lookupThread({ botId: BOT, sessionKey: SK })
      expect(res.target).toBeNull()
    })

    it('returns null when neither affinity nor a SessionMeta owner exists', async () => {
      const orch = makeOrch()
      threadOwner = null
      const res = await orch.lookupThread({ botId: BOT, sessionKey: SK })
      expect(res.target).toBeNull()
    })

    it('does not let SessionMeta create a second owner across sibling Slack bots', async () => {
      botRow = bot({ externalTenantId: 'T1', workspaceId: 'T1' })
      siblingBots = [
        bot({ id: OTHER_BOT, externalTenantId: null, workspaceId: 'T1', shareable: false, agentIds: [ALICE] })
      ]
      threadOwner = { agentId: ALICE }

      const res = await makeOrch().lookupThread({ botId: BOT, sessionKey: SK })

      expect(res.target).toBeNull()
      expect(res.participants).toEqual([])
    })

    it('keeps Feishu and Lark apps in distinct thread fallback realms', async () => {
      botRow = bot({
        platform: 'feishu',
        externalAppId: 'cli_cn',
        externalTenantId: '-',
        feishuAppId: 'cli_cn',
        feishuRegion: null
      })
      siblingBots = [
        bot({
          id: OTHER_BOT,
          platform: 'feishu',
          externalAppId: 'cli_global',
          externalTenantId: '-',
          feishuAppId: 'cli_global',
          feishuRegion: 'lark',
          shareable: false,
          agentIds: [ALICE]
        })
      ]
      threadOwner = { agentId: ALICE }

      const res = await makeOrch().lookupThread({ botId: BOT, sessionKey: SK })

      expect(res.target).toEqual({ agentId: ALICE, daemonId: D1 })
    })

    it('treats different Feishu apps in one region as sibling tenant routes', async () => {
      botRow = bot({
        platform: 'feishu',
        externalAppId: 'cli_a',
        externalTenantId: '-',
        feishuAppId: 'cli_a',
        feishuRegion: null
      })
      siblingBots = [
        bot({
          id: OTHER_BOT,
          platform: 'feishu',
          externalAppId: 'cli_b',
          externalTenantId: '-',
          feishuAppId: 'cli_b',
          feishuRegion: 'feishu',
          shareable: false,
          agentIds: [ALICE]
        })
      ]
      threadOwner = { agentId: ALICE }

      const res = await makeOrch().lookupThread({ botId: BOT, sessionKey: SK })

      expect(res.target).toBeNull()
      expect(res.participants).toEqual([])
    })

    it('persists and broadcasts participant joins independently of the compatibility owner', async () => {
      const orch = makeOrch()
      await orch.recordThreadParticipant({ botId: BOT, sessionKey: SK, agentId: BOB, daemonId: D2 })

      expect(ch.sends.at(-1)).toEqual({
        type: 'rc/participant-assign',
        payload: { botId: BOT, sessionKey: SK, agentId: BOB, daemonId: D2 }
      })
      threadOwner = null
      const res = await orch.lookupThread({ botId: BOT, sessionKey: SK })
      expect(res).toEqual({
        botId: BOT,
        sessionKey: SK,
        target: null,
        participants: [{ agentId: BOB, daemonId: D2 }]
      })
    })
  })

  /**
   * §9 `secretShape.httpAssignRequires` — the completeness gate core runs before
   * asking a provider to project the assign bags. It used to be two hand-written
   * arms in this file (`bot.platform === 'slack' && !secret.signingSecret`,
   * `bot.platform === 'feishu' && (!secret.verificationToken || !secret.appToken)`);
   * the slots are now READ OFF the platform that owns them, so a fifth platform's
   * requirement arrives with its provider and no core edit.
   */
  describe('incomplete callback credentials (§9 secretShape.httpAssignRequires)', () => {
    const cases: {
      platform: BotRecord['platform']
      secret: BotSecretMaterial
      missing: string[]
    }[] = [
      // Slack ⇒ signingSecret: an http-mode bot the relay cannot HMAC-verify.
      {
        platform: 'slack',
        secret: { botToken: 'xoxb-x', appToken: 'xapp-x', signingSecret: null },
        missing: ['signingSecret']
      },
      // Feishu ⇒ verificationToken + appToken (the app id lives in the appToken
      // slot — the two-slot overloading), reported one at a time…
      {
        platform: 'feishu',
        secret: { botToken: 'secret', appToken: 'cli_x', signingSecret: null, verificationToken: null },
        missing: ['verificationToken']
      },
      {
        platform: 'feishu',
        secret: { botToken: 'secret', appToken: null, signingSecret: null, verificationToken: 'vt' },
        missing: ['appToken']
      },
      // …and both together, which the old Feishu arm could not say.
      {
        platform: 'feishu',
        secret: { botToken: 'secret', appToken: null, signingSecret: null, verificationToken: null },
        missing: ['verificationToken', 'appToken']
      }
    ]

    for (const { platform, secret, missing } of cases) {
      it(`syncBot refuses a ${platform} bot missing ${missing.join(' + ')} and says which slots`, async () => {
        botRow = bot({ platform })
        for (const int of integrations) int.platform = platform
        secretMaterial = secret

        await expect(makeOrch().syncBot(BOT)).resolves.toBeUndefined()

        // Nothing armed: no ingress the relay could not verify, and no send-only
        // spec either (an unassigned bot has no inbound path).
        expect(ch.sends).toEqual([])
        expect(upserts).toEqual([])
        expect(warns).toEqual([
          {
            bindings: { botId: BOT, platform, missing },
            message: 'http-bot: incomplete callback credentials — cannot assign'
          }
        ])
      })

      it(`replayTo skips a ${platform} bot missing ${missing.join(' + ')} without failing the replay`, async () => {
        botRow = bot({ platform })
        for (const int of integrations) int.platform = platform
        secretMaterial = secret
        const fresh = new FakeChannel('66666666-6666-4666-8666-666666666667')

        await expect(makeOrch().replayTo(fresh)).resolves.toBeUndefined()

        // Silent by design (unchanged): the replay walks every http bot, and one
        // incomplete row must not turn the seed into a log storm.
        expect(fresh.sends).toEqual([])
        expect(warns).toEqual([])
      })
    }

    it('a platform declaring no required slots is never gated here', async () => {
      // Telegram/Discord declare `httpAssignRequires: []`. Their bots cannot take
      // the http transport at all (the create route refuses it on the missing
      // `projectBotAssign`), so the absent-projector fence — not this gate — is
      // what stops them, and it must still be what fires.
      botRow = bot({ platform: 'telegram' })
      for (const int of integrations) int.platform = 'telegram'
      secretMaterial = { botToken: 'tg', appToken: null, signingSecret: null }

      await expect(makeOrch().syncBot(BOT)).resolves.toBeUndefined()

      expect(ch.sends).toEqual([])
      expect(warns.map((w) => w.message)).toEqual(['http-bot: platform contributes no relay ingress — skipping'])
    })

    it('a complete Feishu credential assigns', async () => {
      botRow = bot({ platform: 'feishu' })
      for (const int of integrations) int.platform = 'feishu'
      secretMaterial = { botToken: 'secret', appToken: 'cli_x', signingSecret: null, verificationToken: 'vt' }

      await makeOrch().syncBot(BOT)

      expect(ch.sends.filter((send) => send.type === 'rc/bot-assign')).toHaveLength(1)
      expect(warns).toEqual([])
    })
  })

  // §9 erratum: `projectBotAssign` is OPTIONAL — a platform whose inbound
  // transport is a daemon-owned long-lived connection contributes no relay
  // projection, and its ABSENCE is the "no relay path" signal. Core must neither
  // fabricate an empty assign (the relay would arm an ingress it cannot verify)
  // nor throw; it takes the same outcome as the other "cannot assign" guards.
  describe('a platform with no projectBotAssign (§9 erratum)', () => {
    /** The slack provider with its relay projection removed — a platform that
     *  contributes a spec projector but no assign projector, like telegram and
     *  discord (whose bots the create route refuses `transport: 'http'` for, on
     *  exactly this signal, so this arm is unreachable in production). */
    const noRelayPath = (): ReturnType<typeof buildCpPlatformRegistry> => {
      const { projectBotAssign: _omitted, ...rest } = createSlackCpProvider({})
      return buildCpPlatformRegistry([rest as CpPlatformProvider])
    }

    it('broadcasts no rc/bot-assign and does not throw', async () => {
      await expect(makeOrch(noRelayPath()).syncBot(BOT)).resolves.toBeUndefined()
      expect(ch.sends.filter((s) => s.type === 'rc/bot-assign')).toEqual([])
      // Nothing was half-armed: no empty/partial frame of any kind went out.
      expect(ch.sends).toEqual([])
      // …and an unassignable bot gets no send-only spec either — it has no ingress.
      expect(upserts).toEqual([])
    })

    it('skips the bot on the register replay instead of failing the whole replay', async () => {
      const fresh = new FakeChannel('66666666-6666-4666-8666-666666666666')
      await expect(makeOrch(noRelayPath()).replayTo(fresh)).resolves.toBeUndefined()
      expect(fresh.sends).toEqual([])
    })

    it('still assigns once the platform DOES contribute a relay projection', async () => {
      await makeOrch().syncBot(BOT)
      expect(ch.sends.filter((s) => s.type === 'rc/bot-assign')).toHaveLength(1)
    })
  })

  it('releases a bot whose platform answers asynchronously that the relay may not host it, and replays nothing', async () => {
    const refusing = buildCpPlatformRegistry([
      { ...createSlackCpProvider({}), relayAssignable: async () => false } as CpPlatformProvider
    ])
    await makeOrch(refusing).syncBot(BOT)
    expect(ch.sends.filter((s) => s.type === 'rc/bot-assign')).toEqual([])
    expect(ch.sends.filter((s) => s.type === 'rc/bot-unassign')).toHaveLength(1)
    // The send-only specs leave the daemons too, so the agent cannot send through a row that serves nothing.
    const active = integrations.filter((i) => i.status === 'active').map((i) => i.id)
    expect(active.length).toBeGreaterThan(0)
    expect([...new Set(removals.map((r) => r.integrationId))].sort()).toEqual([...active].sort())
    expect(upserts).toEqual([])
    const fresh = new FakeChannel('77777777-7777-4777-8777-777777777777')
    await makeOrch(refusing).replayTo(fresh)
    expect(fresh.sends.filter((s) => s.type === 'rc/bot-assign')).toEqual([])
  })

  it('keeps an unbound installation available for Home, replays it, and restores routing on reconnect', async () => {
    const orch = makeOrch()
    integrations = []
    channels = []
    botRow = bot({ agentIds: [] })
    await orch.syncBot(BOT)
    const disconnected = ch.sends.find((s) => s.type === 'rc/bot-assign')?.payload as RcBotAssign
    expect(disconnected).toMatchObject({ installedAgentIds: [], members: [], agents: [], routes: [] })
    expect(disconnected.defaultAgentId).toBeUndefined()
    expect(upserts).toEqual([])
    const fresh = new FakeChannel(RELAY)
    await orch.replayTo(fresh)
    expect(fresh.sends.find((s) => s.type === 'rc/bot-assign')?.payload).toEqual(disconnected)
    integrations = [integration(INT_A, ALICE)]
    botRow = bot({ agentIds: [ALICE] })
    ch.sends = []
    await orch.syncBot(BOT)
    expect(ch.sends.find((s) => s.type === 'rc/bot-assign')?.payload).toMatchObject({
      installedAgentIds: [ALICE],
      defaultAgentId: ALICE
    })
    expect(upserts).toHaveLength(1)
    botRow = bot({ agentIds: [], revokedAt: new Date() })
    ch.sends = []
    await orch.syncBot(BOT)
    expect(ch.sends.map((s) => s.type)).toEqual(['rc/bot-unassign'])
  })

  it('keeps bound but unplaced agents distinct from a disconnected installation', async () => {
    unplacedAgents = new Set([ALICE, BOB])
    await makeOrch().syncBot(BOT)
    expect(ch.sends.find((s) => s.type === 'rc/bot-assign')?.payload).toMatchObject({
      installedAgentIds: [ALICE, BOB],
      members: [],
      routes: []
    })
    expect(upserts).toEqual([])
  })

  it('addresses a vacant pool agent at a live member, which claims it on receipt, instead of dropping it', async () => {
    // A rollout's drain release leaves the lease vacant until a successor is granted it; the DM must still route.
    channels = [channel({ integrationId: INT_A, channelId: 'D42', kind: 'im', agentId: ALICE, trigger: 'any' })]
    unplacedAgents = new Set([ALICE, BOB])
    const orch = makeOrch(PLATFORMS, {
      routableDaemon: async () => null,
      dispatchDaemon: async (a) => (a.id === ALICE ? DaemonId(D2) : null)
    })
    await orch.syncBot(BOT)
    const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
    expect(assign.members).toEqual([{ daemonId: D2, agentIds: [ALICE] }])
    expect(assign.routes.filter((r) => r.scope?.channel === 'D42')).toMatchObject([{ agentId: ALICE, daemonId: D2 }])
    expect(assign.mutedChannels ?? []).not.toContain('D42')
    expect(assign.defaultAgentId).toBe(ALICE)
  })

  it('assigns the bot to a relay and compiles channel-owner + keyword routes + default', async () => {
    await makeOrch().syncBot(BOT)

    const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')?.payload as RcBotAssign
    expect(assign).toBeTruthy() // broadcast to the connected relay pool
    // §6.1: a bot assignment is always a chat platform; the kind teaches an older relay
    // to classify an id a newer CP introduces.
    expect(assign.originKind).toBe('chat')
    expect(assign.orgSlug).toBe('example-org')
    expect(assign.installedAgentIds).toEqual([ALICE, BOB])
    // §6.7: a manual-paste bot has no demux identity, so the opaque ingress bag ships empty
    // (keys omitted, never null) and the relay verify-scans instead.
    expect(assign.ingress).toEqual({})

    // members: one entry per daemon, agents grouped.
    const members = Object.fromEntries(assign.members.map((m) => [m.daemonId, m.agentIds.sort()]))
    expect(members[D1]).toEqual([ALICE])
    expect(members[D2]).toEqual([BOB])

    // channel ownership rule comes FIRST (so it wins arbitration), scoped + mention.
    expect(assign.routes[0]).toMatchObject({
      agentId: BOB,
      daemonId: D2,
      scope: { channel: 'C1' },
      match: { kind: 'mention' }
    })
    // one keyword rule per agent = its slug.
    const keywords = assign.routes
      .filter((r) => r.match.kind === 'keyword')
      .map((r) => (r.match as { value: string }).value)
      .sort()
    expect(keywords).toEqual(['alice', 'bob'])
    // NO unscoped mention rule (would starve keyword disambiguation, §10.4).
    expect(assign.routes.some((r) => r.match.kind === 'mention' && !r.scope)).toBe(false)
    // default agent = earliest install (alice), delivered out-of-band, not as a route.
    expect(assign.defaultAgentId).toBe(ALICE)
    expect(assign.defaultDaemonId).toBe(D1)

    // send-only spec pushed to BOTH member daemons.
    expect(upserts.map((u) => u.daemonId).sort()).toEqual([D1, D2].sort())
    for (const u of upserts) expect(u.spec.core?.mode).toBe('shared')
    // signing secret rides to the relay (to HMAC-verify inbound Events API POSTs), NOT the daemons.
    if (!('signingSecret' in assign.secrets)) throw new Error('expected Slack credentials')
    expect(assign.secrets.signingSecret).toBe('shh-x')
    // member directory (id→name) for the config modal's selector.
    expect(Object.fromEntries(assign.agents.map((a) => [a.agentId, a.name]))).toEqual({
      [ALICE]: 'alice',
      [BOB]: 'bob'
    })
  })

  it('a channel with trigger "any" compiles an auto rule for its owner', async () => {
    channels = [channel({ integrationId: INT_A, channelId: 'C9', agentId: ALICE, trigger: 'any' })]
    await makeOrch().syncBot(BOT)
    const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
    expect(assign.routes[0]).toMatchObject({ agentId: ALICE, scope: { channel: 'C9' }, match: { kind: 'auto' } })
  })

  it('carries the public Slack app id to each daemon for permission-update links', async () => {
    botRow = bot({ slackAppId: 'A123' })
    await makeOrch().syncBot(BOT)
    expect(upserts).toHaveLength(2)
    expect(upserts.every((upsert) => (upsert.spec.config as { appId?: string })?.appId === 'A123')).toBe(true)
  })

  it('keeps Feishu API credentials on the daemon and sends only callback credentials to the relay', async () => {
    botRow = bot({
      platform: 'feishu',
      name: 'lark-bot',
      shareable: false,
      botUserId: 'ou_bot',
      agentIds: [ALICE],
      inUseByAgentId: ALICE
    })
    integrations = [
      {
        ...integration(INT_A, ALICE),
        platform: 'feishu',
        name: 'lark-bot',
        feishuRegion: 'lark'
      }
    ]
    channels = []
    secretMaterial = {
      botToken: 'app-secret',
      appToken: 'cli_http_app',
      signingSecret: null,
      verificationToken: 'verify-token',
      encryptKey: 'encrypt-key'
    }

    await makeOrch().syncBot(BOT)

    const assign = ch.sends.find((send) => send.type === 'rc/bot-assign')?.payload as RcBotAssign
    expect(assign).toMatchObject({
      platform: 'feishu',
      ingress: { apiAppId: 'cli_http_app', botUserId: 'ou_bot' },
      secrets: { verificationToken: 'verify-token', encryptKey: 'encrypt-key' },
      defaultAgentId: ALICE,
      defaultDaemonId: D1,
      agents: [{ agentId: ALICE, daemonId: D1, integrationId: INT_A }]
    })
    expect('botToken' in assign.secrets).toBe(false)
    expect(upserts).toEqual([
      {
        daemonId: D1,
        spec: expect.objectContaining({
          platform: 'feishu',
          core: expect.objectContaining({ mode: 'shared' }),
          config: expect.objectContaining({
            appId: 'cli_http_app',
            appSecret: 'app-secret',
            botOpenId: 'ou_bot',
            region: 'lark'
          })
        })
      }
    ])
  })

  describe('conversation gating (resource-visibility §14)', () => {
    it("a GATED owner's 'off' channel compiles no route (fail-closed until an editor enables it)", async () => {
      gatedAgents = new Set([ALICE])
      channels = [channel({ integrationId: INT_A, channelId: 'C9', agentId: ALICE, trigger: 'off' })]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.routes.filter((r) => r.scope?.channel === 'C9')).toEqual([])
    })

    it("a NON-gated owner's 'off' channel compiles no route and is muted for the whole bot", async () => {
      channels = [channel({ integrationId: INT_A, channelId: 'C9', agentId: ALICE, trigger: 'off' })]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.routes.filter((r) => r.scope?.channel === 'C9')).toEqual([])
      // Dropping the route is not enough on an ungated bot: the keyword slug and
      // `defaultAgentId` rungs are unscoped, so Off must also be stated as a fence.
      expect(assign.mutedChannels).toEqual(['C9'])
    })

    it("mutes an Off channel whose owner isn't placed — the operator's choice outlives the placement", async () => {
      channels = [channel({ integrationId: INT_A, channelId: 'C9', agentId: ALICE, trigger: 'off' })]
      unplacedAgents = new Set([ALICE])
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.mutedChannels).toEqual(['C9'])
    })

    it("mutes an enabled DM whose owner isn't placed before unscoped fallback", async () => {
      gatedAgents = new Set([ALICE])
      channels = [channel({ integrationId: INT_A, channelId: 'D42', kind: 'im', agentId: ALICE, trigger: 'any' })]
      unplacedAgents = new Set([ALICE])
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.routes.filter((r) => r.scope?.channel === 'D42')).toEqual([])
      expect(assign.mutedChannels).toContain('D42')
      expect(assign.offChannels).not.toContain('D42')
    })

    // The fence covers every Off channel: dropping the route is not enough, because
    // the keyword and defaultAgentId rungs are unscoped and would hand a bare @bot to
    // a mixed bot's public default in a channel the console shows as Off.
    it("mutes a GATED owner's Off channel too, and marks it as still owing a notice", async () => {
      gatedAgents = new Set([ALICE])
      channels = [channel({ integrationId: INT_A, channelId: 'C9', agentId: ALICE, trigger: 'off' })]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.routes.filter((r) => r.scope?.channel === 'C9')).toEqual([])
      expect(assign.mutedChannels).toEqual(['C9'])
      expect(assign.offChannels).toEqual(['C9'])
    })

    it('marks both kinds of Off on one mixed bot, a gate and an editor’s choice, for the notice', async () => {
      gatedAgents = new Set([ALICE])
      channels = [
        channel({ integrationId: INT_A, channelId: 'C9', agentId: ALICE, trigger: 'off' }), // gate
        channel({ integrationId: INT_B, channelId: 'C8', agentId: BOB, trigger: 'off', triggerChosen: true }) // operator mute
      ]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect([...assign.mutedChannels].sort()).toEqual(['C8', 'C9'])
      expect([...assign.offChannels].sort()).toEqual(['C8', 'C9'])
    })

    it('leaves an active channel unmuted', async () => {
      channels = [channel({ integrationId: INT_A, channelId: 'C9', agentId: ALICE, trigger: 'any' })]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.mutedChannels).toEqual([])
      expect(assign.routes.filter((r) => r.scope?.channel === 'C9')).toEqual([
        expect.objectContaining({ agentId: ALICE, match: { kind: 'auto' } })
      ])
    })

    it('a gated member loses its keyword rung, never becomes the default, and rides gatedAgentIds', async () => {
      gatedAgents = new Set([ALICE])
      channels = []
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.routes.some((r) => r.match.kind === 'keyword' && r.agentId === ALICE)).toBe(false)
      expect(assign.routes.some((r) => r.match.kind === 'keyword' && r.agentId === BOB)).toBe(true)
      // ALICE's install is the earliest, but a gated agent must not catch bare @bot/DMs.
      expect(assign.defaultAgentId).toBe(BOB)
      expect(assign.gatedAgentIds).toEqual([ALICE])
    })

    // #2979 B7: an assistant-mode member gets the defaults any member of its visibility gets.
    it('keeps an Everyone assistant-mode member ungated and the default, and keys its places on one session', async () => {
      assistantAgents = new Set([ALICE])
      channels = [
        channel({ integrationId: INT_A, channelId: 'C9', agentId: ALICE, trigger: 'mention' }),
        channel({ integrationId: INT_A, channelId: 'D9', kind: 'im', trigger: 'any' }),
        channel({ integrationId: INT_B, channelId: 'C1', agentId: BOB, trigger: 'mention' })
      ]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.defaultAgentId).toBe(ALICE)
      expect(assign.gatedAgentIds).toEqual([])
      expect(assign.offChannels).toEqual([])
      expect(assign.routes.some((r) => r.match.kind === 'keyword' && r.agentId === ALICE)).toBe(true)
      const alice = upserts.find((u) => u.daemonId === D1)!.spec as never as {
        core: { gated: boolean; sessionModes: unknown[] }
      }
      expect(alice.core.gated).toBe(false)
      // Every room of the bot is replicated onto her install, so each keys one session for her alone.
      expect(alice.core.sessionModes).toEqual([
        { channel: 'C9', mode: 'append', assistantPlace: true },
        { channel: 'D9', mode: 'append', assistantPlace: true },
        { channel: 'C1', mode: 'append', assistantPlace: true }
      ])
      const bob = upserts.find((u) => u.daemonId === D2)!.spec as never as { core: { sessionModes: unknown[] } }
      expect(bob.core.sessionModes).toEqual([])
    })

    it('a group of only gated agents has NO default agent', async () => {
      gatedAgents = new Set([ALICE, BOB])
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.defaultAgentId).toBeUndefined()
      expect(assign.gatedAgentIds).toEqual([ALICE, BOB])
    })

    it("a gated install's send-only spec carries its scoped bindRules + gated for the daemon backstop", async () => {
      gatedAgents = new Set([ALICE])
      channels = [
        channel({ integrationId: INT_A, channelId: 'C9', agentId: ALICE, trigger: 'mention' }),
        channel({ integrationId: INT_A, channelId: 'C0', agentId: ALICE, trigger: 'off' })
      ]
      await makeOrch().syncBot(BOT)
      // §6.4 emission flip: the spec carries the envelope only — knobs ride `core`.
      const alice = upserts.find((u) => u.daemonId === D1)!.spec as never as {
        core: { gated: boolean; bindRules: unknown[] }
      }
      expect(alice.core.gated).toBe(true)
      expect(alice.core.bindRules).toEqual([{ channel: 'C9', match: { kind: 'mention' } }])
      const bob = upserts.find((u) => u.daemonId === D2)!.spec as never as {
        core: { gated: boolean; bindRules: unknown[] }
      }
      expect(bob.core.gated).toBe(false)
      expect(bob.core.bindRules).toEqual([])
    })

    it("replaceChannels makes a gated default owner's fresh channel Off on every membership row", async () => {
      gatedAgents = new Set([ALICE])
      channels = []
      await makeOrch().replaceChannels(BOT, [{ id: 'C7', name: 'deploys' }])
      const aliceRow = channels.find((c) => c.integrationId === INT_A && c.channelId === 'C7')
      const bobRow = channels.find((c) => c.integrationId === INT_B && c.channelId === 'C7')
      expect(aliceRow?.trigger).toBe('off')
      expect(bobRow?.trigger).toBe('off')
    })

    // §14.9: "Everyone" is the organization, so a place the platform marks external starts closed even for an ungated agent.
    it('replaceChannels seeds an external channel Off for an ungated bot and keeps it owing the notice', async () => {
      channels = []
      await makeOrch().replaceChannels(BOT, [
        { id: 'C_EXT', name: 'partners', externalReason: 'externallyShared' },
        { id: 'C_INT', name: 'deploys', externalReason: null }
      ])
      const rows = (id: string) => channels.filter((c) => c.channelId === id)
      expect(rows('C_EXT').map((c) => [c.trigger, c.triggerChosen])).toEqual([
        ['off', false],
        ['off', false]
      ])
      expect(rows('C_INT').every((c) => c.trigger === 'mention')).toBe(true)
      // The seed pushed routes and specs at once: the fence and the notice ride the assignment.
      const assign = ch.sends.filter((s) => s.type === 'rc/routes').at(-1)!.payload as RcBotAssign
      expect(assign.mutedChannels).toEqual(['C_EXT'])
      expect(assign.offChannels).toEqual(['C_EXT'])
      expect(assign.routes.filter((r) => r.scope?.channel === 'C_EXT')).toEqual([])
      const bob = upserts.filter((u) => u.daemonId === D2).at(-1)!.spec as never as {
        core: { mutedChannels: string[] }
      }
      expect(bob.core.mutedChannels).toEqual(['C_EXT'])
    })

    it('an Off an editor chose on an external channel keeps the notice, and enabling it opens the route', async () => {
      channels = []
      const orch = makeOrch()
      await orch.replaceChannels(BOT, [{ id: 'C_EXT', name: 'partners', externalReason: 'externallyShared' }])
      await orch.updateConversation(BOT, 'C_EXT', { trigger: 'off' }, { source: 'console' })
      let assign = ch.sends.filter((s) => s.type === 'rc/routes').at(-1)!.payload as RcBotAssign
      expect(assign.mutedChannels).toEqual(['C_EXT'])
      expect(assign.offChannels).toEqual(['C_EXT'])

      await orch.updateConversation(BOT, 'C_EXT', { trigger: 'mention' }, { source: 'console' })
      expect(channels.filter((c) => c.channelId === 'C_EXT').every((c) => c.triggerChosen)).toBe(true)
      assign = ch.sends.filter((s) => s.type === 'rc/routes').at(-1)!.payload as RcBotAssign
      expect(assign.mutedChannels).toEqual([])
      expect(assign.offChannels).toEqual([])
      expect(assign.routes.filter((r) => r.scope?.channel === 'C_EXT')).toEqual([
        expect.objectContaining({ agentId: ALICE, match: { kind: 'mention' } })
      ])
    })

    it('leaves an existing channel untouched when it later turns external', async () => {
      channels = []
      const orch = makeOrch()
      await orch.replaceChannels(BOT, [{ id: 'C1', name: 'deploys', externalReason: null }])
      await orch.replaceChannels(BOT, [{ id: 'C1', name: 'deploys', externalReason: 'externallyShared' }])
      expect(channels.filter((c) => c.channelId === 'C1').every((c) => c.trigger === 'mention')).toBe(true)
    })

    // auto-session-mode.md §3.2: an install's new room and group DM start on Auto where the daemon its agent is addressed on reads it.
    it('starts new rooms and group DMs on Auto for an owner whose daemon reads it, and routes them every message', async () => {
      daemonFeatures = { [D1]: [SESSION_MODE_AUTO_V1_FEATURE] }
      channels = []
      const orch = makeOrch()
      await orch.replaceChannels(BOT, [{ id: 'C5', name: 'deploys' }])
      await orch.reportConversation(BOT, { id: 'G5', name: 'mpim-alice--bob-1', kind: 'mpim' })
      await orch.reportConversation(BOT, { id: 'D5', name: '@Alice', dmUserId: 'U_ALICE' })
      const modeOf = (id: string) => channels.find((c) => c.integrationId === INT_A && c.channelId === id)?.sessionMode
      expect([modeOf('C5'), modeOf('G5'), modeOf('D5')]).toEqual(['auto', 'auto', 'createNew'])
      const assign = ch.sends.filter((s) => s.type === 'rc/routes').at(-1)!.payload as RcBotAssign
      expect(assign.routes.filter((r) => r.scope?.channel === 'C5')).toEqual([
        expect.objectContaining({ agentId: ALICE, match: { kind: 'auto' } })
      ])
    })

    it("repeats a conversation's blocked bot senders on every sibling row and ships them on the hot route update", async () => {
      channels = []
      const orch = makeOrch()
      await orch.replaceChannels(BOT, [{ id: 'C5', name: 'alerts' }])
      await orch.updateConversation(BOT, 'C5', { blockedBotSenders: ['BNOISY'] })
      expect(channels.filter((c) => c.channelId === 'C5').map((c) => c.blockedBotSenders)).toEqual([
        ['BNOISY'],
        ['BNOISY']
      ])
      const routes = ch.sends.filter((s) => s.type === 'rc/routes').at(-1)!.payload as RcBotAssign
      expect(routes.blockedBotSenders).toEqual([{ channel: 'C5', senders: ['BNOISY'] }])
      // A patch that names no list keeps it.
      await orch.updateConversation(BOT, 'C5', { trigger: 'any' })
      expect(channels.filter((c) => c.channelId === 'C5').every((c) => c.blockedBotSenders[0] === 'BNOISY')).toBe(true)
    })

    it('keeps new rooms Per thread for an owner whose daemon does not read Auto', async () => {
      channels = []
      await makeOrch().replaceChannels(BOT, [{ id: 'C5', name: 'deploys' }])
      expect(channels.filter((c) => c.channelId === 'C5').map((c) => c.sessionMode)).toEqual(['createNew', 'createNew'])
    })

    it('reportConversation seeds an external DM Off for an ungated bot', async () => {
      channels = []
      await makeOrch().reportConversation(BOT, { id: 'D_EXT', name: '@Partner', externalReason: 'externallyShared' })
      expect(channels.filter((c) => c.channelId === 'D_EXT').map((c) => c.trigger)).toEqual(['off', 'off'])
      const assign = ch.sends.filter((s) => s.type === 'rc/routes').at(-1)!.payload as RcBotAssign
      expect(assign.offChannels).toEqual(['D_EXT'])
    })

    // #2979 B7: an Everyone assistant-mode owner seeds a room on @-mentions, a DM On and an external place Off.
    it('seeds an Everyone assistant-mode owner’s new conversations with the open defaults', async () => {
      assistantAgents = new Set([ALICE])
      channels = []
      const orch = makeOrch()
      await orch.replaceChannels(BOT, [
        { id: 'C_NEW', name: 'deploys', externalReason: null },
        { id: 'C_EXT', name: 'partners', externalReason: 'externallyShared' }
      ])
      await orch.reportConversation(BOT, { id: 'D_NEW', name: '@Alice', dmUserId: 'U_ALICE' })
      await orch.reportConversation(BOT, { id: 'G_NEW', name: '@@alice, bob', kind: 'mpim' })
      const triggers = (id: string) => channels.filter((c) => c.channelId === id).map((c) => c.trigger)
      expect(triggers('C_NEW')).toEqual(['mention', 'mention'])
      expect(triggers('C_EXT')).toEqual(['off', 'off'])
      expect(triggers('D_NEW')).toEqual(['any', 'any'])
      expect(triggers('G_NEW')).toEqual(['mention', 'mention'])
      const assign = ch.sends.filter((s) => s.type === 'rc/routes').at(-1)!.payload as RcBotAssign
      expect(assign.mutedChannels).toEqual(['C_EXT'])
      expect(assign.offChannels).toEqual(['C_EXT'])
    })

    it('leaves an assistant-mode owner’s existing Off rows Off, still owing the notice nobody chose to silence', async () => {
      assistantAgents = new Set([ALICE])
      channels = [
        channel({ integrationId: INT_A, channelId: 'C7', agentId: ALICE, trigger: 'off' }),
        channel({ integrationId: INT_B, channelId: 'C7', agentId: null, trigger: 'off' })
      ]
      const orch = makeOrch()
      await orch.replaceChannels(BOT, [{ id: 'C7', name: 'deploys' }])
      channels.push(
        channel({ integrationId: INT_A, channelId: 'D7', kind: 'im', agentId: ALICE, trigger: 'off' }),
        channel({ integrationId: INT_B, channelId: 'D7', kind: 'im', agentId: null, trigger: 'off' })
      )
      await orch.reportConversation(BOT, { id: 'D7', name: '@Alice', dmUserId: 'U_ALICE' })
      expect(channels.map((c) => c.trigger)).toEqual(['off', 'off', 'off', 'off'])
      const assign = ch.sends.filter((s) => s.type === 'rc/routes').at(-1)!.payload as RcBotAssign
      expect([...assign.mutedChannels].sort()).toEqual(['C7', 'D7'])
      expect([...assign.offChannels].sort()).toEqual(['C7', 'D7'])
      expect(assign.routes.filter((r) => r.scope?.channel === 'C7' || r.scope?.channel === 'D7')).toEqual([])
    })

    // Every Off answers an address with the notice, whether nobody or an editor chose it.
    it.each([
      ['in assistant mode', true],
      ['outside assistant mode', false]
    ])('marks an Everyone owner’s undecided and chosen Off rooms for the notice %s', async (_, on) => {
      assistantAgents = new Set(on ? [ALICE] : [])
      channels = [
        channel({ integrationId: INT_A, channelId: 'C7', agentId: ALICE, trigger: 'off' }),
        channel({ integrationId: INT_A, channelId: 'C8', agentId: ALICE, trigger: 'off', triggerChosen: true })
      ]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect([...assign.mutedChannels].sort()).toEqual(['C7', 'C8'])
      expect([...assign.offChannels].sort()).toEqual(['C7', 'C8'])
    })

    it('keeps a restricted assistant-mode owner gated: its new conversations start Off', async () => {
      gatedAgents = new Set([ALICE])
      assistantAgents = new Set([ALICE])
      channels = []
      const orch = makeOrch()
      await orch.replaceChannels(BOT, [{ id: 'C_NEW', name: 'deploys' }])
      await orch.reportConversation(BOT, { id: 'D_NEW', name: '@Dave', dmUserId: 'U_DAVE' })
      expect(channels.map((c) => c.trigger)).toEqual(['off', 'off', 'off', 'off'])
      const assign = ch.sends.filter((s) => s.type === 'rc/routes').at(-1)!.payload as RcBotAssign
      expect(assign.gatedAgentIds).toEqual([ALICE])
      expect(assign.defaultAgentId).toBe(BOB)
    })

    it('reportConversation converges a DM to one owner and one trigger', async () => {
      gatedAgents = new Set([ALICE])
      channels = []
      const orch = makeOrch()
      await orch.reportConversation(BOT, { id: 'D42', name: '@Alice' })
      const aliceRow = channels.find((c) => c.integrationId === INT_A && c.channelId === 'D42')
      const bobRow = channels.find((c) => c.integrationId === INT_B && c.channelId === 'D42')
      expect(aliceRow).toMatchObject({ kind: 'im', trigger: 'off', agentId: ALICE, name: '@Alice' })
      expect(bobRow).toMatchObject({ kind: 'im', trigger: 'off', agentId: null, name: '@Alice' })

      // Editor enables it; a re-report must keep the trigger (name refresh only).
      aliceRow!.trigger = 'any'
      await orch.reportConversation(BOT, { id: 'D42', name: '@Alice Smith' })
      expect(aliceRow).toMatchObject({ trigger: 'any', name: '@Alice Smith' })
      expect(bobRow).toMatchObject({ trigger: 'any', name: '@Alice Smith' })

      const assign = ch.sends.filter((s) => s.type === 'rc/routes').at(-1)!.payload as RcBotAssign
      expect(assign.routes.filter((route) => route.scope?.channel === 'D42')).toEqual([
        expect.objectContaining({ agentId: ALICE, match: { kind: 'auto' } })
      ])
    })

    // §14.8: the shared-bot mirror of the direct path. The seed has to survive the
    // ownership convergence that immediately follows the report — that pass re-derives
    // a gated owner's trigger, and forcing Off there would undo the seed on the very
    // syncRoutes the report itself triggers.
    // §14.8: `triggerChosen` is only useful if it is as complete as the trigger it
    // accompanies. The shared-bot convergence has two ways to skip the write — a row
    // that already carries the value, and one it backfills with that value — and both
    // would leave a deliberate Off looking like an untouched default to a later
    // catch-up.
    it('records the human choice on every sibling row, including the ones needing no change (§14.8)', async () => {
      gatedAgents = new Set([ALICE])
      channels = [
        // The owner row §14.8 opened, and a sibling that is already Off.
        channel({ integrationId: INT_A, channelId: 'D42', kind: 'im', trigger: 'any', agentId: ALICE }),
        channel({ integrationId: INT_B, channelId: 'D42', kind: 'im', trigger: 'off' })
      ]
      const orch = makeOrch()
      await orch.updateConversation(BOT, 'D42', { trigger: 'off' }, { source: 'console' })
      for (const integrationId of [INT_A, INT_B]) {
        const row = channels.find((c) => c.integrationId === integrationId && c.channelId === 'D42')
        expect(row).toMatchObject({ trigger: 'off', triggerChosen: true })
      }
    })

    it('records the human choice on a sibling row the update itself backfills (§14.8)', async () => {
      gatedAgents = new Set([ALICE])
      channels = [channel({ integrationId: INT_A, channelId: 'D42', kind: 'im', trigger: 'any', agentId: ALICE })]
      const orch = makeOrch()
      await orch.updateConversation(BOT, 'D42', { trigger: 'off' }, { source: 'console' })
      const backfilled = channels.find((c) => c.integrationId === INT_B && c.channelId === 'D42')
      expect(backfilled).toMatchObject({ trigger: 'off', triggerChosen: true })
    })

    // §14.8 provenance is conversation-level, so it has to survive the owner-removal
    // lifecycle the backfill exists for: the row that RECORDED the decision goes away
    // with its integration, and a surviving sibling must not read the value it inherited
    // as an undecided default.
    // The session mode replicates on exactly the paths the trigger does, and for the same
    // reason (channel-session-mode.md §5): the row that recorded the choice can be deleted
    // with its integration, so a surviving sibling must already carry it.
    it('replicates the session mode onto every sibling, including one the update backfills', async () => {
      channels = [channel({ integrationId: INT_A, channelId: 'C1', trigger: 'any', agentId: ALICE })]
      const orch = makeOrch(PLATFORMS)

      await orch.updateConversation(BOT, 'C1', { sessionMode: 'append' })

      expect(channels.find((c) => c.integrationId === INT_A && c.channelId === 'C1')?.sessionMode).toBe('append')
      expect(channels.find((c) => c.integrationId === INT_B && c.channelId === 'C1')?.sessionMode).toBe('append')
    })

    it('keeps an existing append when a later patch only moves the owner', async () => {
      channels = [
        channel({ integrationId: INT_A, channelId: 'C1', trigger: 'any', sessionMode: 'append', agentId: ALICE })
      ]
      const orch = makeOrch(PLATFORMS)

      // The in-Slack modal changes the owner and nothing else; the conversation's mode
      // is not the mover's to reset.
      await orch.setChannelAgent(BOT, 'C1', BOB)

      for (const row of channels.filter((c) => c.channelId === 'C1')) expect(row.sessionMode).toBe('append')
    })

    // Convergence is NOT serialized against a console patch (only `updateConversation` takes
    // the per-conversation chain), so it can observe a patch mid-flight: one sibling already
    // cleared, another still carrying the old value. Reading the owner row rather than
    // scanning for any non-default is what stops the stale one winning.
    it('does not resurrect a cleared append from a sibling the downgrade has not reached', async () => {
      channels = [
        // The owner row the patch has already written back to createNew.
        channel({ integrationId: INT_A, channelId: 'C1', trigger: 'any', sessionMode: 'createNew', agentId: ALICE }),
        // The sibling the same patch has not reached yet.
        channel({ integrationId: INT_B, channelId: 'C1', trigger: 'any', sessionMode: 'append' })
      ]
      const orch = makeOrch(PLATFORMS)

      await orch.syncBot(BOT)

      for (const row of channels.filter((c) => c.channelId === 'C1')) expect(row.sessionMode).toBe('createNew')
    })

    it('carries the session mode onto a sibling backfilled by ordinary convergence', async () => {
      channels = [
        channel({ integrationId: INT_A, channelId: 'C1', trigger: 'any', sessionMode: 'append', agentId: ALICE })
      ]
      const orch = makeOrch(PLATFORMS)

      // Convergence — not a console patch — is what backfills the sibling here.
      await orch.prepareIntegrationRemoval(BOT)
      expect(channels.find((c) => c.integrationId === INT_B && c.channelId === 'C1')?.sessionMode).toBe('append')

      // And it survives the owner integration being deleted with the row that held it.
      channels = channels.filter((c) => c.integrationId !== INT_A)
      integrations = integrations.filter((i) => i.id !== INT_A)
      await orch.syncBot(BOT)
      expect(channels.find((c) => c.integrationId === INT_B && c.channelId === 'C1')?.sessionMode).toBe('append')
    })

    it('carries the human decision onto a sibling backfilled long after it (§14.8)', async () => {
      gatedAgents = new Set([ALICE, BOB])
      channels = [
        channel({
          integrationId: INT_A,
          channelId: 'D42',
          kind: 'im',
          trigger: 'off',
          triggerChosen: true,
          agentId: ALICE
        })
      ]
      const orch = makeOrch(PLATFORMS, undefined, async () => new Map([['D42', 'any' as const]]))

      // The sibling install arrives after the decision and is backfilled by ordinary
      // convergence, which never passes `chosen` of its own.
      await orch.prepareIntegrationRemoval(BOT)
      const sibling = channels.find((c) => c.integrationId === INT_B && c.channelId === 'D42')
      expect(sibling).toMatchObject({ trigger: 'off', triggerChosen: true })

      // The owner integration is now gone with the row that recorded the decision.
      channels = channels.filter((c) => c.integrationId !== INT_A)
      integrations = integrations.filter((i) => i.id !== INT_A)
      await orch.syncBot(BOT)
      expect(channels.find((c) => c.integrationId === INT_B && c.channelId === 'D42')).toMatchObject({
        trigger: 'off',
        triggerChosen: true
      })
    })

    // §14.8's input is the counterpart id, so it is conversation-level metadata like the
    // name: a sibling that inherits kind:'im' without it is a DM whose counterpart is
    // unknown, and when owner removal leaves it as the only surviving row a linked
    // audience member re-derives to Off with no way back — the later report that
    // supplies the id cannot reopen a row that already exists.
    it('carries the DM counterpart onto a backfilled sibling, so owner removal keeps it open (§14.8)', async () => {
      gatedAgents = new Set([ALICE, BOB])
      channels = [
        channel({
          integrationId: INT_A,
          channelId: 'D42',
          name: '@Alice',
          kind: 'im',
          dmUserId: 'U_ALICE',
          trigger: 'any',
          agentId: ALICE
        })
      ]
      const orch = makeOrch(PLATFORMS, undefined, async (reported) =>
        reported.some((c) => c.dmUserId === 'U_ALICE') ? new Map([['D42', 'any' as const]]) : new Map()
      )

      await orch.prepareIntegrationRemoval(BOT)
      expect(channels.find((c) => c.integrationId === INT_B && c.channelId === 'D42')).toMatchObject({
        kind: 'im',
        dmUserId: 'U_ALICE'
      })

      // The owner integration and its row are gone; the survivor inherits the
      // conversation and must still be able to answer the §14.8 question.
      channels = channels.filter((c) => c.integrationId !== INT_A)
      integrations = integrations.filter((i) => i.id !== INT_A)
      await orch.syncBot(BOT)
      expect(channels.find((c) => c.integrationId === INT_B && c.channelId === 'D42')).toMatchObject({
        trigger: 'any'
      })
    })

    it('reportConversation opens a gated DM with a member of the agent’s own audience (§14.8)', async () => {
      gatedAgents = new Set([ALICE])
      channels = []
      // Stands in for the real resolver, whose own policy is pinned in linkedDm.test.ts.
      const orch = makeOrch(PLATFORMS, undefined, async (reported) =>
        reported.some((c) => c.dmUserId === 'U_ALICE') ? new Map([['D42', 'any' as const]]) : new Map()
      )
      await orch.reportConversation(BOT, { id: 'D42', name: '@Alice', dmUserId: 'U_ALICE' })
      const aliceRow = channels.find((c) => c.integrationId === INT_A && c.channelId === 'D42')
      expect(aliceRow).toMatchObject({ kind: 'im', trigger: 'any', agentId: ALICE })

      // And it routes: an open DM compiles the same channel-scoped auto rung an
      // editor-enabled conversation gets.
      const assign = ch.sends.filter((s) => s.type === 'rc/routes').at(-1)!.payload as RcBotAssign
      expect(assign.routes.filter((route) => route.scope?.channel === 'D42')).toEqual([
        expect.objectContaining({ agentId: ALICE, match: { kind: 'auto' } })
      ])
    })

    it('reportConversation keeps a gated DM Off when its counterpart is outside the audience (§14.8)', async () => {
      gatedAgents = new Set([ALICE])
      channels = []
      const orch = makeOrch(PLATFORMS, undefined, async () => new Map())
      await orch.reportConversation(BOT, { id: 'D42', name: '@Dave', dmUserId: 'U_DAVE' })
      expect(channels.find((c) => c.integrationId === INT_A && c.channelId === 'D42')).toMatchObject({ trigger: 'off' })
    })

    it('reportConversation preserves a group DM and converges it like a channel', async () => {
      gatedAgents = new Set([ALICE])
      channels = []
      const orch = makeOrch()
      await orch.reportConversation(BOT, { id: 'G42', name: 'mpim-alice--bob-1', kind: 'mpim' })
      const aliceRow = channels.find((c) => c.integrationId === INT_A && c.channelId === 'G42')
      const bobRow = channels.find((c) => c.integrationId === INT_B && c.channelId === 'G42')
      expect(aliceRow).toMatchObject({ kind: 'mpim', trigger: 'off', agentId: ALICE })
      expect(bobRow).toMatchObject({ kind: 'mpim', trigger: 'off', agentId: null })

      ch.sends.length = 0
      aliceRow!.trigger = 'mention'
      bobRow!.trigger = 'off'
      await orch.syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      const compiled = assign.routes.filter((r) => r.scope?.channel === 'G42')
      // The owner and trigger match the channel-style path.
      expect(compiled).toEqual([expect.objectContaining({ agentId: ALICE, match: { kind: 'mention' } })])
    })

    // One Slack identity cannot say WHICH agent a group-DM mention meant, and the slug
    // that disambiguates a multi-agent DM does not apply (the mention rung outranks keyword).
    // Two identical scoped mention routes would let relay order decide silently, so the
    // conversation converges on the earliest install instead.
    it('converges a group DM enabled by TWO gated agents onto the earliest install', async () => {
      gatedAgents = new Set([ALICE, BOB])
      channels = [
        channel({ integrationId: INT_B, channelId: 'G42', kind: 'mpim', agentId: BOB, trigger: 'mention' }),
        channel({ integrationId: INT_A, channelId: 'G42', kind: 'mpim', agentId: ALICE, trigger: 'mention' })
      ]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      const g42 = assign.routes.filter((r) => r.scope?.channel === 'G42')
      // ALICE is the earliest install (INT_A) — one route, hers, regardless of row order.
      expect(g42).toEqual([expect.objectContaining({ agentId: ALICE, match: { kind: 'mention' } })])
    })

    it('lets an enabled org-visible agent own a group DM', async () => {
      gatedAgents = new Set([BOB])
      channels = [
        channel({ integrationId: INT_A, channelId: 'G42', kind: 'mpim', agentId: ALICE, trigger: 'any' }),
        channel({ integrationId: INT_B, channelId: 'G42', kind: 'mpim', agentId: BOB, trigger: 'mention' })
      ]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.routes.filter((r) => r.scope?.channel === 'G42')).toEqual([
        expect.objectContaining({ agentId: ALICE, match: { kind: 'auto' } })
      ])
    })

    it('compiles an org-visible group-DM trigger', async () => {
      gatedAgents = new Set()
      channels = [channel({ integrationId: INT_A, channelId: 'G42', kind: 'mpim', agentId: ALICE, trigger: 'any' })]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.routes.filter((r) => r.scope?.channel === 'G42')).toEqual([
        expect.objectContaining({ agentId: ALICE, match: { kind: 'auto' } })
      ])
    })

    it('an enabled gated DM row compiles one scoped auto route', async () => {
      gatedAgents = new Set([ALICE])
      channels = [channel({ integrationId: INT_A, channelId: 'D42', kind: 'im', agentId: ALICE, trigger: 'any' })]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      const d42 = assign.routes.filter((r) => r.scope?.channel === 'D42')
      expect(d42).toEqual([expect.objectContaining({ agentId: ALICE, match: { kind: 'auto' } })])
    })

    it('an enabled public DM compiles one scoped auto route for its owner', async () => {
      channels = [channel({ integrationId: INT_A, channelId: 'D42', kind: 'im', agentId: ALICE, trigger: 'any' })]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.routes.filter((r) => r.scope?.channel === 'D42')).toEqual([
        expect.objectContaining({ agentId: ALICE, match: { kind: 'auto' } })
      ])
    })

    it('mutes a public DM when every placed install switched it Off', async () => {
      channels = [
        channel({
          integrationId: INT_A,
          channelId: 'D42',
          kind: 'im',
          agentId: ALICE,
          trigger: 'off',
          triggerChosen: true
        }),
        channel({
          integrationId: INT_B,
          channelId: 'D42',
          kind: 'im',
          agentId: BOB,
          trigger: 'off',
          triggerChosen: true
        })
      ]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.routes.filter((r) => r.scope?.channel === 'D42')).toEqual([])
      expect(assign.mutedChannels).toContain('D42')
      expect(assign.offChannels).toContain('D42')
    })

    it('stamps a deterministic notice authority from the connected relay roster', async () => {
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')!.payload as RcBotAssign
      expect(assign.noticeAuthority).toBe(RELAY) // sole connected relay
    })

    it('lookupThread refuses a binding to a gated agent whose conversation is off', async () => {
      gatedAgents = new Set([ALICE])
      threadBinding = { agentId: ALICE, daemonId: DaemonId(D1) }
      channels = [] // no enabled row for ALICE in C1 ⇒ off
      const res = await makeOrch().lookupThread({ botId: BOT, sessionKey: 'C1/123.456' })
      expect(res.target).toBeNull()
    })

    it('lookupThread honours a binding to a gated agent whose conversation is enabled', async () => {
      gatedAgents = new Set([ALICE])
      threadBinding = { agentId: ALICE, daemonId: DaemonId(D1) }
      channels = [channel({ integrationId: INT_A, channelId: 'C1', agentId: ALICE, trigger: 'mention' })]
      const res = await makeOrch().lookupThread({ botId: BOT, sessionKey: 'C1/123.456' })
      expect(res.target).toEqual({ agentId: ALICE, daemonId: D1 })
    })

    it('answers a STOP-mode lookup GRANT-BLIND, with the holder install attached', async () => {
      // linear-integration.md §9.3: a stop can only end work, so it must still reach the runtime
      // that holds the session after the conversation's default moved off its gated holder.
      gatedAgents = new Set([ALICE])
      threadBinding = { agentId: ALICE, daemonId: DaemonId(D1) }
      channels = [] // no enabled row for ALICE in C1 — the ordinary mode refuses this exact case
      const res = await makeOrch().lookupThread({ botId: BOT, sessionKey: 'C1/123.456', mode: 'stop' })
      expect(res.target).toEqual({ agentId: ALICE, daemonId: D1, integrationId: INT_A })
      // A stop is delivered to the one holder, never fanned across a room.
      expect(res.participants).toEqual([])
    })

    it('answers a STOP-mode affinity miss from session_meta, still grant-blind', async () => {
      gatedAgents = new Set([ALICE])
      threadBinding = null
      threadOwner = { agentId: ALICE }
      channels = []
      const res = await makeOrch().lookupThread({ botId: BOT, sessionKey: 'C1/123.456', mode: 'stop' })
      expect(res.target).toEqual({ agentId: ALICE, daemonId: D1, integrationId: INT_A })
    })

    it('answers a STOP-mode lookup with nobody when no member is routable for the holder', async () => {
      threadBinding = { agentId: ALICE, daemonId: DaemonId(D1) }
      const orch = makeOrch(PLATFORMS, { routableDaemon: async () => null })
      const res = await orch.lookupThread({ botId: BOT, sessionKey: 'C1/123.456', mode: 'stop' })
      expect(res.target).toBeNull()
    })

    // On a shared bot a sibling's row repeats the owner's trigger, so only the compiled table says who is enabled.
    describe('a gated member beside an ungated owner', () => {
      const boundTo = (agentId: AgentId, daemonId: string, sessionKey: string) => ({
        botId: BOT,
        sessionKey,
        agentId,
        daemonId
      })
      const broadcasts = (type: RelayCpFrameType) => ch.sends.filter((send) => send.type === type)
      const bobRules = () => {
        const spec = upserts.filter((u) => u.daemonId === D2).at(-1)!.spec as unknown as IntegrationSpec
        return spec.core.bindRules.map((rule) => rule.channel)
      }

      beforeEach(() => {
        gatedAgents = new Set([BOB])
        channels = [
          channel({ integrationId: INT_A, channelId: 'C7', agentId: ALICE, trigger: 'mention' }),
          channel({ integrationId: INT_B, channelId: 'C7', agentId: null, trigger: 'mention' }),
          channel({ integrationId: INT_B, channelId: 'C8', agentId: BOB, trigger: 'mention' }),
          channel({ integrationId: INT_B, channelId: 'C9', agentId: BOB, trigger: 'off' }),
          channel({ integrationId: INT_A, channelId: 'D1', kind: 'im', agentId: ALICE, trigger: 'any' }),
          channel({ integrationId: INT_B, channelId: 'D2', kind: 'im', agentId: BOB, trigger: 'any' })
        ]
      })

      it('ships daemon rules for exactly the conversations the compiled table grants it', async () => {
        const orch = makeOrch()
        await orch.syncBot(BOT)
        const conversations = [...new Set(channels.map((row) => row.channelId))]
        const granted: string[] = []
        for (const id of conversations) if (await orch.memberGranted(BOT, INT_B, id)) granted.push(id)
        expect(granted).toEqual(['C8', 'D2'])
        expect(bobRules().sort()).toEqual(granted)
      })

      it('answers no lookup with a binding to it where its sibling owns the channel', async () => {
        threadBinding = { agentId: BOB, daemonId: DaemonId(D2) }
        threadParticipants = [
          { sessionKey: 'C7/1.1', agentId: BOB, daemonId: DaemonId(D2) },
          { sessionKey: 'C7/1.1', agentId: ALICE, daemonId: DaemonId(D1) }
        ]
        const res = await makeOrch().lookupThread({ botId: BOT, sessionKey: 'C7/1.1' })
        expect(res.target).toBeNull()
        expect(res.participants).toEqual([{ agentId: ALICE, daemonId: D1 }])
      })

      it('compiles the table at most once for a lookup naming several gated agents', async () => {
        gatedAgents = new Set([ALICE, BOB])
        threadBinding = { agentId: BOB, daemonId: DaemonId(D2) }
        threadParticipants = [
          { sessionKey: 'C8/1.1', agentId: ALICE, daemonId: DaemonId(D1) },
          { sessionKey: 'C8/1.1', agentId: BOB, daemonId: DaemonId(D2) }
        ]
        const orch = makeOrch()
        const plan = vi.spyOn(orch as unknown as { plan: () => Promise<unknown> }, 'plan')
        const res = await orch.lookupThread({ botId: BOT, sessionKey: 'C8/1.1' })
        expect(res.target).toEqual({ agentId: BOB, daemonId: D2 })
        expect(res.participants).toEqual([{ agentId: BOB, daemonId: D2 }])
        expect(plan).toHaveBeenCalledTimes(1)
      })

      it('neither stores nor broadcasts a thread report naming it where it holds no grant', async () => {
        const orch = makeOrch()
        for (const sessionKey of ['C7/1.1', 'C9/1.1', 'C0NOWHERE/1.1']) {
          await orch.recordThreadAssign(boundTo(BOB, D2, sessionKey))
          await orch.recordThreadParticipant(boundTo(BOB, D2, sessionKey))
        }
        expect(threadParticipants).toEqual([])
        expect(broadcasts('rc/assign')).toEqual([])
        expect(broadcasts('rc/participant-assign')).toEqual([])
      })

      it('stores the reports of an ungated member anywhere, and its own where an editor enabled it', async () => {
        const orch = makeOrch()
        await orch.recordThreadAssign(boundTo(ALICE, D1, 'C7/1.1'))
        await orch.recordThreadAssign(boundTo(BOB, D2, 'C8/1.1'))
        await orch.recordThreadParticipant(boundTo(BOB, D2, 'C8/2.1'))
        expect(threadParticipants.map((p) => [p.agentId, p.sessionKey])).toEqual([
          [ALICE, 'C7/1.1'],
          [BOB, 'C8/1.1'],
          [BOB, 'C8/2.1']
        ])
        expect(broadcasts('rc/assign')).toHaveLength(2)
        expect(broadcasts('rc/participant-assign')).toHaveLength(1)
      })

      it('reads a grant in a conversation whose own id contains a slash', async () => {
        channels = [
          channel({ integrationId: INT_B, channelId: 'spaces/AAA', agentId: BOB, trigger: 'mention' }),
          channel({ integrationId: INT_A, channelId: 'spaces/AAAB', agentId: ALICE, trigger: 'mention' })
        ]
        const orch = makeOrch()
        await orch.recordThreadAssign(boundTo(BOB, D2, 'spaces/AAA/spaces/AAA/threads/T1'))
        await orch.recordThreadAssign(boundTo(BOB, D2, 'spaces/AAAB/spaces/AAAB/threads/T1'))
        expect(threadParticipants.map((p) => p.sessionKey)).toEqual(['spaces/AAA/spaces/AAA/threads/T1'])
      })
    })
  })

  it('releases the bot (rc/bot-unassign) when transport is socket (no relay ingress)', async () => {
    botRow = bot({ transport: 'socket' })
    await makeOrch().syncBot(BOT)
    expect(ch.sends.some((s) => s.type === 'rc/bot-unassign')).toBe(true)
  })

  it('setChannelAgent makes the pick the sole owner of the channel + pushes rc/routes', async () => {
    botRow = bot()
    // Start with C7 owned by alice (on alice's install); no row on bob's install.
    channels = [channel({ integrationId: INT_A, channelId: 'C7', agentId: ALICE, trigger: 'any' })]
    const orch = makeOrch()
    // Operator picks BOB as C7's default in the modal.
    await orch.setChannelAgent(BOT, 'C7', BOB)

    // alice's row for C7 is cleared; bob's install now owns C7.
    const aliceRow = channels.find((c) => c.integrationId === INT_A && c.channelId === 'C7')
    const bobRow = channels.find((c) => c.integrationId === INT_B && c.channelId === 'C7')
    expect(aliceRow?.agentId).toBeNull()
    expect(bobRow).toMatchObject({ agentId: BOB, trigger: 'any' })

    // and the relay got a hot rc/routes with C7 scoped to bob.
    const routes = ch.sends.filter((s) => s.type === 'rc/routes')
    expect(routes.length).toBeGreaterThan(0)
    const last = routes[routes.length - 1]!.payload as { routes: { agentId: string; scope?: { channel?: string } }[] }
    expect(last.routes.some((r) => r.scope?.channel === 'C7' && r.agentId === BOB)).toBe(true)
  })

  it('keeps an in-Slack owner move to a gated agent Off', async () => {
    gatedAgents = new Set([BOB])
    channels = [
      channel({ integrationId: INT_A, channelId: 'C7', agentId: ALICE, trigger: 'any' }),
      channel({ integrationId: INT_B, channelId: 'C7', agentId: null, trigger: 'off' })
    ]

    await makeOrch().setChannelAgent(BOT, 'C7', BOB)

    expect(channels.find((row) => row.integrationId === INT_A)).toMatchObject({ agentId: null, trigger: 'off' })
    expect(channels.find((row) => row.integrationId === INT_B)).toMatchObject({ agentId: BOB, trigger: 'off' })
    const routes = ch.sends.filter((send) => send.type === 'rc/routes').at(-1)?.payload as RcBotAssign
    expect(routes.routes.some((route) => route.scope?.channel === 'C7')).toBe(false)
  })

  // resource-visibility.md §14.10: a gated member's own new room opens to it without an editor.
  describe('a room a gated member makes', () => {
    const lastRoutes = () => ch.sends.filter((send) => send.type === 'rc/routes').at(-1)?.payload as RcBotAssign
    const rowOf = (integrationId: IntegrationId) =>
      channels.find((row) => row.integrationId === integrationId && row.channelId === 'C0ROOM')

    it('tells relays while it is opening, then opens it to that member as its owner', async () => {
      gatedAgents = new Set([BOB])
      channels = []
      const orch = makeOrch()

      await orch.roomOpening(BOT, INT_B)
      expect(lastRoutes().roomOpeningMs).toBeGreaterThan(0)

      expect(await orch.openRoom(BOT, INT_B, 'C0ROOM')).toBe(true)
      expect(rowOf(INT_B)).toMatchObject({ agentId: BOB, trigger: 'mention', triggerChosen: false })
      expect(rowOf(INT_A)).toMatchObject({ agentId: null, trigger: 'mention', triggerChosen: false })
      expect(lastRoutes().roomOpeningMs).toBeUndefined()
      expect(lastRoutes().routes.filter((route) => route.scope?.channel === 'C0ROOM')).toEqual([
        expect.objectContaining({ agentId: BOB, match: { kind: 'mention' } })
      ])
    })

    it('takes over a room a membership report already seeded Off under the earliest agent', async () => {
      gatedAgents = new Set([BOB])
      channels = [
        channel({ integrationId: INT_A, channelId: 'C0ROOM', isCodeSession: true, agentId: ALICE, trigger: 'off' }),
        channel({ integrationId: INT_B, channelId: 'C0ROOM', isCodeSession: true, agentId: null, trigger: 'off' })
      ]

      expect(await makeOrch().openRoom(BOT, INT_B, 'C0ROOM')).toBe(true)
      expect(rowOf(INT_A)).toMatchObject({ agentId: null, trigger: 'mention' })
      expect(rowOf(INT_B)).toMatchObject({ agentId: BOB, trigger: 'mention' })
    })

    it('leaves a room a person turned Off closed, and stops relays waiting for it', async () => {
      gatedAgents = new Set([BOB])
      channels = [
        channel({
          integrationId: INT_B,
          channelId: 'C0ROOM',
          isCodeSession: true,
          agentId: BOB,
          trigger: 'off',
          triggerChosen: true
        })
      ]
      const orch = makeOrch()
      await orch.roomOpening(BOT, INT_B)

      expect(await orch.openRoom(BOT, INT_B, 'C0ROOM')).toBe(false)
      expect(rowOf(INT_B)).toMatchObject({ trigger: 'off', triggerChosen: true })
      expect(lastRoutes().roomOpeningMs).toBeUndefined()
      expect(lastRoutes().routes.some((route) => route.scope?.channel === 'C0ROOM')).toBe(false)
    })

    it('stops relays waiting when the room was never made', async () => {
      const orch = makeOrch()
      await orch.roomOpening(BOT, INT_B)
      await orch.roomAbandoned(BOT)
      expect(lastRoutes().roomOpeningMs).toBeUndefined()
    })

    it('keeps relays waiting while another of the bot’s rooms is still being made', async () => {
      gatedAgents = new Set([BOB])
      channels = []
      const orch = makeOrch()
      await orch.roomOpening(BOT, INT_B)
      await orch.roomOpening(BOT, INT_B)

      await orch.openRoom(BOT, INT_B, 'C0ROOM')
      expect(lastRoutes().roomOpeningMs).toBeGreaterThan(0)
      await orch.roomAbandoned(BOT)
      expect(lastRoutes().roomOpeningMs).toBeUndefined()
    })

    it('gives an ungated member’s room to it on a bot it shares, in place of the earliest agent', async () => {
      channels = [
        channel({ integrationId: INT_A, channelId: 'C0ROOM', isCodeSession: true, agentId: ALICE, trigger: 'mention' }),
        channel({ integrationId: INT_B, channelId: 'C0ROOM', isCodeSession: true, agentId: null, trigger: 'mention' })
      ]
      const orch = makeOrch()

      expect(await orch.roomOpening(BOT, INT_B)).toBe(true)
      expect(lastRoutes().roomOpeningMs).toBeGreaterThan(0)
      expect(await orch.openRoom(BOT, INT_B, 'C0ROOM')).toBe(true)

      expect(rowOf(INT_A)).toMatchObject({ agentId: null, trigger: 'mention' })
      expect(rowOf(INT_B)).toMatchObject({ agentId: BOB, trigger: 'mention', triggerChosen: false })
      expect(lastRoutes().routes.filter((route) => route.scope?.channel === 'C0ROOM')).toEqual([
        expect.objectContaining({ agentId: BOB })
      ])
    })

    it('opens an ungated member’s room that a gated earliest agent had seeded Off', async () => {
      gatedAgents = new Set([ALICE])
      channels = [
        channel({ integrationId: INT_A, channelId: 'C0ROOM', isCodeSession: true, agentId: ALICE, trigger: 'off' }),
        channel({ integrationId: INT_B, channelId: 'C0ROOM', isCodeSession: true, agentId: null, trigger: 'off' })
      ]

      expect(await makeOrch().openRoom(BOT, INT_B, 'C0ROOM')).toBe(true)
      expect(rowOf(INT_A)).toMatchObject({ agentId: null, trigger: 'mention' })
      expect(rowOf(INT_B)).toMatchObject({ agentId: BOB, trigger: 'mention' })
    })

    it('reads a member’s grant from the compiled table, not from the trigger its row repeats', async () => {
      gatedAgents = new Set([BOB])
      channels = [
        // Alice owns C7; Bob's row repeats her trigger and holds no route there.
        channel({ integrationId: INT_A, channelId: 'C7', agentId: ALICE, trigger: 'mention' }),
        channel({ integrationId: INT_B, channelId: 'C7', agentId: null, trigger: 'mention' }),
        channel({ integrationId: INT_B, channelId: 'C8', agentId: BOB, trigger: 'mention' }),
        channel({ integrationId: INT_B, channelId: 'C9', agentId: BOB, trigger: 'off' })
      ]
      const orch = makeOrch()

      expect(await orch.memberGranted(BOT, INT_B, 'C7')).toBe(false)
      expect(await orch.memberGranted(BOT, INT_A, 'C7')).toBe(true)
      expect(await orch.memberGranted(BOT, INT_B, 'C8')).toBe(true)
      expect(await orch.memberGranted(BOT, INT_B, 'C9')).toBe(false)
      expect(await orch.memberGranted(BOT, INT_B, 'C0NOWHERE')).toBe(false)
    })

    it('opens nothing over an existing conversation that is not a code session', async () => {
      gatedAgents = new Set([BOB])
      channels = [
        channel({ integrationId: INT_A, channelId: 'C7', agentId: ALICE, trigger: 'mention' }),
        channel({ integrationId: INT_B, channelId: 'C7', agentId: null, trigger: 'mention' })
      ]

      expect(await makeOrch().openRoom(BOT, INT_B, 'C7')).toBe(false)
      expect(channels.find((row) => row.integrationId === INT_A)).toMatchObject({ agentId: ALICE })
      expect(channels.find((row) => row.integrationId === INT_B)).toMatchObject({ agentId: null })
    })

    it('leaves an ungated agent that has the bot to itself alone', async () => {
      integrations = [integration(INT_A, ALICE)]
      channels = []
      const orch = makeOrch()
      const sent = ch.sends.length

      expect(await orch.roomOpening(BOT, INT_A)).toBe(false)
      expect(await orch.openRoom(BOT, INT_A, 'C0ROOM')).toBe(false)
      expect(channels).toEqual([])
      expect(ch.sends).toHaveLength(sent)
    })
  })

  it('rejects a queued Console update when Slack changes the authorized owner first', async () => {
    gatedAgents = new Set([BOB])
    channels = [
      channel({ integrationId: INT_A, channelId: 'C7', agentId: ALICE, trigger: 'mention' }),
      channel({ integrationId: INT_B, channelId: 'C7', agentId: null, trigger: 'mention' })
    ]
    let releaseChannelList!: () => void
    let channelListReached!: () => void
    const blocked = new Promise<void>((resolve) => {
      releaseChannelList = resolve
    })
    const reached = new Promise<void>((resolve) => {
      channelListReached = resolve
    })
    blockNextChannelList = async () => {
      channelListReached()
      await blocked
    }
    const orch = makeOrch()

    const slackMove = orch.setChannelAgent(BOT, 'C7', BOB)
    await reached
    const consoleUpdate = orch.updateConversation(
      BOT,
      'C7',
      { trigger: 'any' },
      { expectedOwnerAgentId: ALICE, source: 'console' }
    )
    releaseChannelList()

    await slackMove
    expect(await consoleUpdate).toBeNull()
    expect(channels.find((row) => row.integrationId === INT_A)).toMatchObject({ agentId: null, trigger: 'off' })
    expect(channels.find((row) => row.integrationId === INT_B)).toMatchObject({ agentId: BOB, trigger: 'off' })
  })

  it('backfills a missing sibling before the current owner can be removed', async () => {
    channels = [channel({ integrationId: INT_A, channelId: 'C7', name: 'deploys', agentId: ALICE, trigger: 'any' })]

    await makeOrch().prepareIntegrationRemoval(BOT)

    expect(channels.find((row) => row.integrationId === INT_B)).toMatchObject({
      channelId: 'C7',
      name: 'deploys',
      agentId: null,
      trigger: 'any'
    })
  })

  it('fans an HTTP Slack channel snapshot across every install and preserves channel ownership', async () => {
    channels = [
      channel({ integrationId: INT_A, channelId: 'C-old', name: 'old', agentId: null }),
      channel({ integrationId: INT_B, channelId: 'C1', name: null, agentId: BOB })
    ]
    const orch = makeOrch()

    await orch.replaceChannels(BOT, [
      { id: 'C1', name: 'deploys' },
      { id: 'C2', name: 'ops', isPrivate: true }
    ])

    expect(channels).toHaveLength(4)
    expect(channels.some((row) => row.channelId === 'C-old')).toBe(false)
    for (const integrationId of [INT_A, INT_B]) {
      expect(channels).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ integrationId, channelId: 'C1', name: 'deploys', isPrivate: false }),
          expect.objectContaining({ integrationId, channelId: 'C2', name: 'ops', isPrivate: true })
        ])
      )
    }
    expect(channels.find((row) => row.integrationId === INT_B && row.channelId === 'C1')?.agentId).toBe(BOB)
    // C2 was newly invited → seeded to alice (the creating/earliest install) as its
    // default owner, on alice's row only; bob's row for C2 stays un-owned.
    expect(channels.find((row) => row.integrationId === INT_A && row.channelId === 'C2')?.agentId).toBe(ALICE)
    expect(channels.find((row) => row.integrationId === INT_B && row.channelId === 'C2')?.agentId).toBeNull()
    expect(ch.sends.some((send) => send.type === 'rc/routes')).toBe(true)
  })

  /**
   * F9 — the gate on this path is the §5 manifest's
   * `membershipEnumeration: 'authoritative'`, not `platform === 'slack'`.
   *
   * It is load-bearing in the destructive direction: `replaceChannels` REPLACES
   * the stored set, so applying it to a platform whose rows are discovered from
   * traffic would delete conversations no snapshot can restore. Slack is the one
   * platform that declares an authoritative snapshot today, so these cases also
   * pin that the rewrite did not widen the arm.
   */
  it('applies the snapshot only for a platform declaring authoritative membership', async () => {
    for (const platform of ['telegram', 'discord', 'feishu', 'mastodon']) {
      channels = [channel({ integrationId: INT_A, channelId: 'C-known', name: 'known', agentId: ALICE })]
      botRow = bot({ platform })
      await makeOrch().replaceChannels(BOT, [{ id: 'C1', name: 'deploys' }])
      // Untouched: no row added, none dropped, no route push.
      expect(
        channels.map((c) => c.channelId),
        platform
      ).toEqual(['C-known'])
      expect(
        ch.sends.some((send) => send.type === 'rc/routes'),
        platform
      ).toBe(false)
    }

    channels = [channel({ integrationId: INT_A, channelId: 'C-known', name: 'known', agentId: ALICE })]
    botRow = bot({ platform: 'slack' })
    await makeOrch().replaceChannels(BOT, [{ id: 'C1', name: 'deploys' }])
    // Slack alone declares the authoritative snapshot: the stale row is dropped
    // and the reported one is fanned across both installs.
    expect([...new Set(channels.map((c) => c.channelId))]).toEqual(['C1'])
    expect(ch.sends.some((send) => send.type === 'rc/routes')).toBe(true)
  })

  it('seeds a newly-invited channel with the creating (earliest) agent as its default owner', async () => {
    channels = [channel({ integrationId: INT_B, channelId: 'C1', agentId: BOB, trigger: 'mention' })]
    await makeOrch().replaceChannels(BOT, [
      { id: 'C1', name: 'deploys' },
      { id: 'C2', name: 'ops' }
    ])
    // C2 (brand new) → owned by alice, the bot's creating agent; one owner per channel.
    expect(channels.find((c) => c.integrationId === INT_A && c.channelId === 'C2')?.agentId).toBe(ALICE)
    expect(channels.find((c) => c.integrationId === INT_B && c.channelId === 'C2')?.agentId).toBeNull()
    // C1 (already known, owned by bob) is left untouched.
    expect(channels.find((c) => c.integrationId === INT_B && c.channelId === 'C1')?.agentId).toBe(BOB)
  })

  it('repairs a known ownerless channel to the earliest active agent', async () => {
    channels = [
      channel({ integrationId: INT_A, channelId: 'C1', agentId: null }),
      channel({ integrationId: INT_B, channelId: 'C1', agentId: null })
    ]
    await makeOrch().replaceChannels(BOT, [{ id: 'C1', name: 'deploys' }])
    expect(channels.find((c) => c.integrationId === INT_A && c.channelId === 'C1')?.agentId).toBe(ALICE)
    expect(channels.find((c) => c.integrationId === INT_B && c.channelId === 'C1')?.agentId).toBeNull()
  })

  it('transfers an ownerless channel to the earliest remaining integration', async () => {
    integrations = [integration(INT_B, BOB)]
    botRow = bot({ agentIds: [BOB] })
    channels = [channel({ integrationId: INT_B, channelId: 'C1', agentId: null })]

    await makeOrch().syncBot(BOT)

    expect(channels).toEqual([expect.objectContaining({ integrationId: INT_B, channelId: 'C1', agentId: BOB })])
    const assign = ch.sends.find((send) => send.type === 'rc/bot-assign')?.payload as RcBotAssign
    expect(assign.routes).toEqual([
      expect.objectContaining({ agentId: BOB, scope: { channel: 'C1' }, match: { kind: 'mention' } }),
      expect.objectContaining({ agentId: BOB, match: { kind: 'keyword', value: 'bob' } })
    ])
  })

  it('keeps an automatic ownerless fallback to a gated agent Off', async () => {
    integrations = [integration(INT_B, BOB)]
    botRow = bot({ agentIds: [BOB] })
    gatedAgents = new Set([BOB])
    channels = [channel({ integrationId: INT_B, channelId: 'C1', agentId: null, trigger: 'any' })]

    await makeOrch().syncBot(BOT)

    expect(channels).toEqual([
      expect.objectContaining({ integrationId: INT_B, channelId: 'C1', agentId: BOB, trigger: 'off' })
    ])
    const assign = ch.sends.find((send) => send.type === 'rc/bot-assign')?.payload as RcBotAssign
    expect(assign.routes).toEqual([])
  })

  it('defers placement when no relay is connected', async () => {
    relayReg = new RelayRegistry() // none connected
    botRow = bot()
    const orch = makeOrch()
    await orch.syncBot(BOT)
    expect(orch.hasConnectedRelay()).toBe(false)
    expect(ch.sends).toEqual([]) // nothing broadcast
  })

  it('stamps teamId + botUserId into the rc/bot-assign ingress bag for a platform-app install', async () => {
    // A distributed app's install: every workspace shares the app id + signing
    // secret, so the relay may only demux this bot on (api_app_id, team_id).
    // §6.7: the opaque ingress bag is the ONE carrier of that demux identity.
    botRow = bot({ slackAppId: 'APLATFORM', teamId: 'T1WORKSPACE', botUserId: 'U0BOT' })

    await makeOrch().syncBot(BOT)

    const assign = ch.sends.find((send) => send.type === 'rc/bot-assign')?.payload as RcBotAssign
    expect(assign.ingress).toEqual({ apiAppId: 'APLATFORM', teamId: 'T1WORKSPACE', botUserId: 'U0BOT' })
  })

  it('revokeBot marks the bot + installs revoked, unassigns, and pulls the daemon specs', async () => {
    await makeOrch().revokeBot(BOT, 'app_uninstalled')

    expect(botRevokedAt).toBeInstanceOf(Date)
    expect(integrations.map((i) => i.status)).toEqual(['revoked', 'revoked'])
    // The release carries the generation it revoked, so a relay that already holds
    // a newer assignment (a re-install that overtook this broadcast) drops it.
    expect(ch.sends).toEqual([{ type: 'rc/bot-unassign', payload: { botId: BOT, credentialRevision: 1 } }])
    // Both member agents are placed (ALICE→D1, BOB→D2): each daemon loses its spec.
    expect(removals).toEqual([
      { daemonId: D1, integrationId: INT_A },
      { daemonId: D2, integrationId: INT_B }
    ])
  })

  // A daemon socket's report takes the same revocation, but a socket bot never had a relay ingest to release.
  it('revokeBot on a socket bot pulls the daemon specs without a relay release', async () => {
    botRow = bot({ transport: 'socket', shareable: false })

    await expect(makeOrch().revokeBot(BOT, 'app_uninstalled', { eventAtMs: Date.now() })).resolves.toEqual({
      applied: true
    })

    expect(integrations.map((i) => i.status)).toEqual(['revoked', 'revoked'])
    expect(ch.sends).toEqual([])
    expect(removals).toEqual([
      { daemonId: D1, integrationId: INT_A },
      { daemonId: D2, integrationId: INT_B }
    ])
  })

  // Slack does not guarantee lifecycle-event ordering: an `app_uninstalled` from a
  // PRIOR install can be delivered after the workspace re-installed. Applying it
  // would revoke a live, freshly-authorized bot and kill its integrations.
  it('revokeBot ignores a report whose credential generation was superseded', async () => {
    botRow = bot({ credentialRevision: 2 }) // re-install bumped it since the event

    await makeOrch().revokeBot(BOT, 'app_uninstalled', { revision: 1 })

    expect(botRevokedAt).toBeNull() // fresh install untouched…
    expect(integrations.map((i) => i.status)).toEqual(['active', 'active'])
    expect(ch.sends).toEqual([]) // …not unassigned from the pool…
    expect(removals).toEqual([]) // …and its daemon specs stay
  })

  // The load-bearing arm: a relay that already received the re-install's assignment
  // echoes the NEW revision, so only the event's own occurrence time reveals that it
  // predates the credential it would kill.
  it('revokeBot ignores a report that predates the current credential', async () => {
    const installedAt = new Date('2026-07-29T12:00:00Z')
    botRow = bot({ credentialRevision: 2, credentialInstalledAt: installedAt })

    await makeOrch().revokeBot(BOT, 'app_uninstalled', {
      revision: 2, // current — only the timestamp can catch this one
      eventAtMs: installedAt.getTime() - 60_000
    })

    expect(botRevokedAt).toBeNull()
    expect(integrations.map((i) => i.status)).toEqual(['active', 'active'])
    expect(removals).toEqual([])
  })

  it('revokeBot applies a report from the CURRENT generation', async () => {
    const installedAt = new Date('2026-07-29T12:00:00Z')
    botRow = bot({ credentialRevision: 2, credentialInstalledAt: installedAt })

    await makeOrch().revokeBot(BOT, 'app_uninstalled', {
      revision: 2,
      eventAtMs: installedAt.getTime() + 60_000 // uninstalled AFTER this credential
    })

    expect(botRevokedAt).toBeInstanceOf(Date)
    expect(integrations.map((i) => i.status)).toEqual(['revoked', 'revoked'])
    expect(removals).toHaveLength(2)
  })

  // The revoke commits, but a re-install wins the bot row the instant it is
  // released and broadcasts its own assign. Emitting the teardown then would tear
  // down a credential this report no longer describes.
  it('revokeBot skips its teardown effects when the credential moved after the commit', async () => {
    // `bumpRevisionAfterFirstGet` makes the post-commit re-read observe a newer
    // generation — exactly what a re-install that won the row lock leaves behind.
    bumpRevisionAfterFirstGet = true

    await makeOrch().revokeBot(BOT, 'app_uninstalled')

    expect(ch.sends).toEqual([]) // no bot-unassign racing the fresh assign
    expect(removals).toEqual([]) // no spec pulled off the re-installed bot
  })

  it('revokeBot records a reporter that names no evidence as a lifecycle event without a code', async () => {
    await makeOrch().revokeBot(BOT, 'app_uninstalled', { eventAtMs: Date.now() })

    expect(botRevocation).toEqual({ reason: 'app_uninstalled', evidence: 'event', code: null })
  })

  it('revokeBot records a probe’s evidence and the platform code it carried', async () => {
    await makeOrch().revokeBot(BOT, 'tokens_revoked', { revision: 1 }, { evidence: 'probe', code: 'token_revoked' })

    expect(botRevocation).toEqual({ reason: 'tokens_revoked', evidence: 'probe', code: 'token_revoked' })
    expect(integrations.map((i) => i.status)).toEqual(['revoked', 'revoked'])
  })

  // An ambiguous rejection is a mark on the bot, never a revocation: nothing downstream of one may move.
  it('recordCredentialCheck marks a rejection without revoking, releasing, or pulling a spec', async () => {
    const observedAtMs = Date.UTC(2026, 8, 1)

    await expect(
      makeOrch().recordCredentialCheck(
        { botId: BOT, credentialRevision: 1, result: 'rejected', code: 'invalid_auth', observedAtMs },
        RELAY
      )
    ).resolves.toEqual({ applied: true })

    // The reporting relay rides along: the mark aggregates each relay's own latest observation.
    expect(credentialChecks).toEqual([
      { relayId: RELAY, result: 'rejected', code: 'invalid_auth', revision: 1, observedAt: new Date(observedAtMs) }
    ])
    expect(botRevokedAt).toBeNull()
    expect(integrations.map((i) => i.status)).toEqual(['active', 'active'])
    expect(ch.sends).toEqual([])
    expect(removals).toEqual([])
  })

  it('recordCredentialCheck reports a check of a replaced credential as not applied', async () => {
    botRow = bot({ credentialRevision: 2 })

    await expect(
      makeOrch().recordCredentialCheck({ botId: BOT, credentialRevision: 1, result: 'ok', observedAtMs: 1 }, RELAY)
    ).resolves.toEqual({ applied: false })
    expect(credentialChecks).toEqual([{ relayId: RELAY, result: 'ok', revision: 1, observedAt: new Date(1) }])
  })

  it('revokeBot is idempotent — a duplicate report finds no active installs', async () => {
    const orch = makeOrch()
    await orch.revokeBot(BOT, 'tokens_revoked')
    removals = []
    ch.sends.length = 0

    await orch.revokeBot(BOT, 'tokens_revoked')

    expect(removals).toEqual([]) // nothing left to pull
    expect(ch.sends).toEqual([{ type: 'rc/bot-unassign', payload: { botId: BOT, credentialRevision: 1 } }]) // re-stamp only
  })

  describe('an ownerAsDefault platform (§5 `ownerAsDefault`)', () => {
    // A connected Linear workspace: each team row's owner is that CONVERSATION's default rather
    // than a channel-scoped route, which would outrank the keyword and continuity rungs.
    const TEAM_A = 'team-linear-a'
    const TEAM_B = 'team-linear-b'
    // The real Linear provider needs a token service and a live app config; this compile reads
    // nothing from it but the relay projection's existence, so a relabelled stub is enough.
    const LINEAR_PLATFORMS = buildCpPlatformRegistry([
      { ...createSlackCpProvider({}), platformId: 'linear' } as CpPlatformProvider
    ])

    beforeEach(() => {
      botRow = bot({ platform: 'linear' } as Partial<BotRecord>)
      integrations = [
        { ...integration(INT_A, ALICE), platform: 'linear' },
        { ...integration(INT_B, BOB), platform: 'linear' }
      ]
      channels = [
        channel({ integrationId: INT_B, channelId: TEAM_A, agentId: BOB, trigger: 'mention' }),
        channel({ integrationId: INT_A, channelId: TEAM_B, agentId: ALICE, trigger: 'mention' })
      ]
    })

    it('emits NO channel-scoped route and projects each row owner into conversationDefaults', async () => {
      await makeOrch(LINEAR_PLATFORMS).syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')?.payload as RcBotAssign

      // The whole correction: a scoped `mention` rule here would be the FIRST rung, and every
      // Linear event marks the app as mentioned — so it would swallow keyword selection and
      // thread continuity alike. The owner rides the per-conversation default rung instead.
      expect(assign.routes.some((r) => r.scope !== undefined)).toBe(false)
      const keywords = assign.routes
        .filter((r) => r.match.kind === 'keyword')
        .map((r) => (r.match as { value: string }).value)
        .sort()
      expect(keywords).toEqual(['alice', 'bob'])
      expect(assign.ownerAsDefault).toBe(true)
      expect([...assign.conversationDefaults].sort((a, b) => a.channel.localeCompare(b.channel))).toEqual([
        { channel: TEAM_A, agentId: BOB, daemonId: D2, integrationId: INT_B },
        { channel: TEAM_B, agentId: ALICE, daemonId: D1, integrationId: INT_A }
      ])
      // The group default keeps its GENERIC earliest-non-gated derivation as the backstop for a
      // team that has no row yet — ALICE installs first.
      expect(assign.defaultAgentId).toBe(ALICE)
      expect(assign.defaultDaemonId).toBe(D1)
    })

    it('leaves an Off row out of the defaults, so a muted team resolves to nothing', async () => {
      channels = [
        channel({ integrationId: INT_B, channelId: TEAM_A, agentId: BOB, trigger: 'off' }),
        channel({ integrationId: INT_A, channelId: TEAM_B, agentId: ALICE, trigger: 'mention' })
      ]
      await makeOrch(LINEAR_PLATFORMS).syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')?.payload as RcBotAssign
      expect(assign.conversationDefaults.map((d) => d.channel)).toEqual([TEAM_B])
      expect(assign.mutedChannels).toContain(TEAM_A)
      // The generic backstop is untouched by the mute — it is what a team with no row falls to.
      expect(assign.defaultAgentId).toBe(ALICE)
    })

    it('gives a GATED member its grant as the team default, and no unscoped keyword rung', async () => {
      // §14 gating applies here as everywhere. The shared-bot model has exactly one grant a gated
      // agent can hold in a conversation — owning the row while it is not Off — and on an
      // `ownerAsDefault` platform that fact lives in `conversationDefaults`, not in a scoped route.
      gatedAgents = new Set([BOB])
      await makeOrch(LINEAR_PLATFORMS).syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')?.payload as RcBotAssign

      expect(assign.gatedAgentIds).toEqual([BOB])
      expect(assign.conversationDefaults).toContainEqual({
        channel: TEAM_A,
        agentId: BOB,
        daemonId: D2,
        integrationId: INT_B
      })
      // No UNSCOPED rung may name it, and an `ownerAsDefault` platform emits no scoped one either.
      expect(assign.routes.some((r) => r.agentId === BOB)).toBe(false)
      expect(assign.defaultAgentId).toBe(ALICE)
    })

    it('keeps a gated member OUT of the defaults once its row is Off — the seat is the grant', async () => {
      gatedAgents = new Set([BOB])
      channels = [
        channel({ integrationId: INT_B, channelId: TEAM_A, agentId: BOB, trigger: 'off' }),
        channel({ integrationId: INT_A, channelId: TEAM_B, agentId: ALICE, trigger: 'mention' })
      ]
      await makeOrch(LINEAR_PLATFORMS).syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')?.payload as RcBotAssign

      expect(assign.conversationDefaults.map((d) => d.channel)).toEqual([TEAM_B])
      expect(assign.mutedChannels).toContain(TEAM_A)
      expect(assign.offChannels).toContain(TEAM_A)
    })

    it('carries the defaults on the rc/routes HOT UPDATE, so an owner edit converges', async () => {
      // An owner edit persists and converges through syncRoutes — without the field on the hot
      // update every connected relay would keep the old default, and with it the old grant.
      await makeOrch(LINEAR_PLATFORMS).setChannelAgent(BOT, TEAM_A, ALICE)
      const routes = ch.sends.filter((s) => s.type === 'rc/routes').at(-1)!.payload as RcRoutes
      expect(routes.conversationDefaults).toContainEqual({
        channel: TEAM_A,
        agentId: ALICE,
        daemonId: D1,
        integrationId: INT_A
      })
      expect(routes.routes.some((r) => r.scope !== undefined)).toBe(false)
    })

    it('gates that same agent on an ORDINARY bot the same way, through its ownership route', async () => {
      // The one predicate is now the platform-blind `isGatedAgent`, so the fences an ordinary bot
      // applies are unchanged — what differs is only WHERE the owner is delivered.
      gatedAgents = new Set([BOB])
      botRow = bot()
      integrations = [integration(INT_A, ALICE), integration(INT_B, BOB)]
      channels = [channel({ integrationId: INT_B, channelId: 'C1', agentId: BOB, trigger: 'mention' })]
      await makeOrch().syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')?.payload as RcBotAssign

      expect(assign.gatedAgentIds).toEqual([BOB])
      expect(assign.defaultAgentId).toBe(ALICE)
      expect(assign.routes.some((r) => r.agentId === BOB && r.match.kind === 'keyword')).toBe(false)
    })
  })

  describe('By decision conversations (decisions.md §7.1)', () => {
    const DECISION = '99999999-9999-4999-8999-999999999999'
    const gate = { type: 'gate' as const, decisionId: DECISION, when: { type: 'boolean' as const, values: [true] } }
    const definition: DecisionBundleDefinition = {
      id: DECISION,
      orgId: ORG,
      name: 'Needs help',
      providerId: 'typesafe',
      model: 'jev-1.13.0',
      question: { type: 'boolean', instructions: 'Is help needed?', criteria: { true: 'Yes', false: 'No' } }
    }
    const decisionChannel = (over: Partial<IntegrationChannelRecord> = {}) =>
      channel({
        integrationId: INT_B,
        channelId: 'C1',
        agentId: BOB,
        trigger: 'decision',
        decisionBinding: gate,
        decisionDefinition: definition,
        ...over
      })
    let modern: FakeChannel
    const lastOf = (relay: FakeChannel, type: RelayCpFrameType) =>
      relay.sends.filter((send) => send.type === type).at(-1)?.payload as RcBotAssign | RcRoutes | undefined

    beforeEach(() => {
      decisionDefinitions = { [DECISION]: definition }
      modern = new FakeChannel('55555555-5555-4555-8555-555555555556', [DECISION_TRIGGER_V1_FEATURE])
      relayReg.add(modern)
      channels = [decisionChannel()]
    })

    it('compiles a decision candidate route with its decisionId for a capable daemon', async () => {
      daemonFeatures = { [D2]: [DECISION_TRIGGER_V1_FEATURE] }
      await makeOrch().syncBot(BOT)
      const assign = lastOf(modern, 'rc/bot-assign')!
      expect(assign.routes.filter((r) => r.scope?.channel === 'C1')).toEqual([
        {
          agentId: BOB,
          daemonId: D2,
          integrationId: INT_B,
          scope: { channel: 'C1' },
          match: { kind: 'decision' },
          decisionId: DECISION
        }
      ])
      expect(assign.mutedChannels).not.toContain('C1')
      // The relay that predates the feature gets the route stripped and the conversation held.
      const legacy = lastOf(ch, 'rc/bot-assign')!
      expect(legacy.routes.some((r) => r.match.kind === 'decision')).toBe(false)
      expect(legacy.mutedChannels).toContain('C1')
      // The send-only spec still carries the bundle for the daemon's hold.
      const pushed = upserts.find((u) => u.daemonId === D2)?.spec as unknown as {
        core: { decisions: { bindings: unknown[] } }
      }
      expect(pushed.core.decisions.bindings).toHaveLength(1)
    })

    it('holds the conversation when the target daemon lacks the feature or the gate needs review', async () => {
      daemonFeatures = { [D2]: [] }
      await makeOrch().syncBot(BOT)
      expect(lastOf(modern, 'rc/bot-assign')!.mutedChannels).toContain('C1')
      expect(lastOf(modern, 'rc/bot-assign')!.routes.some((r) => r.match.kind === 'decision')).toBe(false)

      daemonFeatures = { [D2]: [DECISION_TRIGGER_V1_FEATURE] }
      channels = [decisionChannel({ decisionNeedsReview: true })]
      await makeOrch().syncRoutes(BOT)
      const routes = lastOf(modern, 'rc/routes')!
      expect(routes.mutedChannels).toContain('C1')
      expect(routes.routes.some((r) => r.match.kind === 'decision' || r.match.kind === 'auto')).toBe(false)
    })

    it('keeps the decision route for an offline daemon, since only a connected one is known to lack the feature', async () => {
      await makeOrch().syncBot(BOT)
      const assign = lastOf(modern, 'rc/bot-assign')!
      expect(assign.routes.filter((r) => r.scope?.channel === 'C1')).toMatchObject([
        { daemonId: D2, match: { kind: 'decision' }, decisionId: DECISION }
      ])
      expect(assign.mutedChannels).not.toContain('C1')
    })

    it('recompiles a held conversation once its daemon reconnects with the feature', async () => {
      daemonFeatures = { [D2]: [] }
      const orch = makeOrch()
      await orch.syncBot(BOT)
      expect(lastOf(modern, 'rc/bot-assign')!.mutedChannels).toContain('C1')
      const before = modern.sends.length
      // Still without the feature: nothing to recompile.
      await orch.daemonReady(D2)
      expect(modern.sends).toHaveLength(before)
      daemonFeatures = { [D2]: [DECISION_TRIGGER_V1_FEATURE] }
      await orch.daemonReady(D2)
      const routes = lastOf(modern, 'rc/routes')!
      expect(routes.mutedChannels).not.toContain('C1')
      expect(routes.routes.some((r) => r.match.kind === 'decision' && r.decisionId === DECISION)).toBe(true)
      // The hold is consumed: a second ready is a no-op.
      const after = modern.sends.length
      await orch.daemonReady(D2)
      expect(modern.sends).toHaveLength(after)
    })

    it('replays a stripped assignment to a relay without the feature and a full one otherwise', async () => {
      daemonFeatures = { [D2]: [DECISION_TRIGGER_V1_FEATURE] }
      const orch = makeOrch()
      await orch.replayTo(ch)
      await orch.replayTo(modern)
      expect(lastOf(ch, 'rc/bot-assign')!.routes.some((r) => r.match.kind === 'decision')).toBe(false)
      expect(lastOf(modern, 'rc/bot-assign')!.routes.some((r) => r.match.kind === 'decision')).toBe(true)
    })

    it('replicates the trigger and binding to every sibling, including a backfilled one, and Mention clears all', async () => {
      channels = [channel({ integrationId: INT_B, channelId: 'C1', agentId: BOB, trigger: 'mention' })]
      const orch = makeOrch()
      const updated = await orch.updateConversation(BOT, 'C1', { trigger: 'decision', decisionBinding: gate })
      expect(updated).toMatchObject({ trigger: 'decision', decisionBinding: gate, decisionDefinition: definition })
      for (const integrationId of [INT_A, INT_B]) {
        expect(channels.find((c) => c.integrationId === integrationId && c.channelId === 'C1')).toMatchObject({
          trigger: 'decision',
          decisionBinding: gate,
          decisionNeedsReview: false,
          triggerChosen: true
        })
      }
      await orch.updateConversation(BOT, 'C1', { trigger: 'mention' })
      for (const row of channels.filter((c) => c.channelId === 'C1'))
        expect(row).toMatchObject({ trigger: 'mention', decisionBinding: null, decisionNeedsReview: false })
    })

    it('keeps the binding on a sibling backfilled before the owner integration is removed', async () => {
      const orch = makeOrch()
      await orch.prepareIntegrationRemoval(BOT)
      channels = channels.filter((c) => c.integrationId !== INT_B)
      integrations = integrations.filter((i) => i.id !== INT_B)
      await orch.syncBot(BOT)
      expect(channels.find((c) => c.integrationId === INT_A && c.channelId === 'C1')).toMatchObject({
        trigger: 'decision',
        decisionBinding: gate
      })
    })

    it('keeps a session-mode-only patch from dropping the binding', async () => {
      await makeOrch().updateConversation(BOT, 'C1', { sessionMode: 'append' })
      for (const row of channels.filter((c) => c.channelId === 'C1'))
        expect(row).toMatchObject({ trigger: 'decision', decisionBinding: gate, sessionMode: 'append' })
    })
  })

  describe('shared-bot By decision routing (message-intake.md §6)', () => {
    const DECISION = '99999999-9999-4999-8999-999999999998'
    const D3 = '33333333-3333-4333-8333-333333333333'
    const both = [DECISION_TRIGGER_V1_FEATURE, DECISION_ROUTING_V1_FEATURE]
    const definition: DecisionBundleDefinition = {
      id: DECISION,
      orgId: ORG,
      name: 'Triage',
      providerId: 'typesafe',
      model: 'jev-1.13.0',
      question: { type: 'boolean', instructions: 'Is it billing?', criteria: { true: 'Yes', false: 'No' } }
    }
    const config = {
      enabled: true,
      decisionId: DECISION,
      rules: [
        {
          id: 'r1',
          when: { type: 'boolean' as const, values: [true] },
          action: { type: 'agent' as const, agentId: ALICE }
        },
        {
          id: 'r2',
          when: { type: 'boolean' as const, values: [false] },
          action: { type: 'agent' as const, agentId: BOB }
        }
      ],
      otherwise: { type: 'default_agent' as const }
    }
    const join = {
      decisionId: DECISION,
      enabled: true,
      needsReview: false,
      botShared: true,
      targetAgentIds: [ALICE, BOB]
    }
    const routedRow = (integrationId: IntegrationId, agentId: AgentId | null) =>
      channel({
        integrationId,
        channelId: 'C1',
        agentId,
        trigger: 'decision',
        decisionBinding: { type: 'shared_bot_routing' },
        decisionRouting: join
      })
    let modern: FakeChannel
    const lastOf = (relay: FakeChannel, type: RelayCpFrameType) =>
      relay.sends.filter((send) => send.type === type).at(-1)?.payload as RcBotAssign | RcRoutes | undefined
    const pushedTo = (daemonId: string) =>
      upserts.filter((u) => u.daemonId === daemonId).at(-1)?.spec as unknown as IntegrationSpec | undefined

    beforeEach(() => {
      modern = new FakeChannel('55555555-5555-4555-8555-555555555556', [...both, DECISION_ROUTING_FORWARD_V1_FEATURE])
      relayReg = new RelayRegistry()
      relayReg.add(modern)
      routingRecord = { botId: BOT, orgId: ORG, config, needsReview: false, updatedAt: new Date(0), definition }
      channels = [routedRow(INT_B, BOB), routedRow(INT_A, null)]
      liveDaemons = new Set([D1, D2])
      daemonCreatedAt = { [D1]: 200, [D2]: 100 }
      daemonFeatures = { [D1]: both, [D2]: both }
    })

    it("projects the default agent's daemon as host, and sends the router to that daemon only", async () => {
      dutyHolders = { [BOB]: [D3] }
      await makeOrch().syncBot(BOT)
      const assign = lastOf(modern, 'rc/bot-assign')!
      expect(assign.routedConversations).toEqual([
        { channel: 'C1', decisionId: DECISION, evaluationDaemonId: D1, targetAgentIds: [ALICE, BOB] }
      ])
      expect(assign.routes.filter((r) => r.scope?.channel === 'C1')).toEqual([
        {
          agentId: BOB,
          daemonId: D2,
          integrationId: INT_B,
          scope: { channel: 'C1' },
          match: { kind: 'decision' },
          decisionId: DECISION
        }
      ])
      expect(assign.mutedChannels).not.toContain('C1')
      expect(pushedTo(D1)?.core.decisions.sharedBotRouting).toEqual({
        botId: BOT,
        config,
        channels: [{ channel: 'C1', defaultAgentId: BOB }]
      })
      expect(pushedTo(D1)?.core.decisions.definitions).toEqual([definition])
      // A non-host member and a duty holder get the base spec: a held candidate binding, no router.
      for (const other of [D2, D3]) {
        expect(pushedTo(other)?.core.decisions.sharedBotRouting).toBeUndefined()
        expect(pushedTo(other)?.core.decisions.definitions).toEqual([])
        expect(pushedTo(other)?.core.decisions.bindings).toEqual([
          { channel: 'C1', consumer: { type: 'shared_bot_routing' }, enabled: true }
        ])
      }
    })

    it('holds the conversation against current daemons, which lack decision-routing-v1', async () => {
      daemonFeatures = { [D1]: [DECISION_TRIGGER_V1_FEATURE], [D2]: [DECISION_TRIGGER_V1_FEATURE] }
      const orch = makeOrch()
      await orch.syncBot(BOT)
      const assign = lastOf(modern, 'rc/bot-assign')!
      expect(assign.mutedChannels).toContain('C1')
      expect(assign.routedConversations).toEqual([])
      expect(assign.routes.some((r) => r.scope?.channel === 'C1')).toBe(false)
      expect(pushedTo(D1)?.core.decisions.sharedBotRouting).toBeUndefined()
      expect((await orch.describeRouting(botRow)).channels[0]?.readiness).toEqual({
        status: 'unsupported',
        reason: 'The evaluation host daemon does not support By decision routing yet.'
      })
      // The host upgrading in place releases the hold.
      daemonFeatures = { ...daemonFeatures, [D1]: both }
      await orch.daemonReady(D1)
      const routes = lastOf(modern, 'rc/routes')!
      expect(routes.mutedChannels).not.toContain('C1')
      expect(routes.routedConversations).toEqual([
        { channel: 'C1', decisionId: DECISION, evaluationDaemonId: D1, targetAgentIds: [ALICE, BOB] }
      ])
    })

    it('moves the host to the earliest-created live candidate when it goes offline, and back', async () => {
      const orch = makeOrch()
      await orch.syncBot(BOT)
      liveDaemons = new Set([D2])
      upserts = []
      await orch.daemonOffline(D1)
      expect(lastOf(modern, 'rc/routes')!.routedConversations).toEqual([
        { channel: 'C1', decisionId: DECISION, evaluationDaemonId: D2, targetAgentIds: [ALICE, BOB] }
      ])
      expect(pushedTo(D2)?.core.decisions.sharedBotRouting?.channels).toEqual([{ channel: 'C1', defaultAgentId: BOB }])
      expect(pushedTo(D1)?.core.decisions.sharedBotRouting).toBeUndefined()
      liveDaemons = new Set([D1, D2])
      await orch.daemonReady(D1)
      expect(lastOf(modern, 'rc/routes')!.routedConversations[0]?.evaluationDaemonId).toBe(D1)
      expect(pushedTo(D2)?.core.decisions.sharedBotRouting).toBeUndefined()
    })

    it('holds every routed conversation while no candidate daemon is live', async () => {
      liveDaemons = new Set()
      await makeOrch().syncBot(BOT)
      const assign = lastOf(modern, 'rc/bot-assign')!
      expect(assign.mutedChannels).toContain('C1')
      expect(assign.routedConversations).toEqual([])
    })

    it('mutes a paused router and one whose target left the bot, never as a revoked gate', async () => {
      routingRecord = { ...routingRecord!, config: { ...config, enabled: false } }
      channels = [
        { ...routedRow(INT_B, BOB), decisionRouting: { ...join, enabled: false } },
        { ...routedRow(INT_A, null), decisionRouting: { ...join, enabled: false } }
      ]
      const orch = makeOrch()
      await orch.syncBot(BOT)
      expect(lastOf(modern, 'rc/bot-assign')!.mutedChannels).toContain('C1')
      expect(pushedTo(D2)?.core.decisions.bindings[0]).toMatchObject({ enabled: false, disabledReason: 'paused' })
      // A paused router keeps its would-be readiness and says it is paused.
      expect((await orch.describeRouting(botRow)).channels[0]?.readiness).toEqual({
        status: 'ready',
        reason: 'Routing is paused.'
      })

      routingRecord = {
        ...routingRecord!,
        config: {
          ...config,
          rules: [{ ...config.rules[0]!, action: { type: 'agent', agentId: '44444444-4444-4444-8444-444444444449' } }]
        }
      }
      channels = [routedRow(INT_B, BOB), routedRow(INT_A, null)]
      await orch.syncRoutes(BOT)
      expect(lastOf(modern, 'rc/routes')!.mutedChannels).toContain('C1')
      const described = await orch.describeRouting(botRow)
      expect(described.readiness.status).toBe('needs_review')
      expect(described.readiness.issues).toEqual([
        { path: ['rules', 0, 'action'], message: 'Choose an agent connected to this bot.' }
      ])
    })

    it('strips the router for a relay without routing-v1 while a capable relay keeps it', async () => {
      const oldRelay = new FakeChannel('55555555-5555-4555-8555-555555555557', [DECISION_TRIGGER_V1_FEATURE])
      relayReg.add(oldRelay)
      await makeOrch().syncBot(BOT)
      const legacy = lastOf(oldRelay, 'rc/bot-assign')!
      expect(legacy.routedConversations).toEqual([])
      expect(legacy.mutedChannels).toContain('C1')
      expect(legacy.routes.some((r) => r.scope?.channel === 'C1')).toBe(false)
      expect(lastOf(modern, 'rc/bot-assign')!.routedConversations).toHaveLength(1)
    })
  })

  describe('By decision on an ownerAsDefault platform', () => {
    const LINEAR_PLATFORMS = buildCpPlatformRegistry([
      { ...createSlackCpProvider({}), platformId: 'linear' } as CpPlatformProvider
    ])
    const DECISION = '99999999-9999-4999-8999-999999999998'
    const definition: DecisionBundleDefinition = {
      id: DECISION,
      orgId: ORG,
      name: 'Actionable',
      providerId: 'typesafe',
      model: 'jev-1.13.0',
      question: { type: 'boolean', instructions: 'Is it actionable?', criteria: { true: 'Yes', false: 'No' } }
    }
    const gateRow = (enabled = true) =>
      channel({
        integrationId: INT_B,
        channelId: 'T1',
        agentId: BOB,
        trigger: 'decision',
        decisionBinding: { type: 'gate', decisionId: DECISION, when: { type: 'boolean', values: [true] } },
        decisionDefinition: definition,
        ...(enabled ? {} : { decisionNeedsReview: true })
      })
    beforeEach(() => {
      decisionDefinitions = { [DECISION]: definition }
      botRow = bot({ platform: 'linear' } as Partial<BotRecord>)
      integrations = [
        { ...integration(INT_A, ALICE), platform: 'linear' },
        { ...integration(INT_B, BOB), platform: 'linear' }
      ]
    })

    it("compiles the owner's decision route instead of its default seat", async () => {
      const modern = new FakeChannel('55555555-5555-4555-8555-555555555558', [
        DECISION_TRIGGER_V1_FEATURE,
        OWNER_DEFAULT_DECISION_V1_FEATURE
      ])
      relayReg.add(modern)
      const older = new FakeChannel('55555555-5555-4555-8555-555555555559', [DECISION_TRIGGER_V1_FEATURE])
      relayReg.add(older)
      channels = [gateRow(), channel({ integrationId: INT_A, channelId: 'T2', agentId: ALICE, trigger: 'mention' })]
      await makeOrch(LINEAR_PLATFORMS).syncBot(BOT)
      const assign = modern.sends.filter((s) => s.type === 'rc/bot-assign').at(-1)?.payload as RcBotAssign
      expect(assign.routes.filter((r) => r.scope !== undefined)).toEqual([
        {
          agentId: BOB,
          daemonId: D2,
          integrationId: INT_B,
          scope: { channel: 'T1' },
          match: { kind: 'decision' },
          decisionId: DECISION
        }
      ])
      expect(assign.conversationDefaults.map((d) => d.channel)).toEqual(['T2'])
      expect(assign.mutedChannels).not.toContain('T1')
      expect(assign.ownerAsDefault).toBe(true)
      // A relay that would rank the route first gets none, and the team holds Off.
      const held = older.sends.filter((s) => s.type === 'rc/bot-assign').at(-1)?.payload as RcBotAssign
      expect(held.routes.some((r) => r.match.kind === 'decision')).toBe(false)
      expect(held.mutedChannels).toContain('T1')
      await makeOrch(LINEAR_PLATFORMS).syncRoutes(BOT)
      const hot = older.sends.filter((s) => s.type === 'rc/routes').at(-1)?.payload as RcRoutes
      expect(hot.routes.some((r) => r.match.kind === 'decision')).toBe(false)
      expect(hot.mutedChannels).toContain('T1')
    })

    it('mutes a gate that needs review and leaves it out of conversationDefaults', async () => {
      channels = [gateRow(false)]
      await makeOrch(LINEAR_PLATFORMS).syncBot(BOT)
      const assign = ch.sends.find((s) => s.type === 'rc/bot-assign')?.payload as RcBotAssign
      expect(assign.conversationDefaults).toEqual([])
      expect(assign.routes.some((r) => r.scope !== undefined)).toBe(false)
      expect(assign.mutedChannels).toContain('T1')
    })
  })
})

describe('HttpBotOrchestrator — a reported tenant key (google-chat-integration.md §10.3)', () => {
  const GC_BOT = BotId('99999999-9999-4999-8999-999999999999')
  const GC_ORG = OrgId('11111111-1111-4111-8111-111111111111')

  /** A Google Chat single-tenant row over a merge that applies the change to the row, as the repository does under its lock. */
  function rig(row: Partial<BotRecord> = {}, provider = createGoogleChatCpProvider()) {
    let platformConfig: Record<string, unknown> = row.platformConfig ?? { projectId: 'example-project' }
    const bot = {
      id: GC_BOT,
      orgId: GC_ORG,
      platform: 'googlechat',
      transport: 'http',
      externalAppId: '123456789012',
      externalTenantId: '-',
      credentialRevision: 1,
      agentIds: [],
      ...row
    } as BotRecord
    const bots = {
      getUnscoped: async (id: BotId) => (id === GC_BOT ? { ...bot, platformConfig } : null),
      mergeBotIdentity: async (
        _org: OrgId,
        _id: BotId,
        merge: (current: { platformConfig: Record<string, unknown>; externalTenantId: string | null }) => {
          platformConfig?: Record<string, string>
        }
      ) => {
        const change = merge({ platformConfig, externalTenantId: bot.externalTenantId })
        const entries = change.platformConfig ?? {}
        if (Object.keys(entries).length === 0) return false
        platformConfig = { ...platformConfig, ...entries }
        return true
      }
    }
    const warns: string[] = []
    const orch = new HttpBotOrchestrator(
      bots as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      { info() {}, warn: (_b: unknown, m: string) => void warns.push(m), debug() {} },
      buildCpPlatformRegistry([provider]),
      undefined as never
    )
    const synced: string[] = []
    orch.syncBot = async (id: string) => void synced.push(id)
    return { orch, synced, warns, config: () => platformConfig }
  }

  it('records the key on the row and re-syncs it; a repeat writes nothing but re-syncs all the same', async () => {
    const { orch, synced, config } = rig()
    expect(await orch.recordTenant(GC_BOT, 'customers/C0000000001')).toEqual({ applied: true })
    expect(config()).toEqual({ projectId: 'example-project', customerId: 'C0000000001' })
    expect(await orch.recordTenant(GC_BOT, 'customers/C0000000001')).toEqual({ applied: false })
    expect(await orch.recordTenant(GC_BOT, 'domains/0000000001')).toEqual({ applied: true })
    expect(config()).toEqual({ projectId: 'example-project', customerId: 'C0000000001', domainIds: '0000000001' })
    expect(synced).toEqual([GC_BOT, GC_BOT, GC_BOT])
  })

  it('a push that fails after the row write rejects the report, and the redelivery of the now-known key pushes again', async () => {
    const { orch, synced, config } = rig()
    const syncBot = orch.syncBot
    orch.syncBot = async () => {
      throw new Error('spec push failed')
    }
    await expect(orch.recordTenant(GC_BOT, 'customers/C0000000001')).rejects.toThrow('spec push failed')
    expect(config()).toEqual({ projectId: 'example-project', customerId: 'C0000000001' })
    orch.syncBot = syncBot
    expect(await orch.recordTenant(GC_BOT, 'customers/C0000000001')).toEqual({ applied: false })
    expect(synced).toEqual([GC_BOT])
  })

  it('refuses a second customer with a warning, an unknown bot, and a platform that learns nothing', async () => {
    const { orch, synced, warns } = rig({ platformConfig: { projectId: 'example-project', customerId: 'C0000000001' } })
    expect(await orch.recordTenant(GC_BOT, 'customers/C0000000002')).toEqual({ applied: false })
    expect(warns).toEqual(['http-bot: tenant report refused'])
    expect(await orch.recordTenant(BotId('00000000-0000-4000-8000-000000000000'), 'customers/C0000000002')).toEqual({
      applied: false
    })
    const learnsNothing = { ...createGoogleChatCpProvider(), platformId: 'other', learnTenant: undefined }
    const other = rig({ platform: 'other' }, learnsNothing as never)
    expect(await other.orch.recordTenant(GC_BOT, 'customers/C0000000002')).toEqual({ applied: false })
    expect(synced).toEqual([])
  })
})
