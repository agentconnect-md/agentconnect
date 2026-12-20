import { PLACEMENT_ONLY, PlacementResolver } from '../orchestrator/placementResolver.js'
import { systemClock } from '../domain/clock.js'
import { describe, it, expect, vi } from 'vitest'
import {
  BOT_CREDENTIAL_CHECK_FEATURE,
  BOT_TENANT_FEATURE,
  COMPUTER_MEDIA_USAGE_FEATURE,
  FRAME_FRAGMENTS_FEATURE,
  FrameAssembler,
  type FrameFragment,
  RELAY_PROJECTION_SNAPSHOT_V1_FEATURE,
  buildRelayCpFrame,
  PULL_REQUEST_FEEDBACK_FEATURE,
  FOLLOW_UP_WATCH_FEATURE,
  CODEHOST_FEEDBACK_FEATURE,
  WEBCHAT_ACCESS_RECHECK_FEATURE,
  WEBCHAT_REMOTE_MCP_FEATURE,
  WEBCHAT_HOOK_CONTINUATION_FEATURE,
  WEBCHAT_SESSION_CONTINUATION_FEATURE,
  RELAY_CP_SUBPROTOCOL,
  type RelayCpFrame,
  type RelayCpFrameType,
  type RcGithubCommentAuthz,
  type RcGithubRerequest,
  type RcGithubRerequestResult,
  type RcVerifyResult
} from '@agentconnect.md/protocol'
import { RELAY_REQUEST_TIMEOUT_MS, RelayConnection } from './relay-connection.js'
import { RequestTimeout } from './correlator.js'
import { ConnectionClosed } from './registry.js'
import { ProtocolError } from '../domain/errors.js'
import { FakeClock } from '../../test/fakes/fake-clock.js'
import { RelayRegistry } from './relay-registry.js'
import type { Transport } from './transport.js'
import { RelayAuthService } from '../registry/relayAuthService.js'
import { ApiKeyCodec } from '../registry/apiKey.js'
import type { ApiKeyRepo, RelayRepo, RelayRecord, Shareable } from '../persistence/ports.js'
import type { Clock } from '../domain/clock.js'
import type { WebchatTokenClaims } from '../registry/webchatToken.js'
import { createWebchatTokenVerifier, type WebchatVerificationDeps } from '../registry/webchatVerification.js'
import { AgentId } from '../domain/ids.js'

const NOW = 1_700_000_000_000
const clock = { now: () => NOW } as unknown as Clock
const RELAY_TOKEN = 'r'.repeat(48)
const RELAY_ID = '11111111-1111-4111-8111-111111111111'
const WEBCHAT_AGENT_ID = '33333333-3333-4333-8333-333333333333'
const WEBCHAT_DAEMON_ID = '44444444-4444-4444-8444-444444444444'
const WEBCHAT_CONVERSATION_ID = '55555555-5555-4555-8555-555555555555'
const WEBCHAT_DELEGATION_ID = '66666666-6666-4666-8666-666666666666'
const GITHUB_COMMENT_AUTHZ_REQUEST = {
  hookId: '88888888-8888-4888-8888-888888888888',
  installationId: '123',
  repoId: '456',
  repoFullName: 'acme/infra',
  senderLogin: 'octocat',
  configRevision: '7',
  dispatchRevision: '9'
} satisfies RcGithubCommentAuthz
const GITHUB_REREQUEST = {
  checkRunId: '86617583005',
  repoId: '456',
  headSha: 'a'.repeat(40),
  deliveryKey: 'delivery-rerun-1'
} satisfies RcGithubRerequest

/** In-memory server transport — captures replies, feeds inbound frames. */
class FakeServerTransport implements Transport {
  readonly subprotocol = RELAY_CP_SUBPROTOCOL
  readonly remoteAddr = 'test'
  sent: RelayCpFrame[] = []
  closed?: { code: number; reason: string }
  private msgCb?: (t: string) => void
  private closeCb?: (c: number, r: string) => void

  send(text: string): void {
    this.sent.push(JSON.parse(text) as RelayCpFrame)
  }
  onMessage(cb: (t: string) => void): void {
    this.msgCb = cb
  }
  onClose(cb: (c: number, r: string) => void): void {
    this.closeCb = cb
  }
  close(code: number, reason: string): void {
    this.closed = { code, reason }
    this.closeCb?.(code, reason)
  }

  feed(type: RelayCpFrameType, payload: unknown): void {
    this.msgCb?.(JSON.stringify(buildRelayCpFrame(type, payload as never)))
  }
  feedFrame(frame: RelayCpFrame): void {
    this.msgCb?.(JSON.stringify(frame))
  }
  /** Simulate the peer/socket closing (fires the FSM's onClose). */
  simulateClose(code: number): void {
    this.closeCb?.(code, 'peer')
  }
  lastRep(type: string): RelayCpFrame | undefined {
    return [...this.sent].reverse().find((f) => f.type === type)
  }
}

function build(
  over: {
    upsertByName?: RelayRepo['upsertByName']
    touchLastSeen?: RelayRepo['touchLastSeen']
    auth?: Pick<RelayAuthService, 'authenticate' | 'verifyDaemonKey' | 'heartbeatSec'> &
      Partial<Pick<RelayAuthService, 'verifyDaemonToken'>>
    verifyWebchatToken?: (token: string) => Promise<RcVerifyResult>
    verifyAgentChatKey?: (req: { credential: string; agentId: string; chatId: string }) => Promise<RcVerifyResult>
    verifyWebchatAccess?: ConstructorParameters<typeof RelayConnection>[1]['verifyWebchatAccess']
    authorizeGithubComment?: (req: RcGithubCommentAuthz) => Promise<boolean>
    authorizeGithubRerequest?: (req: RcGithubRerequest) => Promise<RcGithubRerequestResult>
    onCodeHostFeedback?: ConstructorParameters<typeof RelayConnection>[1]['onCodeHostFeedback']
    onPullRequestFeedback?: ConstructorParameters<typeof RelayConnection>[1]['onPullRequestFeedback']
    deploymentConfig?: ConstructorParameters<typeof RelayConnection>[1]['deploymentConfig']
    computerTurnSecret?: string
    mattermostActionSecret?: string
    onThreadAssign?: ConstructorParameters<typeof RelayConnection>[1]['onThreadAssign']
    onThreadParticipant?: ConstructorParameters<typeof RelayConnection>[1]['onThreadParticipant']
    onBotCredentialCheck?: ConstructorParameters<typeof RelayConnection>[1]['onBotCredentialCheck']
    /** `null` builds a CP without the tenant handler. */
    onBotTenant?: ConstructorParameters<typeof RelayConnection>[1]['onBotTenant'] | null
    hookRunLookup?: ConstructorParameters<typeof RelayConnection>[1]['hookRunLookup']
    onComputerMediaUsage?: ConstructorParameters<typeof RelayConnection>[1]['onComputerMediaUsage']
    clock?: Clock
    log?: ConstructorParameters<typeof RelayConnection>[1]['log']
  } = {}
) {
  const codec = new ApiKeyCodec({ API_KEY_PEPPER: 'unit-test-pepper-0123456789abcdefghij' })
  const apiKeys = { findByHash: vi.fn(async () => null), touchLastUsed: vi.fn(async () => {}) } as unknown as ApiKeyRepo
  const auth = (over.auth ??
    new RelayAuthService(
      codec,
      apiKeys,
      clock,
      { RELAY_TOKEN, HEARTBEAT_SEC: 15 },
      { allowed: async (ids) => [...ids] }
    )) as RelayAuthService

  const upsertByName = vi.fn(async (name: string, daemonUrl: string): Promise<RelayRecord> => ({
    id: RELAY_ID,
    name,
    daemonUrl,
    features: [],
    stunUrl: null,
    turnUrls: [],
    lastSeenAt: new Date(NOW),
    createdAt: new Date(NOW)
  }))
  const relays = {
    upsertByName: over.upsertByName ?? upsertByName,
    touchLastSeen: over.touchLastSeen ?? vi.fn(async () => true)
  } as unknown as RelayRepo
  const onRegistered = vi.fn()
  const onRunReport = vi.fn(async () => {})
  const onBotChannels = vi.fn(async () => {})
  const onBotRevoked = vi.fn(async () => ({ applied: true }))
  const onBotCredentialCheck = over.onBotCredentialCheck ?? vi.fn(async () => ({ applied: true }))
  const onBotTenant = over.onBotTenant ?? vi.fn(async () => ({ applied: true }))
  const onThreadAssign = over.onThreadAssign ?? vi.fn(async () => {})
  const onThreadParticipant = over.onThreadParticipant ?? vi.fn(async () => {})
  const relayReg = new RelayRegistry()

  const transport = new FakeServerTransport()
  const verifyWebchatToken =
    over.verifyWebchatToken ?? vi.fn(async () => ({ ok: false, reason: 'not tested' }) as RcVerifyResult)
  const verifyAgentChatKey =
    over.verifyAgentChatKey ?? vi.fn(async () => ({ ok: false, reason: 'not tested' }) as RcVerifyResult)
  const authorizeGithubComment = over.authorizeGithubComment ?? vi.fn(async () => false)
  const authorizeGithubRerequest = over.authorizeGithubRerequest ?? vi.fn(async () => ({ allowed: false as const }))
  const onPullRequestFeedback = over.onPullRequestFeedback ?? vi.fn(async () => false)
  const conn = new RelayConnection(transport, {
    auth,
    relays,
    clock: over.clock ?? clock,
    ...(over.deploymentConfig ? { deploymentConfig: over.deploymentConfig } : {}),
    ...(over.computerTurnSecret ? { computerTurnSecret: over.computerTurnSecret } : {}),
    ...(over.mattermostActionSecret ? { mattermostActionSecret: over.mattermostActionSecret } : {}),
    onRegistered,
    onRunReport,
    onSetChannelAgent: vi.fn(async () => {}),
    onBotChannels,
    onBotConversation: vi.fn(async () => {}),
    onBotRevoked,
    onBotCredentialCheck,
    ...(over.onBotTenant === null ? {} : { onBotTenant }),
    onThreadAssign,
    onThreadParticipant,
    threadLookup: vi.fn(async (m) => ({ ...m, target: null, participants: [] })),
    ...(over.hookRunLookup ? { hookRunLookup: over.hookRunLookup } : {}),
    onGithubInstallation: vi.fn(async () => {}),
    onPullRequestFeedback,
    onCodeHostFeedback: over.onCodeHostFeedback,
    ...(over.onComputerMediaUsage ? { onComputerMediaUsage: over.onComputerMediaUsage } : {}),
    ...(over.log ? { log: over.log } : {}),
    relayReg,
    verifyWebchatToken,
    verifyAgentChatKey,
    ...(over.verifyWebchatAccess ? { verifyWebchatAccess: over.verifyWebchatAccess } : {}),
    authorizeGithubComment,
    authorizeGithubRerequest,
    authorizeCodeHostMembership: vi.fn(async () => false)
  })
  conn.start()
  return {
    conn,
    transport,
    upsertByName: relays.upsertByName,
    touchLastSeen: relays.touchLastSeen,
    onRegistered,
    onRunReport,
    onBotChannels,
    onBotRevoked,
    onBotCredentialCheck,
    onBotTenant,
    onThreadAssign,
    onThreadParticipant,
    authorizeGithubComment,
    authorizeGithubRerequest,
    onPullRequestFeedback,
    relayReg
  }
}

/** Drive a conn to READY (auth + register), settling microtasks between frames. */
async function toReady(transport: FakeServerTransport, features: string[] = []): Promise<void> {
  transport.feed('rc/auth', { method: 'token', credential: RELAY_TOKEN })
  await Promise.resolve()
  transport.feed('rc/register', { name: 'pod-0', daemonUrl: 'wss://pod-0.example.test', features })
  await Promise.resolve()
}

type VerifierAgent = NonNullable<Awaited<ReturnType<WebchatVerificationDeps['agents']['getUnscoped']>>>

function buildWebchatVerifier(
  over: {
    tokenClaims?: WebchatTokenClaims | null
    daemonId?: string | null
    daemonState?: string
    daemonFeatures?: string[]
    /** Roster returned by the conversations repo; empty models a pre-participant conversation. */
    participants?: Awaited<ReturnType<WebchatVerificationDeps['conversations']['participants']>>
    /** Per-agent lookups (default: the primary on WEBCHAT_DAEMON_ID); visibility defaults to org-wide. */
    agentById?: Record<string, (Omit<VerifierAgent, keyof Shareable> & Partial<Shareable>) | null>
    /** Per-daemon connection state for member placements. */
    daemonById?: Record<string, { state: string; features?: string[] }>
    establish?: WebchatVerificationDeps['remoteMcp']['establish']
    /** Conversation row (null = unknown); by default the signed user's ordinary conversation. */
    conversationRow?: { targetSessionId: string | null; ownerUserId?: string } | null
    /** Target session row for the continuation branch. */
    sessionById?: Record<string, Awaited<ReturnType<WebchatVerificationDeps['sessions']['getUnscoped']>>>
    /** Members of a shared-store set, by set id (default: none). */
    sharedStoreMembersBySet?: Record<string, string[]>
    /** The placement resolver (default: placement alone — no duty ledger, no live members). */
    placement?: WebchatVerificationDeps['placement']
    /** Signed user's role in the org (default collaborator). */
    role?: string | null
  } = {}
) {
  const verify = vi.fn(async () =>
    over.tokenClaims === undefined
      ? {
          userId: 'user-1',
          user: 'user@example.test',
          agentId: WEBCHAT_AGENT_ID,
          orgId: 'org-1',
          conversationId: WEBCHAT_CONVERSATION_ID
        }
      : over.tokenClaims
  )
  const getAgent = vi.fn(async (id: string): Promise<VerifierAgent | null> => {
    if (over.agentById && id in over.agentById) {
      const agent = over.agentById[id]
      return agent ? { visibility: 'org', sharedWith: [], ...agent } : null
    }
    return {
      id,
      orgId: 'org-1',
      placementKind: 'daemon' as const,
      setId: null,
      daemonId: over.daemonId === undefined ? WEBCHAT_DAEMON_ID : over.daemonId,
      visibility: 'org',
      sharedWith: []
    }
  })
  const getDaemon = vi.fn((id: string) => {
    const member = over.daemonById?.[id]
    if (member) {
      return {
        state: member.state,
        capabilities: { platforms: [], runtimes: [], acp: true, features: member.features ?? [] }
      }
    }
    return {
      state: over.daemonState ?? 'READY',
      capabilities: {
        platforms: [],
        runtimes: [],
        acp: true,
        features: over.daemonFeatures ?? [WEBCHAT_REMOTE_MCP_FEATURE]
      }
    }
  })
  const establish =
    over.establish ??
    vi.fn(async () => ({
      authorityId: WEBCHAT_DELEGATION_ID,
      authorityGeneration: 1,
      expiresAt: '2030-01-01T00:00:00.000Z'
    }))
  return {
    verify,
    getAgent,
    getDaemon,
    establish,
    verifier: createWebchatTokenVerifier({
      tokens: { verify },
      agents: { getUnscoped: getAgent },
      daemons: { get: getDaemon },
      // The owner's empty roster keeps the pre-participant single-agent shape.
      conversations: {
        participants: async () => over.participants ?? [],
        target: async () =>
          over.conversationRow === undefined ? { targetSessionId: null, ownerUserId: 'user-1' } : over.conversationRow,
        resumeBinding: async () => ({
          primaryAgentId: AgentId(WEBCHAT_AGENT_ID),
          ownerUserId: over.conversationRow?.ownerUserId ?? 'user-1',
          currentSessionIds: [null]
        })
      },
      apiEntries: { listForAgent: async () => [] },
      sessions: { getUnscoped: async (id) => over.sessionById?.[id] ?? null },
      memberSets: {
        sharedStoreMemberIdsOf: async ({ contentSetId }) =>
          (contentSetId && over.sharedStoreMembersBySet?.[contentSetId]) || []
      },
      orgs: { roleOf: async () => (over.role === undefined ? 'collaborator' : over.role) },
      placement: over.placement ?? PLACEMENT_ONLY,
      remoteMcp: { establish }
    })
  }
}

describe('webchat verification remote-MCP gate', () => {
  it('adds only the non-secret entitlement after ordinary verification when the daemon capability passes', async () => {
    const h = buildWebchatVerifier()

    const result = await h.verifier('browser-credential')

    expect(result).toMatchObject({
      ok: true,
      agentId: WEBCHAT_AGENT_ID,
      daemonId: WEBCHAT_DAEMON_ID,
      conversationId: WEBCHAT_CONVERSATION_ID,
      remoteMcp: { authorityId: WEBCHAT_DELEGATION_ID, authorityGeneration: 1 }
    })
    expect(h.establish).toHaveBeenCalledWith({
      conversationId: WEBCHAT_CONVERSATION_ID,
      verifiedUserId: 'user-1',
      orgId: 'org-1',
      agentId: WEBCHAT_AGENT_ID,
      daemonId: WEBCHAT_DAEMON_ID
    })
    expect(result).not.toHaveProperty('assertion')
    expect(JSON.stringify(result)).not.toContain('browser-credential')
  })

  it('returns ordinary webchat without establishment when the daemon capability is absent', async () => {
    const h = buildWebchatVerifier({ daemonFeatures: [] })

    const result = await h.verifier('browser-credential')

    expect(result).toMatchObject({ ok: true, agentId: WEBCHAT_AGENT_ID, daemonId: WEBCHAT_DAEMON_ID })
    expect(result.remoteMcp).toBeUndefined()
    expect(h.establish).not.toHaveBeenCalled()
  })

  it('preserves ordinary webchat when remote-MCP entitlement is denied', async () => {
    const h = buildWebchatVerifier({ establish: vi.fn(async () => null) })

    const result = await h.verifier('browser-credential')

    expect(result).toMatchObject({ ok: true, agentId: WEBCHAT_AGENT_ID, daemonId: WEBCHAT_DAEMON_ID })
    expect(result.remoteMcp).toBeUndefined()
  })

  it('turns an establishment failure into a generic retryable relay error without leaking credentials or details', async () => {
    const browserCredential = 'browser-credential-secret'
    const internalDetail = 'delegation database unavailable at postgresql://secret'
    const h = buildWebchatVerifier({
      establish: vi.fn(async () => {
        throw new Error(internalDetail)
      })
    })
    const { transport } = build({ verifyWebchatToken: h.verifier })
    await toReady(transport)
    const request = buildRelayCpFrame('rc/verify', {
      kind: 'webchat-token',
      credential: browserCredential,
      conversationBinding: 'v1'
    })

    transport.feedFrame(request)
    await vi.waitFor(() =>
      expect(transport.sent.some((frame) => frame.type === 'rc/verify/ok' || frame.type === 'error')).toBe(true)
    )

    expect(transport.lastRep('rc/verify/ok')).toBeUndefined()
    const error = transport.lastRep('error')
    expect(error).toMatchObject({
      corr: request.id,
      payload: { code: 'INTERNAL', message: 'verify failed', retryable: true }
    })
    expect(JSON.stringify(error)).not.toContain(browserCredential)
    expect(JSON.stringify(error)).not.toContain(internalDetail)
  })

  it('does not attempt delegation before ordinary token and placement checks succeed', async () => {
    const invalid = buildWebchatVerifier({ tokenClaims: null })
    expect(await invalid.verifier('bad-token')).toEqual({ ok: false, reason: 'invalid token' })
    expect(invalid.getAgent).not.toHaveBeenCalled()
    expect(invalid.establish).not.toHaveBeenCalled()

    const unplaced = buildWebchatVerifier({ daemonId: null })
    expect(await unplaced.verifier('valid-token')).toEqual({ ok: false, reason: 'agent unplaced' })
    expect(unplaced.getDaemon).not.toHaveBeenCalled()
    expect(unplaced.establish).not.toHaveBeenCalled()

    const offline = buildWebchatVerifier({ daemonState: 'CLOSED' })
    expect(await offline.verifier('valid-token')).toEqual({ ok: false, reason: 'daemon offline' })
    expect(offline.establish).not.toHaveBeenCalled()
  })
})

describe('RelayConnection FSM', () => {
  it('runs rc/auth → rc/register → READY and upserts the relay row', async () => {
    const deploymentConfig = { revision: 4, githubWebhookSecret: 'ghw_secret' }
    const { conn, transport, upsertByName, onRegistered } = build({ deploymentConfig })

    transport.feed('rc/auth', { method: 'token', credential: RELAY_TOKEN })
    await Promise.resolve()
    const authOk = transport.lastRep('rc/auth/ok')!
    expect(authOk.payload).toMatchObject({ heartbeatSec: 15, deploymentConfig })

    transport.feed('rc/register', { name: 'pod-0', daemonUrl: 'wss://pod-0.example.test' })
    await Promise.resolve()
    expect(upsertByName).toHaveBeenCalledWith('pod-0', 'wss://pod-0.example.test', new Date(NOW), [], null, [])
    expect(transport.lastRep('rc/registered')!.payload).toEqual({
      relayId: RELAY_ID,
      serverFeatures: [
        CODEHOST_FEEDBACK_FEATURE,
        PULL_REQUEST_FEEDBACK_FEATURE,
        FOLLOW_UP_WATCH_FEATURE,
        BOT_CREDENTIAL_CHECK_FEATURE,
        BOT_TENANT_FEATURE,
        RELAY_PROJECTION_SNAPSHOT_V1_FEATURE
      ]
    })
    expect(conn.state).toBe('READY')
    expect(conn.relayId).toBe(RELAY_ID)
    expect(onRegistered).toHaveBeenCalledOnce()
  })

  it('stores the STUN address a relay advertises on rc/register', async () => {
    const { transport, upsertByName } = build()
    transport.feed('rc/auth', { method: 'token', credential: RELAY_TOKEN })
    await Promise.resolve()
    transport.feed('rc/register', {
      name: 'pod-0',
      daemonUrl: 'wss://pod-0.example.test',
      stunUrl: 'stun:stun-0.example.test:3478'
    })
    await Promise.resolve()
    expect(upsertByName).toHaveBeenCalledWith(
      'pod-0',
      'wss://pod-0.example.test',
      new Date(NOW),
      [],
      'stun:stun-0.example.test:3478',
      []
    )
  })

  it('hands the TURN secret and Mattermost action secret over on rc/auth/ok and stores the TURN URLs a relay registers', async () => {
    const { transport, upsertByName } = build({
      computerTurnSecret: 'x'.repeat(43),
      mattermostActionSecret: 'y'.repeat(43)
    })
    transport.feed('rc/auth', { method: 'token', credential: RELAY_TOKEN })
    await Promise.resolve()
    expect(transport.lastRep('rc/auth/ok')!.payload).toMatchObject({
      computerTurnSecret: 'x'.repeat(43),
      mattermostActionSecret: 'y'.repeat(43)
    })
    const turnUrls = ['turn:turn-0.example.test:3478?transport=udp', 'turns:turn-0.example.test:443?transport=tcp']
    transport.feed('rc/register', { name: 'pod-0', daemonUrl: 'wss://pod-0.example.test', turnUrls })
    await Promise.resolve()
    expect(upsertByName).toHaveBeenCalledWith('pod-0', 'wss://pod-0.example.test', new Date(NOW), [], null, turnUrls)
  })

  it('bumps lastSeen on rc/heartbeat once READY', async () => {
    const { conn, transport, touchLastSeen } = build()
    await toReady(transport)
    transport.feed('rc/heartbeat', {})
    await Promise.resolve()
    expect(touchLastSeen).toHaveBeenCalledWith(RELAY_ID, new Date(NOW))
    expect(conn.state).toBe('READY')
  })

  it('forces a reconnect (close 1012) when a heartbeat finds the row already swept', async () => {
    // The sweeper deleted the row during a stall; touchLastSeen reports it gone.
    const { transport } = build({ touchLastSeen: vi.fn(async () => false) })
    await toReady(transport)
    transport.feed('rc/heartbeat', {})
    await Promise.resolve()
    expect(transport.closed).toEqual({ code: 1012, reason: 'relay row swept — reconnect to re-register' })
  })

  it('keeps the link UP when a heartbeat touchLastSeen throws (transient store blip)', async () => {
    // A store blip on the liveness bump must NOT tear down the shared relay↔CP link (the
    // outer dispatch closes 1011 on a throw) — every daemon/browser this relay serves would
    // drop. The bump is skipped; the next heartbeat retries.
    const { conn, transport } = build({
      touchLastSeen: vi.fn(async () => {
        throw new Error('db down')
      })
    })
    await toReady(transport)
    transport.feed('rc/heartbeat', {})
    await Promise.resolve()
    await Promise.resolve()
    expect(transport.closed).toBeUndefined() // link stays up
    expect(conn.state).toBe('READY')
  })

  it('closes 1011 (not an unhandled rejection) when the register upsert throws', async () => {
    const { transport } = build({
      upsertByName: vi.fn(async () => {
        throw new Error('db down')
      })
    })
    transport.feed('rc/auth', { method: 'token', credential: RELAY_TOKEN })
    await Promise.resolve()
    transport.feed('rc/register', { name: 'pod-0', daemonUrl: 'wss://pod-0.example.test' })
    await Promise.resolve()
    await Promise.resolve() // let the rejected handler settle into the catch
    expect(transport.closed).toEqual({ code: 1011, reason: 'SERVER_INTERNAL' })
  })

  it('rejects a bad credential with AUTH_FAILED + close(4401)', async () => {
    const { transport } = build()
    transport.feed('rc/auth', { method: 'token', credential: 'x'.repeat(48) })
    await Promise.resolve()
    const err = transport.lastRep('error')!
    expect(err.payload).toMatchObject({ code: 'AUTH_FAILED' })
    expect(transport.closed).toEqual({ code: 4401, reason: 'auth failed' })
  })

  it('gates frames by state — rc/register before auth is PROTOCOL_STATE', async () => {
    const { transport } = build()
    transport.feed('rc/register', { name: 'pod-0', daemonUrl: 'wss://pod-0.example.test' })
    await Promise.resolve()
    expect(transport.lastRep('error')!.payload).toMatchObject({ code: 'PROTOCOL_STATE' })
  })

  it('registers in the RelayRegistry on register and removes on close', async () => {
    const { conn, transport, relayReg } = build()
    await toReady(transport)
    expect(relayReg.get(RELAY_ID)).toBe(conn)
    transport.simulateClose(1006)
    expect(relayReg.get(RELAY_ID)).toBeUndefined()
  })

  it('does NOT register in relayReg if the socket closes during the upsert', async () => {
    let resolveUpsert!: (r: RelayRecord) => void
    const { transport, relayReg } = build({
      upsertByName: vi.fn(() => new Promise<RelayRecord>((res) => (resolveUpsert = res)))
    })
    transport.feed('rc/auth', { method: 'token', credential: RELAY_TOKEN })
    await Promise.resolve()
    transport.feed('rc/register', { name: 'pod-0', daemonUrl: 'wss://pod-0.example.test' })
    await Promise.resolve()
    transport.simulateClose(1006) // dies mid-upsert
    resolveUpsert({
      id: RELAY_ID,
      name: 'pod-0',
      daemonUrl: 'wss://pod-0.example.test',
      features: [],
      stunUrl: null,
      turnUrls: [],
      lastSeenAt: new Date(NOW),
      createdAt: new Date(NOW)
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(relayReg.get(RELAY_ID)).toBeUndefined() // never registered a dead socket
  })

  it('supersedes a stale same-relayId connection on register', async () => {
    const relayReg = new (await import('./relay-registry.js')).RelayRegistry()
    const prev = { relayId: RELAY_ID, send: vi.fn(), close: vi.fn() }
    relayReg.add(prev)
    // A fresh connection reclaims the same relayId (restarted pod).
    const codec = new ApiKeyCodec({ API_KEY_PEPPER: 'unit-test-pepper-0123456789abcdefghij' })
    const apiKeys = {
      findByHash: vi.fn(async () => null),
      touchLastUsed: vi.fn(async () => {})
    } as unknown as ApiKeyRepo
    const auth = new RelayAuthService(
      codec,
      apiKeys,
      clock,
      { RELAY_TOKEN, HEARTBEAT_SEC: 15 },
      { allowed: async (ids) => [...ids] }
    )
    const relays = {
      upsertByName: vi.fn(async (name: string, daemonUrl: string): Promise<RelayRecord> => ({
        id: RELAY_ID,
        name,
        daemonUrl,
        features: [],
        stunUrl: null,
        turnUrls: [],
        lastSeenAt: new Date(NOW),
        createdAt: new Date(NOW)
      })),
      touchLastSeen: vi.fn(async () => true)
    } as unknown as RelayRepo
    const transport = new FakeServerTransport()
    const verifyWebchatToken = vi.fn(async () => ({ ok: false, reason: 'not tested' }) as RcVerifyResult)
    const conn = new RelayConnection(transport, {
      auth,
      relays,
      clock,
      onRegistered: vi.fn(),
      onRunReport: vi.fn(async () => {}),
      onSetChannelAgent: vi.fn(async () => {}),
      onBotChannels: vi.fn(async () => {}),
      onBotConversation: vi.fn(async () => {}),
      onBotRevoked: vi.fn(async () => ({ applied: true })),
      onBotCredentialCheck: vi.fn(async () => ({ applied: true })),
      onThreadAssign: vi.fn(async () => {}),
      onThreadParticipant: vi.fn(async () => {}),
      threadLookup: vi.fn(async (m) => ({ ...m, target: null, participants: [] })),
      onGithubInstallation: vi.fn(async () => {}),
      relayReg,
      verifyWebchatToken,
      verifyAgentChatKey: vi.fn(async () => ({ ok: false, reason: 'not tested' }) as RcVerifyResult),
      authorizeGithubComment: vi.fn(async () => false),
      authorizeGithubRerequest: vi.fn(async () => ({ allowed: false as const })),
      authorizeCodeHostMembership: vi.fn(async () => false)
    })
    conn.start()
    await toReady(transport)
    expect(prev.close).toHaveBeenCalledWith(1012, 'superseded by a newer relay connection')
    expect(relayReg.get(RELAY_ID)).toBe(conn)
  })

  it('rc/run-report in READY reaches onRunReport; a store blip never closes the link', async () => {
    const { transport, onRunReport } = build()
    await toReady(transport)
    const report = {
      hookId: '88888888-8888-4888-8888-888888888888',
      deliveryKey: 'dk-1',
      firedAt: new Date(NOW).toISOString(),
      agentId: '33333333-3333-4333-8333-333333333333',
      status: 'accepted' as const
    }
    transport.feed('rc/run-report', report)
    await Promise.resolve()
    expect(onRunReport).toHaveBeenCalledWith(expect.objectContaining({ deliveryKey: 'dk-1', status: 'accepted' }))

    // A throwing handler is swallowed (fire-and-forget bookkeeping) — the shared
    // relay↔CP link stays open, unlike other handlers' 1011-on-throw.
    onRunReport.mockRejectedValueOnce(new Error('db down'))
    transport.feed('rc/run-report', { ...report, deliveryKey: 'dk-2' })
    await Promise.resolve()
    await Promise.resolve()
    expect(transport.closed).toBeUndefined()
  })

  it('offers computer media usage only with a handler, which a failing store never closes the link over', async () => {
    const usage = {
      from: new Date(NOW - 60_000).toISOString(),
      to: new Date(NOW).toISOString(),
      entries: [{ computerId: '44444444-4444-4444-8444-444444444444', bytes: 4096 }]
    }
    const without = build()
    await toReady(without.transport)
    expect(without.transport.lastRep('rc/registered')!.payload).not.toMatchObject({
      serverFeatures: expect.arrayContaining([COMPUTER_MEDIA_USAGE_FEATURE])
    })
    without.transport.feed('rc/computer-media-usage', usage)
    await Promise.resolve()
    expect(without.transport.sent.at(-1)).toMatchObject({ type: 'error' })

    const onComputerMediaUsage = vi.fn(async () => {
      throw new Error('db down')
    })
    const metered = build({ onComputerMediaUsage })
    await toReady(metered.transport)
    expect(metered.transport.lastRep('rc/registered')!.payload).toMatchObject({
      serverFeatures: expect.arrayContaining([COMPUTER_MEDIA_USAGE_FEATURE])
    })
    metered.transport.feed('rc/computer-media-usage', usage)
    await Promise.resolve()
    await Promise.resolve()
    expect(onComputerMediaUsage).toHaveBeenCalledWith(usage)
    expect(metered.transport.closed).toBeUndefined()
  })

  it('rc/bot-channels in READY reaches the HTTP Slack snapshot handler', async () => {
    const { transport, onBotChannels } = build()
    await toReady(transport)
    const snapshot = {
      botId: '22222222-2222-4222-8222-222222222222',
      channels: [
        { id: 'C1', name: 'deploys' },
        { id: 'C2', name: 'ops', isPrivate: true }
      ]
    }

    transport.feed('rc/bot-channels', snapshot)
    await Promise.resolve()

    expect(onBotChannels).toHaveBeenCalledWith(snapshot)
  })

  it('keeps owner affinity and participant membership on separate handlers', async () => {
    const { transport, onThreadAssign, onThreadParticipant } = build()
    await toReady(transport)
    const target = {
      botId: '22222222-2222-4222-8222-222222222222',
      sessionKey: 'C1/ts',
      agentId: '33333333-3333-4333-8333-333333333333',
      daemonId: '44444444-4444-4444-8444-444444444444'
    }

    transport.feed('rc/thread-assign', target)
    transport.feed('rc/thread-participant', target)
    await Promise.resolve()

    expect(onThreadAssign).toHaveBeenCalledWith(target)
    expect(onThreadParticipant).toHaveBeenCalledWith(target)
  })

  it('rc/bot-revoked in READY reaches the revocation handler', async () => {
    const { transport, onBotRevoked } = build()
    await toReady(transport)
    const revoked = { botId: '22222222-2222-4222-8222-222222222222', reason: 'app_uninstalled' as const }

    transport.feed('rc/bot-revoked', revoked)
    await Promise.resolve()

    expect(onBotRevoked).toHaveBeenCalledWith(revoked)
    expect(transport.lastRep('rc/bot-revoked/ok')!.payload).toEqual({ botId: revoked.botId, applied: true })
  })

  it('rc/bot-revoked hands a probe’s evidence and code to the revocation handler', async () => {
    const { transport, onBotRevoked } = build()
    await toReady(transport)
    const revoked = {
      botId: '22222222-2222-4222-8222-222222222222',
      reason: 'tokens_revoked' as const,
      credentialRevision: 4,
      evidence: 'probe' as const,
      code: 'account_inactive'
    }

    transport.feed('rc/bot-revoked', revoked)
    await Promise.resolve()

    expect(onBotRevoked).toHaveBeenCalledWith(revoked)
  })

  it('rc/bot-tenant in READY reaches its handler and is acknowledged with its verdict', async () => {
    const onBotTenant = vi.fn(async () => ({ applied: false }))
    const { transport } = build({ onBotTenant })
    await toReady(transport)
    const report = { botId: '22222222-2222-4222-8222-222222222222', tenantId: 'customers/C0000000001' }

    transport.feed('rc/bot-tenant', report)
    await Promise.resolve()

    expect(onBotTenant).toHaveBeenCalledWith(report)
    expect(transport.lastRep('rc/bot-tenant/ok')!.payload).toEqual({ botId: report.botId, applied: false })
  })

  it('rc/bot-tenant is settled as not applied by a CP without the handler, and retried on a failure', async () => {
    const { transport } = build({ onBotTenant: null })
    await toReady(transport)
    const report = { botId: '22222222-2222-4222-8222-222222222222', tenantId: 'domains/0000000001' }
    transport.feed('rc/bot-tenant', report)
    await Promise.resolve()
    expect(transport.lastRep('rc/bot-tenant/ok')!.payload).toEqual({ botId: report.botId, applied: false })

    const failing = build({
      onBotTenant: vi.fn(async () => {
        throw new Error('db down')
      })
    })
    await toReady(failing.transport)
    failing.transport.feed('rc/bot-tenant', report)
    await Promise.resolve()
    await Promise.resolve()
    expect(failing.transport.lastRep('rc/bot-tenant/ok')).toBeUndefined()
    expect(failing.transport.lastRep('error')!.payload).toMatchObject({ code: 'INTERNAL', retryable: true })
  })

  it("rc/hook-run-lookup in READY answers a webhook caller's read of one delivery (#3674)", async () => {
    const req = { hookId: '33333333-3333-4333-8333-333333333333', deliveryKey: 'lead-42-reply-7' }
    const hookRunLookup = vi.fn(async () => ({
      ...req,
      run: { status: 'success' as const, anchor: { channel: 'C1', thread: '1720000000.000100' } }
    }))
    const { transport } = build({ hookRunLookup })
    await toReady(transport)
    transport.feed('rc/hook-run-lookup', req)
    await Promise.resolve()
    expect(hookRunLookup).toHaveBeenCalledWith(req)
    expect(transport.lastRep('rc/hook-run-lookup/ok')!.payload).toEqual({
      ...req,
      run: { status: 'success', anchor: { channel: 'C1', thread: '1720000000.000100' } }
    })
  })

  it('rc/hook-run-lookup answers a retryable error on a store failure', async () => {
    const req = { hookId: '33333333-3333-4333-8333-333333333333', deliveryKey: 'd-1' }
    const { transport } = build({
      hookRunLookup: vi.fn(async () => {
        throw new Error('db down')
      })
    })
    await toReady(transport)
    transport.feed('rc/hook-run-lookup', req)
    await Promise.resolve()
    await Promise.resolve()
    expect(transport.lastRep('rc/hook-run-lookup/ok')).toBeUndefined()
    expect(transport.lastRep('error')!.payload).toMatchObject({ code: 'INTERNAL', retryable: true })
  })

  it('rc/bot-credential-check in READY reaches its handler with the reporting relay and is acknowledged', async () => {
    const onBotCredentialCheck = vi.fn(async () => ({ applied: false }))
    const { transport } = build({ onBotCredentialCheck })
    await toReady(transport)
    const check = {
      botId: '22222222-2222-4222-8222-222222222222',
      credentialRevision: 3,
      result: 'rejected' as const,
      code: 'invalid_auth',
      observedAtMs: NOW
    }

    transport.feed('rc/bot-credential-check', check)
    await Promise.resolve()
    await Promise.resolve()

    // The registered relay id keys the CP's per-relay observation.
    expect(onBotCredentialCheck).toHaveBeenCalledWith(check, RELAY_ID)
    expect(transport.lastRep('rc/bot-credential-check/ok')!.payload).toEqual({ botId: check.botId, applied: false })
  })

  // Acknowledged like a revocation: a failed write must not read as done, or the relay would drop the check.
  it('answers a failed rc/bot-credential-check with a retryable error and keeps the link', async () => {
    const onBotCredentialCheck = vi.fn(async () => {
      throw new Error('db down')
    })
    const { conn, transport } = build({ onBotCredentialCheck })
    await toReady(transport)

    transport.feed('rc/bot-credential-check', {
      botId: '22222222-2222-4222-8222-222222222222',
      credentialRevision: 3,
      result: 'ok',
      observedAtMs: NOW
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(transport.lastRep('rc/bot-credential-check/ok')).toBeUndefined()
    expect(transport.lastRep('error')!.payload).toMatchObject({ code: 'INTERNAL', retryable: true })
    expect(conn.state).toBe('READY')
  })

  it('rc/bot-credential-check before READY is a PROTOCOL_STATE error', async () => {
    const { transport, onBotCredentialCheck } = build()

    transport.feed('rc/bot-credential-check', {
      botId: '22222222-2222-4222-8222-222222222222',
      credentialRevision: 3,
      result: 'ok',
      observedAtMs: NOW
    })
    await Promise.resolve()

    expect(onBotCredentialCheck).not.toHaveBeenCalled()
    expect(transport.lastRep('error')?.payload).toMatchObject({ code: 'PROTOCOL_STATE' })
  })

  it('rc/run-report before READY is a PROTOCOL_STATE error', async () => {
    const { transport, onRunReport } = build()
    transport.feed('rc/auth', { method: 'token', credential: RELAY_TOKEN })
    await Promise.resolve()
    transport.feed('rc/run-report', {
      hookId: '88888888-8888-4888-8888-888888888888',
      deliveryKey: 'dk-1',
      firedAt: new Date(NOW).toISOString(),
      agentId: '33333333-3333-4333-8333-333333333333',
      status: 'failed',
      reason: 'daemon_offline'
    })
    await Promise.resolve()
    expect(onRunReport).not.toHaveBeenCalled()
    const err = transport.lastRep('error')
    expect(err?.payload).toMatchObject({ code: 'PROTOCOL_STATE' })
  })

  it('rc/verify(daemon-key) → rc/verify/ok{ok:true} for a valid key', async () => {
    const { transport } = build({
      auth: {
        authenticate: async () => ({ ok: true, identity: 'shared-token' }),
        verifyDaemonKey: async () => ({ daemonId: 'daemon-1', orgId: 'org-1' }),
        heartbeatSec: 15
      }
    })
    await toReady(transport)
    transport.feed('rc/verify', { kind: 'daemon-key', credential: 'the-key' })
    await Promise.resolve()
    await Promise.resolve()
    expect(transport.lastRep('rc/verify/ok')!.payload).toEqual({ ok: true, daemonId: 'daemon-1', orgId: 'org-1' })
  })

  it('rc/verify(daemon-token) resolves an in-cluster daemon through the same door', async () => {
    const claimed: (string | undefined)[] = []
    const { transport } = build({
      auth: {
        authenticate: async () => ({ ok: true, identity: 'shared-token' }),
        verifyDaemonKey: async () => null,
        verifyDaemonToken: async (_credential: string, daemonId?: string) => {
          claimed.push(daemonId)
          return { daemonId: 'daemon-9', orgId: 'org-9' }
        },
        heartbeatSec: 15
      }
    })
    await toReady(transport)
    // The claimed id travels with the token: a pool member's identity names no org, so it
    // is checked against the install-wide daemon record.
    const claimedId = '99999999-9999-4999-8999-999999999999'
    transport.feed('rc/verify', { kind: 'daemon-token', credential: 'projected', daemonId: claimedId })
    await Promise.resolve()
    await Promise.resolve()
    expect(transport.lastRep('rc/verify/ok')!.payload).toEqual({ ok: true, daemonId: 'daemon-9', orgId: 'org-9' })
    expect(claimed).toEqual([claimedId])
  })

  it('rc/verify(daemon-key) → rc/verify/ok{ok:false} for an invalid key', async () => {
    const { transport } = build({
      auth: {
        authenticate: async () => ({ ok: true, identity: 'shared-token' }),
        verifyDaemonKey: async () => null,
        heartbeatSec: 15
      }
    })
    await toReady(transport)
    transport.feed('rc/verify', { kind: 'daemon-key', credential: 'bad' })
    await Promise.resolve()
    await Promise.resolve()
    expect(transport.lastRep('rc/verify/ok')!.payload).toMatchObject({ ok: false })
  })

  it('rc/verify(webchat-token) rejects a relay without the conversation-binding fence', async () => {
    const verifyWebchatToken = vi.fn(async () => ({
      ok: true,
      agentId: '33333333-3333-4333-8333-333333333333',
      daemonId: '44444444-4444-4444-8444-444444444444',
      conversationId: '55555555-5555-4555-8555-555555555555'
    }))
    const { transport } = build({ verifyWebchatToken })
    await toReady(transport)

    transport.feed('rc/verify', { kind: 'webchat-token', credential: 'browser-token' })
    await Promise.resolve()
    await Promise.resolve()
    expect(transport.lastRep('rc/verify/ok')!.payload).toMatchObject({
      ok: false,
      reason: 'unsupported webchat binding'
    })
    expect(verifyWebchatToken).not.toHaveBeenCalled()
    expect(transport.closed).toBeUndefined()

    transport.feed('rc/verify', {
      kind: 'webchat-token',
      credential: 'browser-token',
      conversationBinding: 'v1'
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(verifyWebchatToken).toHaveBeenCalledWith('browser-token')
    expect(transport.lastRep('rc/verify/ok')!.payload).toMatchObject({ ok: true })
  })

  it.each(['ahp-client-key', 'webchat-token'] as const)(
    'rc/verify(%s) fails closed while the AHP verifier is unavailable',
    async (kind) => {
      const verifyWebchatToken = vi.fn(async () => ({ ok: true }))
      const verifyAgentChatKey = vi.fn(async () => ({ ok: true }))
      const { transport } = build({ verifyWebchatToken, verifyAgentChatKey })
      await toReady(transport)
      const request = buildRelayCpFrame('rc/verify', {
        kind,
        credential: 'credential',
        agentId: WEBCHAT_AGENT_ID,
        ...(kind === 'webchat-token' ? { protocol: 'ahp' as const, conversationBinding: 'v1' as const } : {})
      })
      transport.feedFrame(request)
      await vi.waitFor(() => expect(transport.lastRep('rc/verify/ok')).toBeDefined())
      expect(transport.lastRep('rc/verify/ok')).toMatchObject({
        corr: request.id,
        payload: { ok: false, reason: 'AHP unavailable' }
      })
      expect(verifyWebchatToken).not.toHaveBeenCalled()
      expect(verifyAgentChatKey).not.toHaveBeenCalled()
      expect(transport.closed).toBeUndefined()
    }
  )

  it('rc/verify(agent-chat-key) hands the key, agent and chat id to its verifier', async () => {
    const verifyAgentChatKey = vi.fn(async () => ({ ok: true, conversationId: '55555555-5555-4555-8555-555555555555' }))
    const { transport } = build({ verifyAgentChatKey })
    await toReady(transport)
    const req = {
      kind: 'agent-chat-key',
      credential: 'api-key',
      agentId: '33333333-3333-4333-8333-333333333333',
      chatId: 'chat-1'
    }
    transport.feed('rc/verify', req)
    await Promise.resolve()
    await Promise.resolve()
    expect(verifyAgentChatKey).toHaveBeenCalledWith(req)
    expect(transport.lastRep('rc/verify/ok')!.payload).toMatchObject({ ok: true })
  })

  it('offers the webchat access re-check only with a verifier, and never answers a refusal without one', async () => {
    const who = { orgId: 'org-1', userId: 'user-1', agentId: WEBCHAT_AGENT_ID, conversationId: WEBCHAT_CONVERSATION_ID }
    const without = build()
    await toReady(without.transport)
    expect(without.transport.lastRep('rc/registered')!.payload).not.toMatchObject({
      serverFeatures: expect.arrayContaining([WEBCHAT_ACCESS_RECHECK_FEATURE])
    })
    without.transport.feed('rc/verify', { kind: 'webchat-access', ...who })
    await Promise.resolve()
    await Promise.resolve()
    expect(without.transport.lastRep('rc/verify/ok')).toBeUndefined()
    expect(without.transport.sent.at(-1)).toMatchObject({ type: 'error' })
    expect(without.transport.closed).toBeUndefined()

    const verifyWebchatAccess = vi.fn(async () => ({ ok: false, reason: 'access revoked' }))
    const wired = build({ verifyWebchatAccess })
    await toReady(wired.transport)
    expect(wired.transport.lastRep('rc/registered')!.payload).toMatchObject({
      serverFeatures: expect.arrayContaining([WEBCHAT_ACCESS_RECHECK_FEATURE])
    })
    wired.transport.feed('rc/verify', { kind: 'webchat-access', ...who })
    await Promise.resolve()
    await Promise.resolve()
    expect(verifyWebchatAccess).toHaveBeenCalledWith({ kind: 'webchat-access', ...who })
    expect(wired.transport.lastRep('rc/verify/ok')!.payload).toEqual({ ok: false, reason: 'access revoked' })
  })

  it('rc/verify → retryable error (not a link close) when verify throws', async () => {
    const { transport } = build({
      auth: {
        authenticate: async () => ({ ok: true, identity: 'shared-token' }),
        verifyDaemonKey: async () => {
          throw new Error('db down')
        },
        heartbeatSec: 15
      }
    })
    await toReady(transport)
    transport.feed('rc/verify', { kind: 'daemon-key', credential: 'x' })
    await Promise.resolve()
    await Promise.resolve()
    expect(transport.lastRep('error')!.payload).toMatchObject({ code: 'INTERNAL', retryable: true })
    expect(transport.closed).toBeUndefined() // link stays up
  })

  it('rc/github-comment-authz → correlated allow verdict in READY', async () => {
    const authorizeGithubComment = vi.fn(async () => true)
    const { transport } = build({ authorizeGithubComment })
    await toReady(transport)

    const req = buildRelayCpFrame('rc/github-comment-authz', GITHUB_COMMENT_AUTHZ_REQUEST)
    transport.feedFrame(req)
    await Promise.resolve()
    await Promise.resolve()

    expect(authorizeGithubComment).toHaveBeenCalledWith(req.payload)
    const rep = transport.lastRep('rc/github-comment-authz/ok')!
    expect(rep.corr).toBe(req.id)
    expect(rep.payload).toEqual({ allowed: true })
  })

  it('rc/github-comment-authz reports a retryable failure and keeps the shared relay link usable', async () => {
    const authorizeGithubComment = vi
      .fn<(req: RcGithubCommentAuthz) => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('github unavailable'))
    const { conn, transport } = build({ authorizeGithubComment })
    await toReady(transport)
    const failedReq = buildRelayCpFrame('rc/github-comment-authz', GITHUB_COMMENT_AUTHZ_REQUEST)
    transport.feedFrame(failedReq)
    await Promise.resolve()
    await Promise.resolve()

    const error = transport.lastRep('error')!
    expect(error.corr).toBe(failedReq.id)
    expect(error.payload).toMatchObject({ code: 'INTERNAL', retryable: true })
    expect(transport.lastRep('rc/github-comment-authz/ok')).toBeUndefined()
    expect(transport.closed).toBeUndefined()
    expect(conn.state).toBe('READY')
  })

  it('rc/github-rerequest returns the CP-resolved metadata as a correlated reply', async () => {
    const result: RcGithubRerequestResult = {
      allowed: true,
      hookId: GITHUB_COMMENT_AUTHZ_REQUEST.hookId,
      pullNumber: 585,
      baseSha: 'b'.repeat(40),
      configRevision: '7',
      dispatchRevision: '9'
    }
    const authorizeGithubRerequest = vi.fn(async () => result)
    const { transport } = build({ authorizeGithubRerequest })
    await toReady(transport)

    const req = buildRelayCpFrame('rc/github-rerequest', GITHUB_REREQUEST)
    transport.feedFrame(req)
    await Promise.resolve()
    await Promise.resolve()

    expect(authorizeGithubRerequest).toHaveBeenCalledWith(req.payload)
    const rep = transport.lastRep('rc/github-rerequest/ok')!
    expect(rep.corr).toBe(req.id)
    expect(rep.payload).toEqual(result)
  })

  it('rc/github-rerequest reports a retryable failure without closing the relay link', async () => {
    const authorizeGithubRerequest = vi
      .fn<(req: RcGithubRerequest) => Promise<RcGithubRerequestResult>>()
      .mockRejectedValueOnce(new Error('db unavailable'))
    const { conn, transport } = build({ authorizeGithubRerequest })
    await toReady(transport)

    const req = buildRelayCpFrame('rc/github-rerequest', GITHUB_REREQUEST)
    transport.feedFrame(req)
    await Promise.resolve()
    await Promise.resolve()

    expect(transport.lastRep('error')).toMatchObject({ corr: req.id, payload: { code: 'INTERNAL', retryable: true } })
    expect(transport.lastRep('rc/github-rerequest/ok')).toBeUndefined()
    expect(conn.state).toBe('READY')
  })

  it('returns the linked author only after durable code-host feedback admission', async () => {
    const onCodeHostFeedback = vi.fn(async () => ({ accepted: true, authorAgentIds: [WEBCHAT_AGENT_ID] }))
    const { transport } = build({ onCodeHostFeedback })
    await toReady(transport, [CODEHOST_FEEDBACK_FEATURE])
    const signal = {
      provider: 'gitea',
      orgId: 'example-org',
      bindingId: RELAY_ID,
      host: 'https://gitea.example.test',
      deliveryKey: 'delivery-feedback',
      repoId: '123',
      pullNumber: 12,
      kind: 'comment',
      actorId: '7'
    } as const
    const request = buildRelayCpFrame('rc/codehost-feedback', signal)
    transport.feedFrame(request)
    await vi.waitFor(() =>
      expect(transport.lastRep('rc/codehost-feedback/ok')).toMatchObject({
        corr: request.id,
        payload: { accepted: true, authorAgentIds: [WEBCHAT_AGENT_ID] }
      })
    )
    expect(onCodeHostFeedback).toHaveBeenCalledWith(signal)
  })

  it('persists PR feedback and acknowledges the correlated relay request', async () => {
    const onPullRequestFeedback = vi.fn(async () => true)
    const { transport } = build({ onPullRequestFeedback })
    await toReady(transport, [PULL_REQUEST_FEEDBACK_FEATURE])
    const signal = {
      deliveryKey: 'delivery-feedback-1:issue_comment:created:77',
      installationId: '123',
      repoId: '456',
      repoFullName: 'acme/infra',
      pullNumber: 77
    } as const
    const request = buildRelayCpFrame('rc/pull-request-feedback', signal)

    transport.feedFrame(request)
    await vi.waitFor(() => expect(onPullRequestFeedback).toHaveBeenCalledOnce())

    expect(transport.lastRep('rc/pull-request-feedback/ok')).toMatchObject({
      corr: request.id,
      payload: { deliveryKey: signal.deliveryKey, accepted: true }
    })
  })
})

describe('webchat verification multi-agent roster (webchat-multi-agents.md §6.2)', () => {
  const MEMBER_AGENT_ID = '77777777-7777-4777-8777-777777777777'
  const MEMBER_DAEMON_ID = '88888888-8888-4888-8888-888888888888'
  const ROSTER = [
    { agentId: AgentId(WEBCHAT_AGENT_ID), role: 'primary' as const },
    { agentId: AgentId(MEMBER_AGENT_ID), role: 'member' as const }
  ]

  // #2218: the roster says where each participant's content is, so a member the turn reaches
  // another way can refuse it. A participant with no session yet names nobody.
  it('names the member that recorded each participant’s current session', async () => {
    const RECORDER = '99999999-9999-4999-8999-999999999999'
    const h = buildWebchatVerifier({
      participants: [
        { agentId: AgentId(WEBCHAT_AGENT_ID), role: 'primary' as const, currentSessionId: 'sess-primary' },
        { agentId: AgentId(MEMBER_AGENT_ID), role: 'member' as const, currentSessionId: null }
      ],
      agentById: {
        [MEMBER_AGENT_ID]: {
          id: MEMBER_AGENT_ID,
          orgId: 'org-1',
          placementKind: 'daemon',
          setId: null,
          daemonId: MEMBER_DAEMON_ID
        }
      },
      daemonById: { [MEMBER_DAEMON_ID]: { state: 'READY' } },
      sessionById: {
        'sess-primary': {
          orgId: 'org-1',
          agentId: WEBCHAT_AGENT_ID,
          platform: 'webchat',
          daemonId: RECORDER,
          contentSetId: null,
          contentStoreId: null,
          visibility: 'org',
          ownerIdentity: null,
          contentPurgedAt: null
        }
      }
    })

    const result = await h.verifier('browser-credential')

    expect(result.participants).toEqual([
      {
        agentId: WEBCHAT_AGENT_ID,
        daemonId: WEBCHAT_DAEMON_ID,
        recordedDaemonId: RECORDER,
        primary: true,
        callerRole: 'editor'
      },
      { agentId: MEMBER_AGENT_ID, daemonId: MEMBER_DAEMON_ID, callerRole: 'editor' }
    ])
  })

  it('returns the roster primary-first with member placements and suppresses remote-MCP', async () => {
    const h = buildWebchatVerifier({
      participants: ROSTER,
      agentById: {
        [MEMBER_AGENT_ID]: {
          id: MEMBER_AGENT_ID,
          orgId: 'org-1',
          placementKind: 'daemon',
          setId: null,
          daemonId: MEMBER_DAEMON_ID
        }
      },
      daemonById: { [MEMBER_DAEMON_ID]: { state: 'READY' } }
    })

    const result = await h.verifier('browser-credential')

    expect(result.ok).toBe(true)
    expect(result.participants).toEqual([
      { agentId: WEBCHAT_AGENT_ID, daemonId: WEBCHAT_DAEMON_ID, primary: true, callerRole: 'editor' },
      { agentId: MEMBER_AGENT_ID, daemonId: MEMBER_DAEMON_ID, callerRole: 'editor' }
    ])
    // Delegated administration is a single-participant privilege: even though
    // the primary's daemon advertises the remote-MCP capability, no
    // establishment is attempted for a multi-agent conversation.
    expect(result.remoteMcp).toBeUndefined()
    expect(h.establish).not.toHaveBeenCalled()
  })

  it('lists a member WITHOUT a placement when its daemon is not READY', async () => {
    const h = buildWebchatVerifier({
      participants: ROSTER,
      agentById: {
        [MEMBER_AGENT_ID]: {
          id: MEMBER_AGENT_ID,
          orgId: 'org-1',
          placementKind: 'daemon',
          setId: null,
          daemonId: MEMBER_DAEMON_ID
        }
      },
      daemonById: { [MEMBER_DAEMON_ID]: { state: 'DEGRADED' } }
    })

    const result = await h.verifier('browser-credential')

    expect(result.ok).toBe(true)
    expect(result.participants).toEqual([
      { agentId: WEBCHAT_AGENT_ID, daemonId: WEBCHAT_DAEMON_ID, primary: true, callerRole: 'editor' },
      { agentId: MEMBER_AGENT_ID, callerRole: 'editor' } // no daemonId ⇒ the relay refuses turns targeting it
    ])
  })

  it('lists a cross-org or vanished member WITHOUT a placement (fail-closed targeting)', async () => {
    const h = buildWebchatVerifier({
      participants: ROSTER,
      agentById: {
        [MEMBER_AGENT_ID]: {
          id: MEMBER_AGENT_ID,
          orgId: 'org-OTHER',
          placementKind: 'daemon',
          setId: null,
          daemonId: MEMBER_DAEMON_ID
        }
      },
      daemonById: { [MEMBER_DAEMON_ID]: { state: 'READY' } }
    })

    const result = await h.verifier('browser-credential')

    expect(result.ok).toBe(true)
    expect(result.participants).toEqual([
      { agentId: WEBCHAT_AGENT_ID, daemonId: WEBCHAT_DAEMON_ID, primary: true, callerRole: 'editor' },
      { agentId: MEMBER_AGENT_ID, callerRole: 'owner' }
    ])

    const vanished = buildWebchatVerifier({
      participants: ROSTER,
      agentById: { [MEMBER_AGENT_ID]: null },
      daemonById: { [MEMBER_DAEMON_ID]: { state: 'READY' } }
    })
    const gone = await vanished.verifier('browser-credential')
    expect(gone.ok).toBe(true)
    expect(gone.participants).toEqual([
      { agentId: WEBCHAT_AGENT_ID, daemonId: WEBCHAT_DAEMON_ID, primary: true, callerRole: 'editor' },
      { agentId: MEMBER_AGENT_ID, callerRole: 'owner' }
    ])
  })
})

describe('webchat verification re-reads the minter’s access on every dial', () => {
  const MEMBER_AGENT_ID = '77777777-7777-4777-8777-777777777777'
  const agent = (id: string, sharedWith?: string[]) => ({
    id,
    orgId: 'org-1',
    placementKind: 'daemon' as const,
    setId: null,
    daemonId: WEBCHAT_DAEMON_ID,
    ...(sharedWith ? { visibility: 'restricted' as const, sharedWith } : {})
  })

  it('refuses a token whose minter has since left the organization', async () => {
    const h = buildWebchatVerifier({ role: null })
    await expect(h.verifier('t')).resolves.toEqual({ ok: false, reason: 'access revoked' })
    expect(h.establish).not.toHaveBeenCalled()
  })

  it('refuses once the agent is restricted away from the minter, and admits them while still selected', async () => {
    const hidden = buildWebchatVerifier({ agentById: { [WEBCHAT_AGENT_ID]: agent(WEBCHAT_AGENT_ID, ['user-2']) } })
    await expect(hidden.verifier('t')).resolves.toEqual({ ok: false, reason: 'access revoked' })
    const selected = buildWebchatVerifier({ agentById: { [WEBCHAT_AGENT_ID]: agent(WEBCHAT_AGENT_ID, ['user-1']) } })
    await expect(selected.verifier('t')).resolves.toMatchObject({ ok: true })
  })

  it('refuses the whole conversation when one member is hidden from the minter', async () => {
    const h = buildWebchatVerifier({
      participants: [
        { agentId: AgentId(WEBCHAT_AGENT_ID), role: 'primary' as const },
        { agentId: AgentId(MEMBER_AGENT_ID), role: 'member' as const }
      ],
      agentById: { [MEMBER_AGENT_ID]: agent(MEMBER_AGENT_ID, ['user-2']) }
    })
    await expect(h.verifier('t')).resolves.toEqual({ ok: false, reason: 'access revoked' })
  })
})

describe('webchat verification passes on that a person signed in', () => {
  it.each([true, undefined])('as the token says, and nothing when it does not: %s', async (signedInPerson) => {
    const h = buildWebchatVerifier({
      tokenClaims: {
        userId: 'user-1',
        user: 'user@example.test',
        agentId: WEBCHAT_AGENT_ID,
        orgId: 'org-1',
        conversationId: WEBCHAT_CONVERSATION_ID,
        ...(signedInPerson ? { signedInPerson } : {})
      }
    })
    const verdict = await h.verifier('browser-credential')
    expect(verdict.ok).toBe(true)
    expect(verdict.signedInPerson).toBe(signedInPerson)
  })
})

describe('webchat verification names who the user is to each participant', () => {
  const MEMBER_AGENT_ID = '77777777-7777-4777-8777-777777777777'
  const placed = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    orgId: 'org-1',
    placementKind: 'daemon' as const,
    setId: null,
    daemonId: WEBCHAT_DAEMON_ID,
    ...over
  })
  const roleOf = async (over: Parameters<typeof buildWebchatVerifier>[0]) =>
    (await buildWebchatVerifier(over).verifier('t')).participants?.map((p) => p.callerRole)

  it('names editors and owners, and refuses a shared token held by a viewer', async () => {
    const mine = { targetSessionId: null, ownerUserId: 'user-1' }
    expect(await roleOf({ conversationRow: mine })).toEqual(['editor'])
    expect(await roleOf({ conversationRow: mine, role: 'viewer' })).toEqual(['owner'])
    expect(
      await roleOf({ conversationRow: { targetSessionId: null, ownerUserId: 'user-2' }, role: 'viewer' })
    ).toBeUndefined()
  })

  it('names the owner to every participant and refuses another member without continuable sessions', async () => {
    const roster = [
      { agentId: AgentId(WEBCHAT_AGENT_ID), role: 'primary' as const },
      { agentId: AgentId(MEMBER_AGENT_ID), role: 'member' as const }
    ]
    const shared = { [MEMBER_AGENT_ID]: placed(MEMBER_AGENT_ID, { visibility: 'restricted', sharedWith: ['user-1'] }) }
    const mine = { targetSessionId: null, ownerUserId: 'user-1' }
    expect(await roleOf({ participants: roster, role: 'viewer', conversationRow: mine, agentById: shared })).toEqual([
      'owner',
      'owner'
    ])
    const theirs = { targetSessionId: null, ownerUserId: 'user-2' }
    expect(
      await roleOf({ participants: roster, conversationRow: theirs, agentById: { [MEMBER_AGENT_ID]: null } })
    ).toBeUndefined()
  })
})

describe('webchat verification — session-targeted continuation (webchat-cross-integration-continuation.md §6.2)', () => {
  const TARGET_SESSION_ID = 'acp-session-target-1'
  const CONTINUATION_FEATURES = [WEBCHAT_REMOTE_MCP_FEATURE, WEBCHAT_SESSION_CONTINUATION_FEATURE]
  const targetSession = (
    over: Partial<{
      orgId: string
      agentId: string
      platform: string | null
      daemonId: string | null
      contentSetId: string | null
      contentStoreId: string | null
      visibility: string
      ownerIdentity: string | null
      contentPurgedAt: Date | null
    }> = {}
  ) => ({
    orgId: 'org-1',
    agentId: WEBCHAT_AGENT_ID,
    platform: 'slack',
    daemonId: WEBCHAT_DAEMON_ID,
    contentSetId: null,
    contentStoreId: null,
    visibility: 'org',
    ownerIdentity: null,
    contentPurgedAt: null,
    ...over
  })
  const targeted = (
    sessionOver: Parameters<typeof targetSession>[0] = {},
    over: Parameters<typeof buildWebchatVerifier>[0] = {}
  ) =>
    buildWebchatVerifier({
      conversationRow: { targetSessionId: TARGET_SESSION_ID },
      sessionById: { [TARGET_SESSION_ID]: targetSession(sessionOver) },
      daemonFeatures: CONTINUATION_FEATURES,
      ...over
    })

  it('returns targetSessionId + the single fixed participant, and never the remote-MCP entitlement', async () => {
    const h = targeted()
    const result = await h.verifier('browser-credential')
    expect(result).toMatchObject({
      ok: true,
      targetSessionId: TARGET_SESSION_ID,
      participants: [{ agentId: WEBCHAT_AGENT_ID, daemonId: WEBCHAT_DAEMON_ID, primary: true }]
    })
    expect(result.remoteMcp).toBeUndefined()
    expect(h.establish).not.toHaveBeenCalled()
  })

  it('fails for an unknown conversation row — for targeted AND ordinary tokens alike', async () => {
    const h = buildWebchatVerifier({ conversationRow: null })
    await expect(h.verifier('browser-credential')).resolves.toMatchObject({ ok: false })
  })

  it('fails when the signed user role dropped to viewer (or membership vanished)', async () => {
    await expect(targeted({}, { role: 'viewer' }).verifier('t')).resolves.toMatchObject({ ok: false })
    await expect(targeted({}, { role: null }).verifier('t')).resolves.toMatchObject({ ok: false })
  })

  it('fails after a retention purge, target deletion, or a dream origin', async () => {
    await expect(targeted({ contentPurgedAt: new Date() }).verifier('t')).resolves.toMatchObject({ ok: false })
    const gone = buildWebchatVerifier({
      conversationRow: { targetSessionId: TARGET_SESSION_ID },
      sessionById: {},
      daemonFeatures: CONTINUATION_FEATURES
    })
    await expect(gone.verifier('t')).resolves.toMatchObject({ ok: false })
    await expect(targeted({ platform: 'dream' }).verifier('t')).resolves.toMatchObject({ ok: false })
  })

  // §9: verify re-checks the console-only hook bit, so a token minted against a capable daemon
  // stops working the moment the turn would reach one that predates the behavior.
  it('admits a hook target only while the daemon carries the hook continuation bit', async () => {
    await expect(targeted({ platform: 'hook' }).verifier('t')).resolves.toMatchObject({ ok: false })
    const capable = targeted(
      { platform: 'hook' },
      { daemonFeatures: [...CONTINUATION_FEATURES, WEBCHAT_HOOK_CONTINUATION_FEATURE] }
    )
    await expect(capable.verifier('t')).resolves.toMatchObject({ ok: true, targetSessionId: TARGET_SESSION_ID })
  })

  // #2500: a hook target brings the other members of its merged conversation, each addressed at its own session.
  describe('a hook target’s merged conversation', () => {
    const PEER = '77777777-7777-4777-8777-777777777777'
    const OFFLINE_PEER = '88888888-8888-4888-8888-888888888888'
    const OFFLINE_DAEMON = '99999999-9999-4999-8999-999999999999'
    const HOOK_FEATURES = [...CONTINUATION_FEATURES, WEBCHAT_HOOK_CONTINUATION_FEATURE]
    const onPullRequest = { platform: 'hook', channel: 'github:42', thread: '1552' }
    const peer = (agentId: string, over: Record<string, unknown> = {}) => ({
      ...targetSession({ agentId, ...onPullRequest }),
      ...onPullRequest,
      ...over
    })
    // Mint ran the full continuation and agent-visibility gates (#2500); verify only re-checks what can drift.
    const hookTarget = (
      peers: Array<{ sessionId: string; privateOwnerIdentity?: string }>,
      sessions: Record<string, ReturnType<typeof peer>>,
      over: Parameters<typeof buildWebchatVerifier>[0] = {}
    ) =>
      buildWebchatVerifier({
        tokenClaims: {
          userId: 'user-1',
          user: 'user@example.test',
          agentId: WEBCHAT_AGENT_ID,
          orgId: 'org-1',
          conversationId: WEBCHAT_CONVERSATION_ID,
          conversationPeers: peers
        },
        conversationRow: { targetSessionId: TARGET_SESSION_ID },
        sessionById: { [TARGET_SESSION_ID]: peer(WEBCHAT_AGENT_ID), ...sessions },
        daemonFeatures: HOOK_FEATURES,
        ...over
      })

    it('adds each peer mint authorized with its own target, after the primary', async () => {
      const h = hookTarget([{ sessionId: 'peer-session' }], { 'peer-session': peer(PEER) })
      await expect(h.verifier('t')).resolves.toMatchObject({
        ok: true,
        targetSessionId: TARGET_SESSION_ID,
        participants: [
          { agentId: WEBCHAT_AGENT_ID, daemonId: WEBCHAT_DAEMON_ID, primary: true },
          { agentId: PEER, daemonId: WEBCHAT_DAEMON_ID, targetSessionId: 'peer-session' }
        ]
      })
    })

    it('leaves out a peer that drifted, moved conversation, lost its owner, went offline, or was hidden from the caller', async () => {
      const HIDDEN_PEER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      const h = hookTarget(
        [
          { sessionId: 'purged-session' },
          { sessionId: 'other-pr-session' },
          { sessionId: 'private-session', privateOwnerIdentity: 'github:1' },
          { sessionId: 'offline-session' },
          { sessionId: 'hidden-session' }
        ],
        {
          'purged-session': peer(PEER, { contentPurgedAt: new Date() }),
          'other-pr-session': peer(PEER, { thread: '1553' }),
          'private-session': peer(PEER, { visibility: 'private', ownerIdentity: 'github:2' }),
          'offline-session': peer(OFFLINE_PEER),
          'hidden-session': peer(HIDDEN_PEER)
        },
        {
          agentById: {
            [OFFLINE_PEER]: {
              id: AgentId(OFFLINE_PEER),
              orgId: 'org-1',
              placementKind: 'daemon',
              setId: null,
              daemonId: OFFLINE_DAEMON
            },
            [HIDDEN_PEER]: {
              id: AgentId(HIDDEN_PEER),
              orgId: 'org-1',
              placementKind: 'daemon',
              setId: null,
              daemonId: WEBCHAT_DAEMON_ID,
              visibility: 'restricted',
              sharedWith: ['user-2']
            }
          },
          daemonById: { [OFFLINE_DAEMON]: { state: 'OFFLINE', features: HOOK_FEATURES } }
        }
      )
      const result = await h.verifier('t')
      expect(result.participants).toEqual([
        { agentId: WEBCHAT_AGENT_ID, daemonId: WEBCHAT_DAEMON_ID, primary: true, callerRole: 'editor' }
      ])
    })

    it('keeps a private peer whose owner mint proved', async () => {
      const h = hookTarget([{ sessionId: 'private-session', privateOwnerIdentity: 'github:1' }], {
        'private-session': peer(PEER, { visibility: 'private', ownerIdentity: 'github:1' })
      })
      const result = await h.verifier('t')
      expect(result.participants?.map((p) => p.targetSessionId)).toEqual([undefined, 'private-session'])
    })

    it('never expands a chat-origin target, whose mirror would post one line per member', async () => {
      const h = targeted(
        {},
        {
          tokenClaims: {
            userId: 'user-1',
            user: 'user@example.test',
            agentId: WEBCHAT_AGENT_ID,
            orgId: 'org-1',
            conversationId: WEBCHAT_CONVERSATION_ID,
            conversationPeers: [{ sessionId: 'peer-session' }]
          },
          sessionById: { [TARGET_SESSION_ID]: targetSession(), 'peer-session': targetSession({ agentId: PEER }) }
        }
      )
      const result = await h.verifier('t')
      expect(result.participants).toHaveLength(1)
    })
  })

  it('keeps private sessions owner-only using the exact mint-time identity proof', async () => {
    await expect(
      targeted(
        { visibility: 'private', ownerIdentity: 'slack:T1:U1' },
        {
          tokenClaims: {
            userId: 'user-1',
            user: 'user@example.test',
            agentId: WEBCHAT_AGENT_ID,
            orgId: 'org-1',
            conversationId: WEBCHAT_CONVERSATION_ID,
            privateSessionOwnerIdentity: 'slack:T1:U1'
          }
        }
      ).verifier('t')
    ).resolves.toMatchObject({
      ok: true,
      targetSessionId: TARGET_SESSION_ID
    })
    await expect(
      targeted(
        { visibility: 'private', ownerIdentity: 'slack:T1:U2' },
        {
          tokenClaims: {
            userId: 'user-1',
            user: 'user@example.test',
            agentId: WEBCHAT_AGENT_ID,
            orgId: 'org-1',
            conversationId: WEBCHAT_CONVERSATION_ID,
            privateSessionOwnerIdentity: 'slack:T1:U1'
          }
        }
      ).verifier('t')
    ).resolves.toMatchObject({ ok: false })
  })

  it('fails when the agent left the content-owning daemon or the daemon lost the capability', async () => {
    await expect(targeted({ daemonId: '99999999-9999-4999-8999-999999999999' }).verifier('t')).resolves.toMatchObject({
      ok: false
    })
    await expect(targeted({}, { daemonFeatures: [WEBCHAT_REMOTE_MCP_FEATURE] }).verifier('t')).resolves.toMatchObject({
      ok: false
    })
  })

  // A pool member is replaced on every rollout: the recorder is gone (or SetNulled), yet every live
  // member reads the shared store it wrote to — so the dispatch member continues the session.
  it('continues through any live pool member when the content sits in the shared store', async () => {
    const POOL_SET = 'pool-set-1'
    const RECORDER = '11111111-1111-4111-8111-111111111111'
    const SUCCESSOR = '22222222-2222-4222-8222-222222222222'
    const pooled = (session: Parameters<typeof targetSession>[0], members: string[]) =>
      targeted(session, {
        agentById: {
          [WEBCHAT_AGENT_ID]: {
            id: WEBCHAT_AGENT_ID,
            orgId: 'org-1',
            placementKind: 'set',
            setId: POOL_SET,
            daemonId: null
          }
        },
        placement: new PlacementResolver({ clock: systemClock, liveMembers: async () => [SUCCESSOR] }),
        sharedStoreMembersBySet: { [POOL_SET]: members },
        daemonById: { [SUCCESSOR]: { state: 'READY', features: CONTINUATION_FEATURES } }
      })
    // Recorder rolled away; its row may even be reaped (daemonId SetNulled).
    await expect(
      pooled({ daemonId: RECORDER, contentSetId: POOL_SET }, [SUCCESSOR]).verifier('t')
    ).resolves.toMatchObject({
      ok: true,
      targetSessionId: TARGET_SESSION_ID,
      participants: [{ agentId: WEBCHAT_AGENT_ID, daemonId: SUCCESSOR }]
    })
    await expect(pooled({ daemonId: null, contentSetId: POOL_SET }, [SUCCESSOR]).verifier('t')).resolves.toMatchObject({
      ok: true
    })
    // Recorded on a private store before the agent joined the pool: no member holds those rows.
    await expect(pooled({ daemonId: RECORDER, contentSetId: null }, [SUCCESSOR]).verifier('t')).resolves.toMatchObject({
      ok: false
    })
    // The dispatch member is not a holder of that store.
    await expect(
      pooled({ daemonId: RECORDER, contentSetId: POOL_SET }, [RECORDER]).verifier('t')
    ).resolves.toMatchObject({ ok: false })
  })
})

describe('RelayConnection — frame fragments', () => {
  const snapshot = {
    generation: 1,
    channels: Array.from({ length: 2500 }, (_, i) => ({
      orgId: 'org_default',
      platform: 'slack' as const,
      channelId: `C${String(i).padStart(10, '0')}`,
      agents: [{ agentId: WEBCHAT_AGENT_ID, daemonId: WEBCHAT_DAEMON_ID }]
    })),
    agents: [],
    platformKinds: []
  }

  it('fragments a frame past the cap for a relay that reassembles', async () => {
    const { conn, transport } = build()
    await toReady(transport, [FRAME_FRAGMENTS_FEATURE])
    await vi.waitFor(() => expect(conn.state).toBe('READY'))
    transport.sent = []
    conn.send('rc/collab-routes', snapshot)
    expect(transport.sent.length).toBeGreaterThan(1)
    expect(transport.sent.every((f) => f.type === 'rc/fragment')).toBe(true)
    const assembler = new FrameAssembler()
    const results = transport.sent.map((f) => assembler.push(f.payload as FrameFragment))
    const last = results.at(-1)!
    expect(last.done).toBe(true)
    const frame = JSON.parse((last as { text: string }).text) as RelayCpFrame
    expect(frame.type).toBe('rc/collab-routes')
    expect((frame.payload as { channels: unknown[] }).channels).toHaveLength(2500)
  })

  it('sends a frame past the cap whole, and names it, to a relay that does not reassemble', async () => {
    const warn = vi.fn()
    const { conn, transport } = build({ log: { warn } })
    await toReady(transport)
    await vi.waitFor(() => expect(conn.state).toBe('READY'))
    transport.sent = []
    conn.send('rc/collab-routes', snapshot)
    expect(transport.sent.map((f) => f.type)).toEqual(['rc/collab-routes'])
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ relayId: RELAY_ID, type: 'rc/collab-routes' }),
      'relay ws: frame exceeds the relay frame cap'
    )
  })
})

describe('RelayConnection — CP → relay requests', () => {
  const PROVIDER_ID = '77777777-7777-4777-8777-777777777777'
  const TOOL = { name: 'list_issues', readOnlyHint: true, interactive: false }

  async function ready() {
    const fake = new FakeClock(NOW)
    const built = build({ clock: fake })
    await toReady(built.transport)
    await vi.waitFor(() => expect(built.conn.state).toBe('READY'))
    built.transport.sent = []
    return { ...built, fake }
  }

  const answer = (transport: FakeServerTransport, type: RelayCpFrameType, payload: unknown, corr?: string) =>
    transport.feedFrame(buildRelayCpFrame(type, payload as never, corr ? { corr } : {}))

  it('settles on the correlated rc/mcp-catalog/ok', async () => {
    const { conn, transport } = await ready()
    const pending = conn.request('rc/mcp-catalog', { providerId: PROVIDER_ID })
    const req = transport.lastRep('rc/mcp-catalog')!
    expect(req.payload).toEqual({ providerId: PROVIDER_ID })
    answer(transport, 'rc/mcp-catalog/ok', { tools: [TOOL] }, req.id)
    await expect(pending).resolves.toEqual({ tools: [TOOL] })
    expect(transport.sent.map((f) => f.type)).toEqual(['rc/mcp-catalog'])
  })

  it('rejects with the relay error a correlated error frame carries', async () => {
    const { conn, transport } = await ready()
    const pending = conn.request('rc/mcp-catalog', { providerId: PROVIDER_ID })
    const req = transport.lastRep('rc/mcp-catalog')!
    answer(transport, 'error', { code: 'UNKNOWN_FRAME', message: 'not served', retryable: false }, req.id)
    await expect(pending).rejects.toMatchObject({ code: 'UNKNOWN_FRAME' })
  })

  it('rejects once, without resending, when the relay does not answer in time', async () => {
    const { conn, transport, fake } = await ready()
    const pending = conn.request('rc/mcp-catalog', { providerId: PROVIDER_ID })
    const settled = pending.catch((err: unknown) => err)
    fake.advance(RELAY_REQUEST_TIMEOUT_MS)
    expect(await settled).toBeInstanceOf(RequestTimeout)
    expect(transport.sent.filter((f) => f.type === 'rc/mcp-catalog')).toHaveLength(1)
  })

  it('rejects pending requests when the socket closes', async () => {
    const { conn, transport } = await ready()
    const pending = conn.request('rc/mcp-catalog', { providerId: PROVIDER_ID })
    transport.simulateClose(1006)
    await expect(pending).rejects.toBeInstanceOf(ConnectionClosed)
  })

  it('refuses a request before the relay is READY', async () => {
    const { conn } = build({ clock: new FakeClock(NOW) })
    await expect(conn.request('rc/mcp-catalog', { providerId: PROVIDER_ID })).rejects.toMatchObject({
      code: 'PROTOCOL_STATE'
    })
  })

  it('refuses an uncorrelated rc/mcp-catalog/ok and leaves the pending request open', async () => {
    const { conn, transport } = await ready()
    let settled = false
    const pending = conn.request('rc/mcp-catalog', { providerId: PROVIDER_ID }).finally(() => (settled = true))
    const req = transport.lastRep('rc/mcp-catalog')!
    answer(transport, 'rc/mcp-catalog/ok', { tools: [] })
    answer(transport, 'rc/mcp-catalog/ok', { tools: [] }, '99999999-9999-4999-8999-999999999999')
    await vi.waitFor(() => expect(transport.sent.filter((f) => f.type === 'error')).toHaveLength(2))
    expect(transport.sent.filter((f) => f.type === 'error').map((f) => (f.payload as { code: string }).code)).toEqual([
      'PROTOCOL_STATE',
      'PROTOCOL_STATE'
    ])
    expect(settled).toBe(false)
    answer(transport, 'rc/mcp-catalog/ok', { tools: [TOOL] }, req.id)
    await expect(pending).resolves.toEqual({ tools: [TOOL] })
  })

  it('fails the request a reply of another type names', async () => {
    const { conn, transport } = await ready()
    const pending = conn.request('rc/mcp-catalog', { providerId: PROVIDER_ID })
    const req = transport.lastRep('rc/mcp-catalog')!
    answer(transport, 'rc/verify/ok', { ok: false, reason: 'x' }, req.id)
    await expect(pending).rejects.toBeInstanceOf(ProtocolError)
    expect(conn.state).toBe('READY')
  })

  it('fails the request a malformed reply answers, without an error frame back', async () => {
    const { conn, transport } = await ready()
    const pending = conn.request('rc/mcp-catalog', { providerId: PROVIDER_ID })
    const req = transport.lastRep('rc/mcp-catalog')!
    answer(transport, 'rc/mcp-catalog/ok', { tools: [TOOL], failure: 'timeout' }, req.id)
    await expect(pending).rejects.toMatchObject({ code: 'BAD_PAYLOAD' })
    expect(transport.sent.filter((f) => f.type === 'error')).toEqual([])
  })
})
