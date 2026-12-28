import { researchCoordinate } from '../src/session/subsession-coordinate.js'
import { describe, it, expect, vi } from 'vitest'
import {
  executeTool,
  type OpsDeps,
  type SessionContext,
  type MessageGateway,
  type MessageAgentReq,
  type MessageAgentResult,
  type ReplyToSessionReq,
  type SessionStatusReq,
  AskRequired
} from '../src/mcp/ops.js'
import type { AskAnswer } from '../src/mcp/ask.js'
import { MULTI_INTEGRATION_NOTE, resolveGatewayForPlatform } from '../src/mcp/ops/gateway.js'
import { attachmentFileName } from '../src/mcp/ops/platform-reads.js'
import type { MemoryProvider } from '../src/memory/provider.js'
import { toolsForIntegrations } from '../src/mcp/tools.js'
import { EPHEMERAL_RESULT_MARKER } from '../src/session/ephemeral-results.js'
import { WeComConnection } from '../src/platforms/wecom/connection.js'
import { FakeWeComServer, quietLog } from './fakes/wecom-server.js'

const ctx: SessionContext = {
  agentId: 'bot-a',
  platform: 'slack',
  integrationId: 'int-1',
  isDm: false,
  channel: 'C_CURRENT',
  thread: '111.1',
  deliveryThread: '111.1',
  tools: toolsForIntegrations([
    {
      id: 'int-1',
      platform: 'slack',
      core: {
        mode: 'direct',
        bindRules: [],
        mutedChannels: [],
        gated: false,
        sessionModes: [],
        decisions: { bindings: [], definitions: [] }
      },
      config: { botToken: 'x', appToken: 'y' }
    }
  ]),
  integrations: [{ id: 'int-1', platform: 'slack' }]
}
const authorIdentity = { agentAuthorId: 'bot-a' }
/** The read rule's one answer for any conversation a read may not reach. */
const NOT_SHARED = "I can't share that here."

/**
 * The identity stamped on the VISIBLE half of a paired `toAgent + channel` send
 * (send-message-routing-rework.md §3.2/§4). Unlike a streamed turn reply this post is
 * complete when made — no finalization edit closes it — so it is `final` on arrival and
 * carries the pairing id the target's rendezvous keys on. The id is minted per call, so
 * match its shape; `responseId` and `agentCallDeliveryId` are the same value because the
 * post IS the whole response.
 */
const pairedAuthorIdentity = {
  agentAuthorId: 'bot-a',
  response: {
    responseId: expect.any(String),
    deliveryState: 'final',
    hopCount: 0,
    // NAMES THE TARGET, and must: ingress selects targets from this field, so an empty set
    // would make the echo unroutable — the platform-first rendezvous unreachable, and a
    // lost wake silent instead of the delivery failure §8.6 promises. It cannot
    // double-activate: ingress checks the pairing id first and routes to the
    // claim-an-observation branch, never to dispatch.
    mentionedAgentIds: ['peer-1'],
    agentCallDeliveryId: expect.any(String)
  }
}

function fakeGateway(over: Partial<MessageGateway> = {}): MessageGateway {
  return {
    openDirectMessage: vi.fn(async (user) => `D-${user}`),
    postMessage: vi.fn(async () => 'ts-123'),
    getChannelInfo: vi.fn(async (id) => ({ id, name: 'general', isPrivate: false })),
    listMembers: vi.fn(async () => [{ id: 'U1', name: 'alice', isBot: false }]),
    listChannels: vi.fn(async () => [{ id: 'C1', name: 'general' }]),
    getUserProfile: vi.fn(async (u) => ({ id: u, name: 'alice', isBot: false })),
    downloadFile: vi.fn(async () => Buffer.from('FILEBYTES')),
    // A canvas or a list the bot made and shared nowhere.
    documentReach: vi.fn(async () => ({ conversations: [], workspace: false, complete: true })),
    ...over
  }
}

/**
 * A person behind every turn who may write anywhere these tests post: a full member of each bot's workspace and of every
 * conversation, whom the console shows every session. The write rule's own judgments are mcp-write-rule.test.ts's.
 */
const ASKER_WHO_MAY_WRITE: Pick<OpsDeps, 'readAskers' | 'readLookups' | 'placeSnapshot' | 'placeStore'> = {
  readAskers: async (c) => ({
    people: [
      c.integrationId
        ? { kind: 'member', platform: c.platform, integrationId: c.integrationId, userId: 'U_ASKER' }
        : { kind: 'console', userId: 'user-asker' }
    ],
    nobody: false
  }),
  readLookups: () => ({
    member: async () => true,
    fullMember: async () => true,
    console: async (_asker, sessionIds) => ({ asker: 'linked', visible: new Set(sessionIds) }),
    linked: async () => null
  }),
  placeSnapshot: () => ({ isPrivate: false }),
  placeStore: sessionsOn()
}

/** The platform the agent's session in a test conversation is on: these tests name chats of other platforms by their own id shapes. */
function platformOfChannel(channel: string): string {
  if (/^-?\d+$/.test(channel) || channel === 'CB') return 'telegram'
  if (channel.startsWith('spaces/')) return 'googlechat'
  if (channel.startsWith('oc_')) return 'feishu'
  return channel === 'C42' || channel === 'D42' ? 'discord' : 'slack'
}

/** The agent has a session in every conversation, on `platform` or the one its id names, which the console shows the asker. */
function sessionsOn(platform?: string): NonNullable<OpsDeps['placeStore']> {
  return {
    listSessions: async () => [],
    latestSession: async (agentId, channel) => ({
      key: `k-${channel}`,
      agentId,
      platform: platform ?? platformOfChannel(channel),
      channel,
      thread: 't',
      acpSessionId: null,
      sessionId: `out-${channel}`,
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 0
    }),
    transcriptPageForAgent: async () => ({ rows: [], hasMore: false }),
    getDisplayNames: async () => new Map()
  }
}

// Memory is never exercised by these tool tests; a typed placeholder keeps the deps
// object a complete OpsDeps (so it type-checks) without a full provider stub.
const noMemory = {} as unknown as MemoryProvider

/** A COMPLETE OpsDeps with harmless stubs for every required field, so any test can
 *  spread it and override only the callbacks it asserts on. `messageAgent`/`replyToSession`
 *  return a benign delivered result; the send/read/discovery deps are overridden per test. */
function makeDeps(over: Partial<OpsDeps> = {}): OpsDeps {
  return {
    gatewayFor: () => undefined,
    channelAgents: async () => {
      throw new Error('channelAgents not stubbed in this test')
    },
    messageAgent: async (req) => ({ delivered: true, targetSession: `stub:${req.toAgentId}` }),
    replyToSession: async (req) => ({ delivered: true, targetSession: 'stub', inReplyTo: req.messageId }),
    memory: noMemory,
    recordOutbound: async () => {},
    now: () => 1000,
    ...ASKER_WHO_MAY_WRITE,
    ...over
  }
}

function deps(gw: MessageGateway): { deps: OpsDeps; recorded: unknown[] } {
  const recorded: unknown[] = []
  return {
    recorded,
    deps: makeDeps({
      gatewayFor: () => gw,
      recordOutbound: async (_c, channel, thread, text, ts) => void recorded.push({ channel, thread, text, ts }),
      now: () => 1000
    })
  }
}

// The unified `sendMessage` tool's MessageTarget post path (§3) — the former
// `sendPlatformMessage`. A `channel`-only target posts a visible IM through the gateway
// without waking an agent or addressing a human; the top-level result nests the post under
// `post`.
describe('executeTool: sendMessage (channel post)', () => {
  it('rejects every bridge tool after the owning turn is stopped', async () => {
    const gw = fakeGateway()
    const { deps: d } = deps(gw)
    d.canRun = () => false
    await expect(
      executeTool(ctx, 'sendMessage', { action: 'postMessage', channel: 'C_CURRENT', message: 'late' }, d)
    ).rejects.toThrow(/stopped/)
    expect(gw.postMessage).not.toHaveBeenCalled()
  })

  it('posts to the channel ROOT by default (omitted thread) and records the outbound message', async () => {
    const gw = fakeGateway()
    const { deps: d, recorded } = deps(gw)
    // A deliberate send with no `thread` posts top-level — "reply here" is the agent's normal
    // turn output, not this tool. So thread resolves to root (undefined), NOT the session thread.
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'postMessage', channel: 'C_CURRENT', message: 'hi' },
      d
    )) as Record<string, unknown>

    expect(gw.postMessage).toHaveBeenCalledWith('C_CURRENT', 'hi', undefined, authorIdentity)
    expect(res).toMatchObject({
      ok: true,
      post: { platform: 'slack', channel: 'C_CURRENT', thread: null, ts: 'ts-123' }
    })
    // The transcript row lands in the thread the post CREATED (its own ts), not the caller's —
    // that key is what a later reply to this post resolves back onto.
    expect(recorded).toEqual([{ channel: 'C_CURRENT', thread: 'ts-123', text: 'hi', ts: 'ts-123' }])
  })

  it('masks the agent’s secret values out of a post, as its replies are masked', async () => {
    const gw = fakeGateway()
    const { deps: d, recorded } = deps(gw)
    d.maskSecrets = (agentId, text) =>
      agentId === 'bot-a' ? text.replaceAll('s3cret-value', '[secret:API_KEY]') : text
    await executeTool(
      ctx,
      'sendMessage',
      { action: 'postMessage', channel: 'C_CURRENT', message: 'the key is s3cret-value' },
      d
    )

    expect(gw.postMessage).toHaveBeenCalledWith('C_CURRENT', 'the key is [secret:API_KEY]', undefined, authorIdentity)
    expect(recorded).toEqual([
      { channel: 'C_CURRENT', thread: 'ts-123', text: 'the key is [secret:API_KEY]', ts: 'ts-123' }
    ])
  })

  // The UPDATE form (send-message-routing-rework.md §2.4): `thread` names a conversation that
  // already exists and the post lands inside it, so an agent can act everywhere it can already
  // read — the status update for a request crossposted to several channels belongs in each of
  // those threads, not at each channel's root.
  describe('update in an existing thread', () => {
    /** A gateway whose thread reads answer for one real thread root in C_OTHER. */
    function gatewayWithThread(root = '900.1'): MessageGateway {
      return fakeGateway({
        getThreadReplies: vi.fn(async (_c, thread) =>
          thread === root
            ? [{ sender: 'U1', ts: root, text: 'root', isBot: false, chrome: false, attachments: [] }]
            : []
        )
      })
    }

    it('posts inside the named thread and records the row on it', async () => {
      const gw = gatewayWithThread()
      const { deps: d, recorded } = deps(gw)
      const res = (await executeTool(
        ctx,
        'sendMessage',
        { action: 'postMessage', channel: 'C_OTHER', thread: '900.1', message: 'shipped' },
        d
      )) as Record<string, unknown>

      // §2.4: routed by ingress like any other agent-authored message, so it arrives FINALIZED
      // and carrying THIS turn's hop — an update minted at depth 0 would let a cron-woken agent
      // re-arm a conversation on every tick.
      expect(gw.postMessage).toHaveBeenCalledWith('C_OTHER', 'shipped', '900.1', {
        agentAuthorId: 'bot-a',
        response: { responseId: expect.any(String), deliveryState: 'final', hopCount: 0, mentionedAgentIds: [] }
      })
      expect(res).toMatchObject({ post: { channel: 'C_OTHER', thread: '900.1', ts: 'ts-123' } })
      // Keyed on the thread it JOINED, which is where a reply to it canonicalizes.
      expect(recorded).toEqual([{ channel: 'C_OTHER', thread: '900.1', text: 'shipped', ts: 'ts-123' }])
    })

    it('joins the author to that thread with the posting session as origin', async () => {
      // The anchoring rule, and the reason the form is safe: without a session on the target
      // thread a human's reply there has no lineage back to the work that produced the update.
      const gw = gatewayWithThread()
      const spawn = vi.fn(async () => true)
      const { deps: d } = deps(gw)
      d.spawnChannelRootSession = spawn
      await executeTool(
        ctx,
        'sendMessage',
        { action: 'postMessage', channel: 'C_OTHER', thread: '900.1', message: 'shipped' },
        d
      )
      expect(spawn).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'bot-a',
          channel: 'C_OTHER',
          thread: '900.1',
          postTs: 'ts-123',
          originChannel: 'C_CURRENT',
          originThread: '111.1'
        })
      )
    })

    it('refuses the caller’s OWN thread and names the repair', async () => {
      // §2.1 still governs the current thread: the ordinary reply already reaches it, and a
      // second delivery path would compete with the one this turn is streaming.
      const gw = gatewayWithThread('111.1')
      const { deps: d } = deps(gw)
      await expect(
        executeTool(
          ctx,
          'sendMessage',
          { action: 'postMessage', channel: 'C_CURRENT', thread: '111.1', message: 'hi' },
          d
        )
      ).rejects.toThrow(/ordinary reply/)
      expect(gw.postMessage).not.toHaveBeenCalled()
    })

    it('judges the caller’s own thread by where this turn delivers, so a task in a room it holds may tell its origin', async () => {
      // auto-session-mode.md §6.8: the session is keyed on its origin thread while this turn answers in the room.
      const gw = gatewayWithThread('111.1')
      const { deps: d } = deps(gw)
      d.deliveryChannelNow = () => 'C_ROOM'
      d.deliveryThreadNow = () => 'C_ROOM'
      await executeTool(
        ctx,
        'sendMessage',
        { action: 'postMessage', channel: 'C_CURRENT', thread: '111.1', message: 'done' },
        d
      )
      expect(gw.postMessage).toHaveBeenCalledWith('C_CURRENT', 'done', '111.1', expect.anything())
      await expect(
        executeTool(
          ctx,
          'sendMessage',
          { action: 'postMessage', channel: 'C_ROOM', thread: 'C_ROOM', message: 'hi' },
          d
        )
      ).rejects.toThrow(/the thread this turn is delivering to/)
      expect(gw.postMessage).toHaveBeenCalledTimes(1)
    })

    it('refuses a thread id that is not a root, rather than posting at the root', async () => {
      // A reply's own id would post into the right thread but key a session no reply reaches.
      const gw = gatewayWithThread()
      const { deps: d } = deps(gw)
      await expect(
        executeTool(
          ctx,
          'sendMessage',
          { action: 'postMessage', channel: 'C_OTHER', thread: '900.7', message: 'hi' },
          d
        )
      ).rejects.toThrow(/not a thread root/)
      expect(gw.postMessage).not.toHaveBeenCalled()
    })

    it('refuses on a platform that cannot address an existing thread', async () => {
      // Fail-closed by absence: an unregistered platform must never quietly fall back to the
      // channel root, which loses the message where the caller was looking for it.
      const gw = gatewayWithThread()
      const d: OpsDeps = { ...deps(gw).deps, placeStore: sessionsOn('telegram') }
      const tgCtx: SessionContext = {
        ...ctx,
        integrations: [...ctx.integrations!, { id: 'int-tg', platform: 'telegram' }]
      }
      await expect(
        executeTool(
          tgCtx,
          'sendMessage',
          { action: 'postMessage', channel: 'C_OTHER', thread: '900.1', platform: 'telegram', message: 'hi' },
          d
        )
      ).rejects.toThrow(/cannot post inside an existing thread/)
      expect(gw.postMessage).not.toHaveBeenCalled()
    })
  })

  it('posts a cross-channel send at that channel’s root', async () => {
    const gw = fakeGateway()
    const { deps: d } = deps(gw)
    await executeTool(ctx, 'sendMessage', { action: 'postMessage', channel: 'C_OTHER', message: 'yo' }, d)
    expect(gw.postMessage).toHaveBeenCalledWith('C_OTHER', 'yo', undefined, authorIdentity)
  })

  // Explicit sources resolve inside the daemon before any file is published.
  describe('explicit attachment sources', () => {
    const uploadId = '3f1c2a4e-9b7d-4e21-8c3a-0d5e6f7a8b9c'
    const sources = [
      { source: 'workspace', path: 'outputs/report.pdf' },
      { source: 'upload', uploadId },
      { source: 'platform', platform: 'slack', integrationId: 'int-1', fileId: 'F_RECEIVED' }
    ]
    const file = { bytes: Buffer.from('report'), name: 'report.pdf', mimeType: 'application/pdf' }

    it('publishes ten mixed sources from a headless task and returns the provider root, even for a room session', async () => {
      const attachments = [
        ...sources,
        ...Array.from({ length: 7 }, (_, i) => ({ source: 'workspace', path: `outputs/report-${i}.pdf` }))
      ]
      const gw = fakeGateway({
        uploadFiles: vi.fn(async () => ({
          ok: true as const,
          messageId: '123.456',
          fileIds: attachments.map((_, i) => `F${i + 1}`)
        })),
        roomThread: async () => 'C_OTHER',
        getFileInfo: async () => ({ ...file, sourceUrl: 'https://files.slack.com/file', channels: ['C_CURRENT'] })
      })
      const recordOutbound = vi.fn()
      const d = makeDeps({
        gatewayFor: () => gw,
        recordOutbound,
        readWorkspaceFile: async () => ({ ok: true, ...file, sha256: 'digest' }),
        readUploadedFile: async () => file
      })
      const args = {
        action: 'postMessage',
        platform: 'slack',
        channel: 'C_OTHER',
        message: 'Report ready',
        attachments
      }
      const result = await executeTool(
        { ...ctx, platform: 'cron', channel: 'job', thread: 'job', integrationId: undefined },
        'sendMessage',
        args,
        d
      )
      expect(gw.uploadFiles).toHaveBeenCalledWith(
        'C_OTHER',
        attachments.map(() => expect.objectContaining({ name: 'report.pdf' })),
        'Report ready',
        undefined,
        authorIdentity
      )
      expect(gw.postMessage).not.toHaveBeenCalled()
      expect(result).toMatchObject({
        post: { thread: null },
        threadTarget: { channel: 'C_OTHER', thread: '123.456' },
        attachments: attachments.map((source, i) => ({ source, fileId: `F${i + 1}` }))
      })
      expect(recordOutbound.mock.calls[0]?.[6]).toMatchObject(attachments.map((source) => ({ source })))
      await expect(
        executeTool(ctx, 'sendMessage', { ...args, attachments: [...attachments, sources[0]] }, d)
      ).rejects.toThrow()
      expect(gw.uploadFiles).toHaveBeenCalledTimes(1)
    })

    it('validates every file before publishing and refuses unsupported batches', async () => {
      const uploadFiles = vi.fn(async () => ({ ok: true as const }))
      const d = makeDeps({
        gatewayFor: () => fakeGateway({ uploadFiles }),
        readWorkspaceFile: async () => ({ ok: true, ...file, sha256: 'digest' }),
        readUploadedFile: async () => undefined
      })
      const args = { action: 'postMessage', channel: 'C_OTHER', message: 'Files', attachments: sources.slice(0, 2) }
      await expect(executeTool(ctx, 'sendMessage', args, d)).rejects.toThrow(/unavailable in this session/)
      expect(uploadFiles).not.toHaveBeenCalled()
      await expect(
        executeTool(ctx, 'sendMessage', args, { ...d, gatewayFor: () => fakeGateway({ uploadFile: vi.fn() }) })
      ).rejects.toThrow(/cannot publish multiple files/)
      await expect(executeTool(ctx, 'sendMessage', { ...args, attachment: 'old.png' }, d)).rejects.toThrow(/not both/)
    })

    it('refuses an inaccessible provider file before downloading or publishing its bytes', async () => {
      const gw = fakeGateway({
        uploadFiles: vi.fn(),
        getFileInfo: async () => ({ ...file, sourceUrl: 'https://files.slack.com/file', channels: ['C_PRIVATE'] })
      })
      const d = makeDeps({
        gatewayFor: () => gw,
        placeSnapshot: (_integration, channel) => ({ isPrivate: channel === 'C_PRIVATE' }),
        readLookups: () => ({
          ...ASKER_WHO_MAY_WRITE.readLookups!('bot-a'),
          member: async (_integration, channel) => channel !== 'C_PRIVATE'
        })
      })
      await expect(
        executeTool(
          ctx,
          'sendMessage',
          {
            action: 'postMessage',
            channel: 'C_OTHER',
            message: 'File',
            attachments: [sources[2]]
          },
          d
        )
      ).rejects.toThrow(/cannot read that attachment/)
      expect(gw.downloadFile).not.toHaveBeenCalled()
      expect(gw.uploadFiles).not.toHaveBeenCalled()
    })

    it('retains the budget on unknown delivery and reports bookkeeping failure as a published result', async () => {
      const release = vi.fn()
      const uploadFiles = vi
        .fn<MessageGateway['uploadFiles'] & object>()
        .mockResolvedValue({ ok: false, reason: 'indeterminate' })
      const d = makeDeps({
        gatewayFor: () => fakeGateway({ uploadFiles }),
        readUploadedFile: async () => file,
        chargeShareBudget: () => ({ ok: true, release }),
        recordOutbound: async () => {
          throw new Error('store unavailable')
        }
      })
      const args = { action: 'postMessage', channel: 'C_OTHER', message: 'Files', attachments: [sources[1]] }
      await expect(executeTool(ctx, 'sendMessage', args, d)).rejects.toThrow(/MAY have been delivered. Do NOT retry/)
      expect(release).not.toHaveBeenCalled()
      uploadFiles.mockResolvedValue({ ok: true, messageId: '123.456' })
      await expect(executeTool(ctx, 'sendMessage', args, d)).resolves.toMatchObject({
        ok: true,
        notice: expect.stringContaining('Do not resend'),
        threadTarget: { thread: '123.456' }
      })
    })
  })

  describe('attachment forward', () => {
    const bytes = Buffer.from('PNGBYTES')
    const resolved = { bytes, name: 'shot.png', mimeType: 'image/png' }
    // A provider may publish successfully without returning its message ID.
    const anchorless = () => fakeGateway({ uploadFile: vi.fn(async () => ({ ok: true as const })) })
    const anchoring = () => fakeGateway({ uploadFile: vi.fn(async () => ({ ok: true as const, messageId: 'ts-999' })) })
    const resolves = () => ({
      resolveAttachment: vi.fn(async (_c: SessionContext, name: string) => (name === 'shot.png' ? resolved : undefined))
    })

    it('uploads the received bytes with `message` as the caption instead of posting text', async () => {
      const gw = anchorless()
      const { deps: d, recorded } = deps(gw)
      Object.assign(d, resolves())

      const res = (await executeTool(
        ctx,
        'sendMessage',
        { action: 'postMessage', channel: 'C_OTHER', attachment: 'shot.png', message: 'from telegram' },
        d
      )) as Record<string, unknown>

      expect(gw.uploadFile).toHaveBeenCalledWith('C_OTHER', resolved, 'from telegram', undefined, authorIdentity)
      expect(gw.postMessage).not.toHaveBeenCalled()
      // No anchor came back, so the send records under a synthetic id and seeds no
      // channel-root session — the path a gateway returning no id already took.
      expect(res).toMatchObject({ ok: true, post: { channel: 'C_OTHER', ts: 'local-1000' } })
      expect(recorded).toEqual([
        {
          channel: 'C_OTHER',
          thread: undefined,
          text: 'from telegram\n[attached: shot.png (image/png)]',
          ts: 'local-1000'
        }
      ])
    })

    it('anchors the forward like any other post when the platform answers with a message id', async () => {
      // Slack is the outlier here: Telegram, Discord and Feishu all return the message their
      // file send created, so a forward there threads and seeds exactly like a text post.
      const gw = anchoring()
      const { deps: d, recorded } = deps(gw)
      Object.assign(d, resolves())

      const res = (await executeTool(
        ctx,
        'sendMessage',
        { action: 'postMessage', channel: 'C_OTHER', attachment: 'shot.png', message: 'look' },
        d
      )) as Record<string, unknown>

      expect(res).toMatchObject({ ok: true, post: { channel: 'C_OTHER', ts: 'ts-999' } })
      expect(recorded).toEqual([
        { channel: 'C_OTHER', thread: 'ts-999', text: 'look\n[attached: shot.png (image/png)]', ts: 'ts-999' }
      ])
    })

    it('surfaces a partial send as a notice rather than as success or failure', async () => {
      // The file landed and the caption did not. Neither "sent" nor "nothing was sent" is
      // true, and only the agent can decide what to do about it inside this turn.
      const gw = fakeGateway({
        uploadFile: vi.fn(async () => ({ ok: true as const, messageId: 'ts-999', warning: 'its caption did not post' }))
      })
      const { deps: d } = deps(gw)
      Object.assign(d, resolves())
      const res = (await executeTool(
        ctx,
        'sendMessage',
        { action: 'postMessage', channel: 'C_OTHER', attachment: 'shot.png', message: 'look' },
        d
      )) as Record<string, unknown>
      expect(res).toMatchObject({ ok: true, notice: expect.stringContaining('its caption did not post') })
    })

    it('raises a refused share instead of reporting it as sent', async () => {
      // Nothing reached the conversation, so this must not read as a delivered message —
      // a silently dropped image is the one outcome the agent cannot detect on its own.
      const gw = fakeGateway({
        uploadFile: vi.fn(async () => ({ ok: false as const, reason: 'forbidden' as const }))
      })
      const { deps: d, recorded } = deps(gw)
      Object.assign(d, resolves())
      await expect(
        executeTool(
          ctx,
          'sendMessage',
          { action: 'postMessage', channel: 'C_OTHER', attachment: 'shot.png', message: 'hi' },
          d
        )
      ).rejects.toThrow(/file publication was refused \(forbidden\)/)
      expect(recorded).toEqual([])
    })

    it('refuses an unforwardable name without blaming the spelling or inviting a re-send', async () => {
      const gw = anchorless()
      const { deps: d } = deps(gw)
      Object.assign(d, resolves())
      await expect(
        executeTool(
          ctx,
          'sendMessage',
          { action: 'postMessage', channel: 'C_OTHER', attachment: 'nope.png', message: 'hi' },
          d
        )
      ).rejects.toThrow(/"nope.png" cannot be forwarded/)
      expect(gw.uploadFile).not.toHaveBeenCalled()
      expect(gw.postMessage).not.toHaveBeenCalled()
      // An agent read an earlier phrasing backwards and asked the user to re-send the picture
      // AS a document — the one move that cannot help. The refusal now forecloses it.
      await expect(
        executeTool(
          ctx,
          'sendMessage',
          { action: 'postMessage', channel: 'C_OTHER', attachment: 'nope.png', message: 'hi' },
          d
        )
      ).rejects.toThrow(/Do NOT ask anyone to re-send it/)
    })

    it('refuses a target platform with no upload port rather than sending the caption alone', async () => {
      const gw = fakeGateway()
      const { deps: d } = deps(gw)
      Object.assign(d, resolves())
      await expect(
        executeTool(
          ctx,
          'sendMessage',
          { action: 'postMessage', channel: 'C_OTHER', attachment: 'shot.png', message: 'hi' },
          d
        )
      ).rejects.toThrow(/cannot post files/)
      expect(gw.postMessage).not.toHaveBeenCalled()
    })
  })

  // shareFile (agent-authored-attachments.md §3): the produced-file share into the CURRENT
  // conversation — coordinate-less, fenced, budgeted, and never a session seed.
  describe('shareFile', () => {
    const image = {
      ok: true as const,
      bytes: Buffer.from('PNGBYTES'),
      name: 'chart.png',
      mimeType: 'image/png',
      sha256: 'a'.repeat(64)
    }
    const target = {
      ok: true as const,
      platform: 'slack',
      integrationId: 'int-1',
      channel: 'C_CURRENT',
      thread: '111.1',
      replyTo: 41
    }
    function shareDeps(over: Partial<OpsDeps> = {}) {
      const gw = fakeGateway({ uploadFile: vi.fn(async () => ({ ok: true as const, messageId: 'ts-42' })) })
      const shares: unknown[] = []
      const d = makeDeps({
        gatewayFor: () => gw,
        shareTarget: () => target,
        readWorkspaceFile: async (_c, path) => (path === 'out/chart.png' ? image : { ok: false, reason: 'not-found' }),
        chargeShareBudget: vi.fn(() => ({ ok: true as const, release: vi.fn() })),
        recordShare: async (_c, row) => {
          shares.push(row)
        },
        ...over
      })
      return { d, gw, shares }
    }

    it('keeps the posted bytes as the session’s snapshot, and a failed snapshot never fails the share', async () => {
      const snapshotSharedFile = vi.fn(async () => {
        throw new Error('bucket down')
      })
      const { d, gw, shares } = shareDeps({ snapshotSharedFile })
      const res = (await executeTool(ctx, 'shareFile', { path: 'out/chart.png' }, d)) as Record<string, unknown>
      expect(res).toMatchObject({ ok: true, post: { ts: 'ts-42' } })
      expect(gw.uploadFile).toHaveBeenCalledTimes(1)
      expect(snapshotSharedFile).toHaveBeenCalledWith(ctx, {
        name: 'chart.png',
        bytes: image.bytes,
        sha256: image.sha256
      })
      expect(shares).toHaveLength(1)

      const refused = fakeGateway({
        uploadFile: vi.fn(async () => ({ ok: false as const, reason: 'forbidden' as const }))
      })
      const failed = shareDeps({ gatewayFor: () => refused, snapshotSharedFile })
      await expect(executeTool(ctx, 'shareFile', { path: 'out/chart.png' }, failed.d)).rejects.toThrow(/may not post/)
      expect(snapshotSharedFile).toHaveBeenCalledTimes(1)
    })

    it('posts into the active turn’s own conversation with the trusted anchor and identity', async () => {
      const attribution = {
        botName: 'Scout',
        botUrl: 'https://console.example.test/agents/scout',
        runtime: 'Codex',
        model: 'model',
        sessionUrl: 'https://console.example.test/sessions/one'
      }
      const { d, gw, shares } = shareDeps({ sessionToolAttributionFor: async () => attribution })
      const res = (await executeTool(
        ctx,
        'shareFile',
        { path: 'out/chart.png', caption: 'revenue by week' },
        d
      )) as Record<string, unknown>

      expect(gw.uploadFile).toHaveBeenCalledWith(
        'C_CURRENT',
        { bytes: image.bytes, name: 'chart.png', mimeType: 'image/png' },
        'revenue by week',
        { thread: '111.1', replyTo: 41 },
        { ...authorIdentity, attribution }
      )
      expect(res).toMatchObject({
        ok: true,
        shared: { path: 'out/chart.png', mimeType: 'image/png', bytes: image.bytes.byteLength },
        post: { platform: 'slack', channel: 'C_CURRENT', ts: 'ts-42' }
      })
      // Provenance row: caption + the [shared: …] marker, with the bytes for console replay.
      expect(shares).toEqual([
        expect.objectContaining({
          ts: 'ts-42',
          text: expect.stringContaining('[shared: out/chart.png (image/png, 8 bytes, sha256:aaaaaaaaaaaaaaaa)]'),
          image: expect.objectContaining({ mimeType: 'image/png' })
        })
      ])
    })

    it('neutralizes mention syntax in the caption — it labels a file, it must not ping', async () => {
      const { d, gw } = shareDeps()
      await executeTool(
        ctx,
        'shareFile',
        { path: 'out/chart.png', caption: 'cc <@U1> @here @channel @all <at user_id="all">everyone</at>' },
        d
      )
      const caption = (gw.uploadFile as ReturnType<typeof vi.fn>).mock.calls[0]![2] as string
      expect(caption).not.toContain('<@U1>')
      expect(caption).not.toContain('@here')
      expect(caption).not.toContain('@channel')
      expect(caption).not.toContain('@all')
      expect(caption).not.toContain('<at ')
      expect(caption).toContain('U1')
    })

    it('reports a failed transcript record as a notice, never as a failed share', async () => {
      // The image is already in the conversation; a thrown error here would invite the
      // double-posting retry the outcome vocabulary exists to prevent.
      const { d } = shareDeps({
        recordShare: async () => {
          throw new Error('store closed')
        }
      })
      const res = (await executeTool(ctx, 'shareFile', { path: 'out/chart.png' }, d)) as Record<string, unknown>
      expect(res).toMatchObject({ ok: true, notice: expect.stringContaining('transcript') })
    })

    it('refuses a headless turn — no one reads its conversation', async () => {
      const { d, gw } = shareDeps({ shareTarget: () => ({ ok: false, reason: 'headless' }) })
      await expect(executeTool(ctx, 'shareFile', { path: 'out/chart.png' }, d)).rejects.toThrow(
        /no conversation anyone reads/
      )
      expect(gw.uploadFile).not.toHaveBeenCalled()
    })

    it("shares a delegated task's file onto its page, never through the platform", async () => {
      const receipt = { type: 'agentconnect.image', postId: 'p-1', published: true }
      const publish = vi.fn(async () => receipt)
      const svg = {
        ok: true as const,
        bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
        sha256: 'c'.repeat(64)
      }
      const { d, gw } = shareDeps({
        shareTarget: () => ({ ok: true, surface: 'page' }),
        webchatImagePublisherFor: () => publish as never,
        readWorkspaceSharedFile: async () => svg
      })
      expect(await executeTool(ctx, 'shareFile', { path: 'out/d.svg' }, d)).toEqual(receipt)
      expect(publish).toHaveBeenCalledWith({ path: 'out/d.svg', bytes: svg.bytes, sha256: svg.sha256 })
      expect(gw.uploadFile).not.toHaveBeenCalled()

      const unpublishable = shareDeps({ shareTarget: () => ({ ok: true, surface: 'page' }) })
      await expect(executeTool(ctx, 'shareFile', { path: 'out/chart.png' }, unpublishable.d)).rejects.toThrow(
        /not available/
      )
      expect(unpublishable.gw.uploadFile).not.toHaveBeenCalled()
    })

    it('refuses a postless A2A child, whose live gateway would otherwise pass the port probe', async () => {
      const { d } = shareDeps({ shareTarget: () => ({ ok: false, reason: 'no-conversation' }) })
      await expect(executeTool(ctx, 'shareFile', { path: 'out/chart.png' }, d)).rejects.toThrow(
        /no platform conversation/
      )
    })

    it('refuses before any file I/O when the platform cannot host files', async () => {
      const reads = vi.fn(async () => image)
      const { d } = shareDeps({ gatewayFor: () => fakeGateway(), readWorkspaceFile: reads })
      await expect(executeTool(ctx, 'shareFile', { path: 'out/chart.png' }, d)).rejects.toThrow(/cannot host files/)
      expect(reads).not.toHaveBeenCalled()
    })

    it('refuses over the per-turn budget and never uploads', async () => {
      const { d, gw } = shareDeps({ chargeShareBudget: () => ({ ok: false }) })
      await expect(executeTool(ctx, 'shareFile', { path: 'out/chart.png' }, d)).rejects.toThrow(/upload budget/)
      expect(gw.uploadFile).not.toHaveBeenCalled()
    })

    it('releases the budget charge when the upload is refused, and names the reason', async () => {
      const release = vi.fn()
      const { d } = shareDeps({
        gatewayFor: () =>
          fakeGateway({ uploadFile: vi.fn(async () => ({ ok: false as const, reason: 'missing_scope' as const })) }),
        chargeShareBudget: () => ({ ok: true, release })
      })
      await expect(executeTool(ctx, 'shareFile', { path: 'out/chart.png' }, d)).rejects.toThrow(
        /file-upload permission/
      )
      expect(release).toHaveBeenCalledOnce()
    })

    it('says MAY-have-landed on an indeterminate outcome, and forbids the retry', async () => {
      const { d, shares } = shareDeps({
        gatewayFor: () =>
          fakeGateway({ uploadFile: vi.fn(async () => ({ ok: false as const, reason: 'indeterminate' as const })) })
      })
      await expect(executeTool(ctx, 'shareFile', { path: 'out/chart.png' }, d)).rejects.toThrow(/do NOT retry/)
      expect(shares).toEqual([])
    })

    it('refuses an over-long caption up front, before anything is read or sent', async () => {
      const reads = vi.fn(async () => image)
      const { d } = shareDeps({ readWorkspaceFile: reads })
      await expect(
        executeTool(ctx, 'shareFile', { path: 'out/chart.png', caption: 'x'.repeat(1001) }, d)
      ).rejects.toThrow(/1000 characters/)
      expect(reads).not.toHaveBeenCalled()
    })

    it('surfaces a partial send (caption lost after the file) as a notice on success', async () => {
      const { d } = shareDeps({
        gatewayFor: () =>
          fakeGateway({
            uploadFile: vi.fn(async () => ({ ok: true as const, warning: 'part of its caption did not post' }))
          })
      })
      const res = (await executeTool(ctx, 'shareFile', { path: 'out/chart.png', caption: 'hi' }, d)) as Record<
        string,
        unknown
      >
      expect(res).toMatchObject({ ok: true, notice: expect.stringContaining('part of its caption') })
      // No message id came back (Slack), so the transcript ts is synthesized like sendMessage's.
      expect(res).toMatchObject({ post: expect.objectContaining({ ts: 'local-1000' }) })
    })

    // agent-authored-attachments.md §4: a document posts under its own name; the platform decides whether it can host it.
    it('shares a document by its path name and records a marker-only row — no image bytes to replay', async () => {
      const pdf = {
        ok: true as const,
        bytes: Buffer.from('%PDF-1.4'),
        name: 'report.pdf',
        mimeType: 'application/pdf',
        sha256: 'd'.repeat(64)
      }
      const { d, gw, shares } = shareDeps({ readWorkspaceFile: async () => pdf })
      const res = (await executeTool(ctx, 'shareFile', { path: 'outputs/report.pdf', caption: 'Q3' }, d)) as Record<
        string,
        unknown
      >
      expect(gw.uploadFile).toHaveBeenCalledWith(
        'C_CURRENT',
        { bytes: pdf.bytes, name: 'report.pdf', mimeType: 'application/pdf' },
        'Q3',
        expect.anything(),
        expect.anything()
      )
      expect(res).toMatchObject({ ok: true, shared: { mimeType: 'application/pdf', bytes: 8 } })
      expect(shares[0]).toMatchObject({
        text: 'Q3\n[shared: outputs/report.pdf (application/pdf, 8 bytes, sha256:dddddddddddddddd)]'
      })
    })

    it('names the platform when it can host only images, and releases the budget', async () => {
      const release = vi.fn()
      const { d } = shareDeps({
        chargeShareBudget: () => ({ ok: true, release }),
        gatewayFor: () =>
          fakeGateway({ uploadFile: vi.fn(async () => ({ ok: false as const, reason: 'unsupported_type' as const })) })
      })
      await expect(executeTool(ctx, 'shareFile', { path: 'out/chart.png' }, d)).rejects.toThrow(/host only images/)
      expect(release).toHaveBeenCalled()
    })

    it('refuses an empty file by name', async () => {
      const { d, gw } = shareDeps({ readWorkspaceFile: async () => ({ ok: false, reason: 'empty' }) })
      await expect(executeTool(ctx, 'shareFile', { path: 'out/empty.csv' }, d)).rejects.toThrow(/is empty/)
      expect(gw.uploadFile).not.toHaveBeenCalled()
    })

    // webchat-generated-images.md §4: a console-owned turn publishes a card, never an IM upload.
    describe('webchat publication', () => {
      const receipt = {
        type: 'agentconnect.image' as const,
        version: 1 as const,
        postId: '00000000-0000-4000-8000-000000000001',
        published: true as const,
        original: { kind: 'inline' as const }
      }
      const shared = {
        ok: true as const,
        bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
        sha256: 'b'.repeat(64)
      }

      it('publishes a document as a chip row through the file publisher, under the per-file cap', async () => {
        const fileReceipt = {
          type: 'agentconnect.file' as const,
          version: 1 as const,
          postId: '00000000-0000-4000-8000-000000000002',
          published: true as const,
          original: { kind: 'workspace' as const }
        }
        const publishImage = vi.fn(async () => receipt)
        const order: string[] = []
        const publishFile = vi.fn(async () => {
          order.push('publish')
          return fileReceipt
        })
        const snapshotSharedFile = vi.fn(async () => void order.push('snapshot'))
        const csv = { ok: true as const, bytes: Buffer.from('a,b\n1,2\n'), sha256: 'e'.repeat(64) }
        const { d, gw } = shareDeps({
          webchatImagePublisherFor: () => publishImage,
          webchatFilePublisherFor: () => publishFile,
          readWorkspaceSharedFile: async () => csv,
          consoleDocumentCap: () => 1024,
          snapshotSharedFile
        })
        const res = await executeTool(ctx, 'shareFile', { path: 'data/rows.csv', caption: 'rows' }, d)
        expect(publishFile).toHaveBeenCalledWith({
          path: 'data/rows.csv',
          caption: 'rows',
          name: 'rows.csv',
          mimeType: 'text/csv',
          bytes: 8,
          sha256: csv.sha256
        })
        expect(res).toEqual(fileReceipt)
        expect(publishImage).not.toHaveBeenCalled()
        expect(gw.uploadFile).not.toHaveBeenCalled()
        // The session keeps the published bytes before the chip appears, so a later rewrite cannot lose them.
        expect(snapshotSharedFile).toHaveBeenCalledWith(ctx, { name: 'rows.csv', bytes: csv.bytes, sha256: csv.sha256 })
        expect(order).toEqual(['snapshot', 'publish'])

        const capped = shareDeps({
          webchatImagePublisherFor: () => publishImage,
          webchatFilePublisherFor: () => publishFile,
          readWorkspaceSharedFile: async () => csv,
          consoleDocumentCap: () => 4,
          snapshotSharedFile
        })
        await expect(executeTool(ctx, 'shareFile', { path: 'data/rows.csv' }, capped.d)).rejects.toThrow(
          /over the per-file limit \(8 bytes > 4-byte console download cap\)/
        )
        expect(publishFile).toHaveBeenCalledTimes(1)
        expect(snapshotSharedFile).toHaveBeenCalledTimes(1)
      })

      it('hands the fenced bytes to the publisher and returns only its receipt', async () => {
        const publish = vi.fn(async () => receipt)
        const { d, gw } = shareDeps({
          webchatImagePublisherFor: () => publish,
          readWorkspaceSharedFile: async (_c, path) =>
            path === 'out/d.svg' ? shared : { ok: false, reason: 'not-found' }
        })
        const res = await executeTool(ctx, 'shareFile', { path: 'out/d.svg', caption: 'see <@U1>' }, d)
        expect(publish).toHaveBeenCalledWith({
          path: 'out/d.svg',
          caption: 'see <​@U1>',
          bytes: shared.bytes,
          sha256: shared.sha256
        })
        expect(res).toEqual(receipt)
        expect(gw.uploadFile).not.toHaveBeenCalled()
      })

      it('refuses on a console that cannot show cards, before reading anything', async () => {
        const read = vi.fn()
        const { d } = shareDeps({ webchatImagePublisherFor: () => 'unsupported', readWorkspaceSharedFile: read })
        await expect(executeTool(ctx, 'shareFile', { path: 'out/d.svg' }, d)).rejects.toThrow(/relay needs an update/)
        expect(read).not.toHaveBeenCalled()
      })

      it('names a read refusal and publishes nothing', async () => {
        const publish = vi.fn(async () => receipt)
        const { d } = shareDeps({
          webchatImagePublisherFor: () => publish,
          readWorkspaceSharedFile: async () => ({ ok: false, reason: 'escape' })
        })
        await expect(executeTool(ctx, 'shareFile', { path: '../x.png' }, d)).rejects.toThrow(
          /neither a workspace-relative path nor a `files:` name/
        )
        expect(publish).not.toHaveBeenCalled()
      })

      it('refuses a path a share marker could not carry', async () => {
        const publish = vi.fn(async () => receipt)
        const { d } = shareDeps({ webchatImagePublisherFor: () => publish, readWorkspaceSharedFile: vi.fn() })
        await expect(executeTool(ctx, 'shareFile', { path: 'a\nb.png' }, d)).rejects.toThrow(/workspace-relative/)
        expect(publish).not.toHaveBeenCalled()
      })

      it('bounds shares per turn and releases a reservation that did not publish', async () => {
        const publish = vi.fn(async () => receipt)
        const limited = shareDeps({
          webchatImagePublisherFor: () => publish,
          readWorkspaceSharedFile: vi.fn(),
          reserveWebchatShare: () => ({ ok: false, reason: 'turn' })
        })
        await expect(executeTool(ctx, 'shareFile', { path: 'out/d.svg' }, limited.d)).rejects.toThrow(/share limit/)
        const done = vi.fn()
        const failing = shareDeps({
          webchatImagePublisherFor: () => publish,
          readWorkspaceSharedFile: async () => ({ ok: false, reason: 'not-found' }),
          reserveWebchatShare: () => ({ ok: true, done })
        })
        await expect(executeTool(ctx, 'shareFile', { path: 'out/d.svg' }, failing.d)).rejects.toThrow(/no file/)
        expect(done).toHaveBeenCalledWith(false)
      })

      it('keeps the IM path for a turn with no console publisher', async () => {
        const { d, gw } = shareDeps({ webchatImagePublisherFor: () => undefined })
        await executeTool(ctx, 'shareFile', { path: 'out/chart.png' }, d)
        expect(gw.uploadFile).toHaveBeenCalled()
      })
    })
  })

  describe('root post: one canonical thread key for every consumer', () => {
    // A post whose key differs from what the next inbound reply resolves to opens a session that
    // reply can never reach. threadKeyForPost is the ONE place a post becomes a thread segment,
    // and it has to follow each platform's conversation model — Telegram groups thread off the
    // root message (`tg:<id>`), Discord conversations ARE the channel, and a DM is one continuous
    // conversation that a post joins rather than forks.
    const withIntegration = (platform: string, id: string): SessionContext => ({
      ...ctx,
      integrations: [...ctx.integrations!, { id, platform }]
    })
    const tgCtx = withIntegration('telegram', 'int-tg')
    const tgDeps = (over: Partial<OpsDeps> = {}, gw: Partial<MessageGateway> = {}) => {
      const spawns: Record<string, unknown>[] = []
      const recorded: Record<string, unknown>[] = []
      const wakes: MessageAgentReq[] = []
      const d = makeDeps({
        gatewayFor: () => fakeGateway({ postMessage: vi.fn(async () => '172'), ...gw }),
        recordOutbound: async (_c, channel, thread, text, ts) => void recorded.push({ channel, thread, text, ts }),
        spawnChannelRootSession: (req) => {
          spawns.push(req)
          return true
        },
        messageAgent: async (req) => {
          wakes.push(req)
          return { delivered: true, targetSession: 'stub' }
        },
        now: () => 1000,
        ...over
      })
      return { d, spawns, recorded, wakes }
    }

    it('keys the spawned session and its transcript row alike', async () => {
      const { d, spawns, recorded } = tgDeps()
      await executeTool(
        tgCtx,
        'sendMessage',
        { action: 'postMessage', platform: 'telegram', channel: '-100123', message: 'hi' },
        d
      )
      // The session key is canonical; the RAW ts travels beside it for the transcript row, which
      // must stay a real, comparable platform ts.
      expect(spawns[0]).toMatchObject({ thread: 'tg:172', postTs: '172' })
      expect(recorded[0]).toMatchObject({ thread: 'tg:172', ts: '172' })
    })

    it('records a root post into a conversation keyed as one session there, and seeds no second session', async () => {
      // A Slack code channel is one session on the channel, so the post belongs to it, as a reply there does.
      const { d, spawns, recorded } = tgDeps({}, { roomThread: async (channel) => channel })
      await executeTool(
        tgCtx,
        'sendMessage',
        { action: 'postMessage', platform: 'telegram', channel: '-100123', message: 'hi' },
        d
      )
      expect(recorded[0]).toMatchObject({ channel: '-100123', thread: '-100123', ts: '172' })
      expect(spawns).toEqual([])
    })

    it('anchors a peer wake to that same key', async () => {
      // #295 canonicalized only the spawn and left this path on the raw ts, so ONE post yielded
      // two different session keys. A peer wake always posts on the caller's own platform, so
      // this is the Telegram-session case.
      const tgSession: SessionContext = {
        ...ctx,
        platform: 'telegram',
        integrationId: 'int-tg',
        channel: '-100123',
        thread: 'tg:100',
        integrations: [{ id: 'int-tg', platform: 'telegram' }]
      }
      const { d, wakes } = tgDeps()
      await executeTool(
        tgSession,
        'sendMessage',
        { action: 'callAgent', toAgent: 'peer-1', channel: '-100123', message: 'hi' },
        d
      )
      expect(wakes[0]).toMatchObject({ thread: 'tg:172', transcriptTs: '172' })
    })

    it('keys a non-Telegram root post by the platform’s own conversation model', async () => {
      // Slack's ts already IS the thread segment, so the post opens a session on itself.
      const slack = tgDeps({ gatewayFor: () => fakeGateway() })
      await executeTool(ctx, 'sendMessage', { action: 'postMessage', channel: 'C_X', message: 'hi' }, slack.d)
      expect(slack.spawns[0]).toMatchObject({ thread: 'ts-123', postTs: 'ts-123' })
    })

    it('keys a Discord guild root post by its message id', async () => {
      // A native Discord thread opened from this post receives the same id as its
      // starter message, so later in-thread replies meet this initialized session.
      const createThread = vi.fn(async () => '900')
      const discord = tgDeps({}, { postMessage: vi.fn(async () => '900'), createThread })
      await executeTool(
        withIntegration('discord', 'int-dc'),
        'sendMessage',
        { action: 'postMessage', platform: 'discord', channel: 'C42', message: 'hi' },
        discord.d
      )
      expect(discord.spawns[0]).toMatchObject({ thread: '900', postTs: '900' })
      expect(discord.recorded[0]).toMatchObject({ thread: '900', ts: '900' })
      expect(createThread).toHaveBeenCalledWith('C42', '900', 'hi')
    })

    it('keys a Google Chat post by the thread it landed in, and a Google Chat DM by its Space', async () => {
      // Inbound keys a Space reply by `spaces/S/threads/T` and a DM by `spaces/S`; the message name is only the message id.
      const posted = 'spaces/S/messages/T.M'
      const gchat = withIntegration('googlechat', 'int-gc')
      const space = tgDeps(
        {},
        {
          postMessage: vi.fn(async () => posted),
          threadOfPost: (id: string) => (id === posted ? 'spaces/S/threads/T' : undefined),
          getChannelInfo: vi.fn(async (id: string) => ({ id, isIm: false }))
        }
      )
      await executeTool(
        gchat,
        'sendMessage',
        { action: 'postMessage', platform: 'googlechat', channel: 'spaces/S', message: 'hi' },
        space.d
      )
      expect(space.spawns[0]).toMatchObject({ thread: 'spaces/S/threads/T', postTs: posted })
      expect(space.recorded[0]).toMatchObject({ thread: 'spaces/S/threads/T', ts: posted })

      const dm = tgDeps(
        {},
        {
          postMessage: vi.fn(async () => 'spaces/D/messages/T.M'),
          threadOfPost: () => 'spaces/D/threads/T',
          getChannelInfo: vi.fn(async (id: string) => ({ id, isIm: true }))
        }
      )
      await executeTool(
        gchat,
        'sendMessage',
        { action: 'postMessage', platform: 'googlechat', channel: 'spaces/D', message: 'hi' },
        dm.d
      )
      expect(dm.spawns[0]).toMatchObject({ thread: 'spaces/D', postTs: 'spaces/D/messages/T.M' })
    })

    it('does not initialize a Discord root session when its native thread cannot be created', async () => {
      const discord = tgDeps({}, { postMessage: vi.fn(async () => '900'), createThread: vi.fn(async () => undefined) })
      await expect(
        executeTool(
          withIntegration('discord', 'int-dc'),
          'sendMessage',
          { action: 'postMessage', platform: 'discord', channel: 'C42', message: 'hi' },
          discord.d
        )
      ).rejects.toThrow(/required thread could not be created/)
      expect(discord.spawns).toHaveLength(0)
      expect(discord.recorded[0]).toMatchObject({ thread: '900', ts: '900' })
    })

    it('joins a DM instead of forking it, on each platform that keeps DMs continuous', async () => {
      // A DM is one stream: Telegram keys it `dm`, Feishu keys it by the chat. Only the platform
      // knows which chats those are, so ops asks — and asks only where the answer changes the key.
      const asDm = { getChannelInfo: vi.fn(async (id: string) => ({ id, isIm: true })) }
      const tgDm = tgDeps({}, asDm)
      await executeTool(
        tgCtx,
        'sendMessage',
        { action: 'postMessage', platform: 'telegram', channel: '555', message: 'hi' },
        tgDm.d
      )
      expect(tgDm.spawns[0]).toMatchObject({ thread: 'dm', postTs: '172' })

      const feishuDm = tgDeps({}, asDm)
      await executeTool(
        withIntegration('feishu', 'int-fs'),
        'sendMessage',
        { action: 'postMessage', platform: 'feishu', channel: 'oc_42', message: 'hi' },
        feishuDm.d
      )
      expect(feishuDm.spawns[0]).toMatchObject({ thread: 'oc_42', postTs: '172' })

      const createThread = vi.fn(async () => '900')
      const discordDm = tgDeps({}, { ...asDm, postMessage: vi.fn(async () => '900'), createThread })
      await executeTool(
        withIntegration('discord', 'int-dc'),
        'sendMessage',
        { action: 'postMessage', platform: 'discord', channel: 'D42', message: 'hi' },
        discordDm.d
      )
      expect(discordDm.spawns[0]).toMatchObject({ thread: 'D42', postTs: '900' })
      expect(createThread).not.toHaveBeenCalled()

      // A Feishu GROUP threads off the message, like Slack.
      const feishuGroup = tgDeps()
      await executeTool(
        withIntegration('feishu', 'int-fs'),
        'sendMessage',
        { action: 'postMessage', platform: 'feishu', channel: 'oc_43', message: 'hi' },
        feishuGroup.d
      )
      expect(feishuGroup.spawns[0]).toMatchObject({ thread: '172', postTs: '172' })
    })

    it('does not interrogate the platform where the answer cannot change the key', async () => {
      // Slack and Discord key the same way for DMs and channels, so no send pays for a lookup it does not need; the one here is the write rule describing another conversation.
      const getChannelInfo = vi.fn(async (id: string) => ({ id }))
      const slack = tgDeps({}, { getChannelInfo })
      await executeTool(ctx, 'sendMessage', { action: 'postMessage', channel: 'C_X', message: 'hi' }, slack.d)
      expect(getChannelInfo).toHaveBeenCalledTimes(1)
    })

    it('falls back to a non-DM key when the platform lookup fails', async () => {
      // The post already happened; a failed classification must not fail the call.
      const flaky = tgDeps({}, { getChannelInfo: vi.fn(async () => Promise.reject(new Error('rate limited'))) })
      await executeTool(
        tgCtx,
        'sendMessage',
        { action: 'postMessage', platform: 'telegram', channel: '555', message: 'hi' },
        flaky.d
      )
      expect(flaky.spawns[0]).toMatchObject({ thread: 'tg:172', postTs: '172' })
    })
  })

  describe('root-post notice: the post forked a conversation this agent is already in', () => {
    // The spawn is what the notice describes, so it only speaks where a daemon actually seeds
    // the session (the chat CLI passes no spawn callback and gets no notice).
    const rootPostDeps = (over: Partial<OpsDeps> = {}) =>
      makeDeps({ gatewayFor: () => fakeGateway(), spawnChannelRootSession: () => true, now: () => 1000, ...over })
    const send = (d: OpsDeps, to: Record<string, unknown>, from: SessionContext = ctx) =>
      executeTool(from, 'sendMessage', { action: 'postMessage', ...to, message: 'the answer' }, d) as Promise<{
        notice?: string
      }>

    // Which conversation a post landed on is the daemon's verdict (it owns transport-scope identity and the message records); ops only formats it.
    const parentRelation = { kind: 'source', messageId: 'msg-owed' } as const
    const dualCtx: SessionContext = {
      ...ctx,
      integrations: [...ctx.integrations!, { id: 'int-tg', platform: 'telegram' }]
    }

    it('names the message to answer when the post lands on the conversation of the session that sent it', async () => {
      const d = rootPostDeps({ rootPostRelation: async () => parentRelation })
      const res = await send(d, { platform: 'telegram', channel: '-100123' }, dualCtx)
      // The claim is about what a ROOT post does — a separate context, not an answer. The seed
      // itself is dispatched fire-and-forget, so the notice never states a session as fact.
      expect(res.notice).toContain('starts a separate context there instead of answering')
      expect(res.notice).not.toMatch(/opened a (NEW )?session/)
      expect(res.notice).toContain('{"action":"replyToSession","messageId":"msg-owed","message":"..."}')
    })

    it('points a post into its own conversation back at the turn’s ordinary reply', async () => {
      const d = rootPostDeps({ rootPostRelation: async () => ({ kind: 'self' }) })
      const res = await send(d, { channel: 'C_CURRENT' })
      expect(res.notice).toContain('Your ordinary reply for this turn already reaches this conversation')
    })

    it('passes the target coords the daemon needs to judge conversation identity', async () => {
      const seen: Record<string, unknown>[] = []
      const d = rootPostDeps({
        rootPostRelation: async (req) => {
          seen.push(req)
          return undefined
        }
      })
      await send(d, { platform: 'telegram', channel: '-100123' }, dualCtx)
      // Including the integration — the daemon resolves it to a transport scope, without which
      // two bots' identical channel ids would read as the same conversation — and the post's own
      // thread key, without which it cannot tell a fork from a message that simply landed.
      expect(seen[0]).toMatchObject({
        callerAgentId: 'bot-a',
        platform: 'slack',
        callerChannel: 'C_CURRENT',
        callerThread: '111.1',
        targetPlatform: 'telegram',
        targetChannel: '-100123',
        targetThread: 'ts-123',
        targetIntegrationId: 'int-tg'
      })
    })

    it('stays quiet for an unrelated destination', async () => {
      const unrelated = rootPostDeps({ rootPostRelation: async () => undefined })
      expect((await send(unrelated, { channel: 'C_OTHER' })).notice).toBeUndefined()
    })

    it('says nothing when no session was actually seeded', async () => {
      // No daemon at all (chat CLI).
      const noSpawn = makeDeps({
        gatewayFor: () => fakeGateway(),
        rootPostRelation: async () => parentRelation,
        now: () => 1000
      })
      expect((await send(noSpawn, { platform: 'telegram', channel: '-100123' }, dualCtx)).notice).toBeUndefined()
      // A platform that returned no ts leaves nothing to key a session on, so nothing forked.
      const noTs = rootPostDeps({
        gatewayFor: () => fakeGateway({ postMessage: vi.fn(async () => undefined) }),
        rootPostRelation: async () => parentRelation
      })
      expect((await send(noTs, { platform: 'telegram', channel: '-100123' }, dualCtx)).notice).toBeUndefined()
      // The daemon DECLINED the seed (agent-call hop limit): the post happened, but claiming a
      // session opened would be false.
      const declined = rootPostDeps({
        spawnChannelRootSession: () => false,
        rootPostRelation: async () => parentRelation
      })
      expect((await send(declined, { platform: 'telegram', channel: '-100123' }, dualCtx)).notice).toBeUndefined()
    })
  })

  it('synthesizes a ts when the platform returns none', async () => {
    const gw = fakeGateway({ postMessage: vi.fn(async () => undefined) })
    const { deps: d } = deps(gw)
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'postMessage', channel: 'C_CURRENT', message: 'hi' },
      d
    )) as {
      post: { ts: string }
    }
    expect(res.post.ts).toBe('local-1000')
  })

  it('rejects a missing message argument', async () => {
    const { deps: d } = deps(fakeGateway())
    await expect(executeTool(ctx, 'sendMessage', { action: 'postMessage', channel: 'C_CURRENT' }, d)).rejects.toThrow(
      /message/
    )
  })

  it('rejects a platform the agent has no integration for', async () => {
    const { deps: d } = deps(fakeGateway())
    await expect(
      executeTool(ctx, 'sendMessage', { action: 'postMessage', platform: 'discord', channel: 'D1', message: 'hi' }, d)
    ).rejects.toThrow(/no discord integration/)
  })

  it('posts cross-platform to another of the agent’s integrations (Slack session → Telegram)', async () => {
    const gw = fakeGateway()
    const { deps: d, recorded } = deps(gw)
    // A Slack-triggered session whose agent also has a Telegram bot.
    const dual = { ...ctx, integrations: [...ctx.integrations!, { id: 'int-tg', platform: 'telegram' }] }
    const res = (await executeTool(
      dual,
      'sendMessage',
      { action: 'postMessage', platform: 'telegram', channel: '-100123', message: 'hi' },
      d
    )) as { post: Record<string, unknown> }
    expect(gw.postMessage).toHaveBeenCalledWith('-100123', 'hi', undefined, authorIdentity)
    expect(res.post).toMatchObject({ platform: 'telegram', integrationId: 'int-tg', channel: '-100123' })
    // Pre-fix this row carried the CALLER's Slack thread under a Telegram channel — coords that
    // belong to no session, and a trap for the reply-owner lookup. It now keys the post's own.
    expect(recorded).toEqual([{ channel: '-100123', thread: 'ts-123', text: 'hi', ts: 'ts-123' }])
  })

  it('rejects a platform-only target with repairable examples and no side effect', async () => {
    const gw = fakeGateway()
    const { deps: d } = deps(gw)
    const dual = { ...ctx, integrations: [...ctx.integrations!, { id: 'int-tg', platform: 'telegram' }] }
    await expect(
      executeTool(dual, 'sendMessage', { action: 'postMessage', platform: 'telegram', message: 'hi' }, d)
    ).rejects.toThrow(/action `postMessage` requires `toUser` or `channel`.*getToolGuide/)
    expect(gw.postMessage).not.toHaveBeenCalled()
  })

  it('defaults an omitted integrationId to the current session integration, not the first candidate', async () => {
    const gw = fakeGateway()
    const { deps: d } = deps(gw)
    // Two Slack bots; the session was delivered by the SECOND one (int-b, not first).
    const multi = {
      ...ctx,
      integrationId: 'int-b',
      integrations: [
        { id: 'int-a', platform: 'slack' },
        { id: 'int-b', platform: 'slack' }
      ]
    }
    // A same-platform send must resolve through int-b (the session's bot), not int-a (the
    // first candidate). Thread defaults to root (undefined) for a deliberate send.
    const res = (await executeTool(
      multi,
      'sendMessage',
      { action: 'postMessage', channel: 'C_CURRENT', message: 'hi' },
      d
    )) as {
      post: Record<string, unknown>
    }
    expect(gw.postMessage).toHaveBeenCalledWith('C_CURRENT', 'hi', undefined, authorIdentity)
    expect(res.post).toMatchObject({ integrationId: 'int-b', channel: 'C_CURRENT' })
  })

  it('stamps the agent’s own identity (from the session, not tool input) onto the send', async () => {
    const gw = fakeGateway()
    const { deps: d } = deps(gw)
    const withIdentity = { ...ctx, agentName: 'Bot A', iconUrl: 'https://x/y.png' }
    await executeTool(withIdentity, 'sendMessage', { action: 'postMessage', channel: 'C_CURRENT', message: 'hi' }, d)
    expect(gw.postMessage).toHaveBeenCalledWith('C_CURRENT', 'hi', undefined, {
      username: 'Bot A',
      icon_url: 'https://x/y.png',
      agentAuthorId: 'bot-a'
    })
  })

  it('stamps the stable author id when the session has no visual identity', async () => {
    const gw = fakeGateway()
    const { deps: d } = deps(gw)
    await executeTool(ctx, 'sendMessage', { action: 'postMessage', channel: 'C_CURRENT', message: 'hi' }, d)
    expect(gw.postMessage).toHaveBeenCalledWith('C_CURRENT', 'hi', undefined, authorIdentity)
  })

  it('toUser alone sends a Slack DM without changing the message body', async () => {
    const gw = fakeGateway()
    const { deps: d, recorded } = deps(gw)
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'postMessage', toUser: 'U9', message: 'ping' },
      d
    )) as {
      post: Record<string, unknown>
    }
    expect(gw.openDirectMessage).toHaveBeenCalledWith('U9')
    expect(gw.postMessage).toHaveBeenCalledWith('D-U9', 'ping', undefined, authorIdentity)
    expect(recorded).toEqual([{ channel: 'D-U9', thread: 'ts-123', text: 'ping', ts: 'ts-123' }])
    expect(res.post).toMatchObject({ platform: 'slack', channel: 'D-U9', thread: null, ts: 'ts-123' })
  })

  it('rejects toUser off Slack before posting', async () => {
    const gw = fakeGateway()
    const { deps: d } = deps(gw)
    // `toUser` needs the Layer-1 openDirectMessage read port, which only Slack
    // declares — on another platform it throws (nothing posted). The error still
    // NAMES the capable platform, which is the whole reason the declaration
    // carries a label instead of core carrying the literal.
    const dual = { ...ctx, integrations: [...ctx.integrations!, { id: 'int-tg', platform: 'telegram' }] }
    await expect(
      executeTool(dual, 'sendMessage', { action: 'postMessage', toUser: '42', platform: 'telegram', message: 'x' }, d)
    ).rejects.toThrow(
      'sendMessage: toUser is only supported on Slack or DingTalk or WeCom or Microsoft Teams or Mattermost (not telegram) yet'
    )
    expect(gw.postMessage).not.toHaveBeenCalled()
  })

  it('rejects the toUser CHANNEL form off Slack too — the whole mode rides the port', async () => {
    // Not just the DM form: the channel-root form renders `<@id>` mentions, which
    // is the same platform's syntax. Both arms were behind one `!== 'slack'` gate
    // and both stay behind the one port check.
    const gw = fakeGateway()
    const { deps: d } = deps(gw)
    const dual = { ...ctx, integrations: [...ctx.integrations!, { id: 'int-tg', platform: 'telegram' }] }
    await expect(
      executeTool(
        dual,
        'sendMessage',
        { action: 'postMessage', toUser: '42', channel: '-100123', platform: 'telegram', message: 'x' },
        d
      )
    ).rejects.toThrow(
      'sendMessage: toUser is only supported on Slack or DingTalk or WeCom or Microsoft Teams or Mattermost (not telegram) yet'
    )
    expect(gw.postMessage).not.toHaveBeenCalled()
  })

  it('sends a DingTalk DM, and hands a channel mention to the gateway instead of writing it into the text', async () => {
    const postMentioning = vi.fn(async () => 'acm-1')
    const gw = fakeGateway({ postMentioning })
    const d = makeDeps({ gatewayFor: () => gw, recordOutbound: async () => {} })
    // A DingTalk session mentioning people in its own group, the one place DingTalk's write rule can confirm.
    const dt = {
      ...ctx,
      platform: 'dingtalk',
      integrationId: 'int-dt',
      channel: 'C1',
      integrations: [...ctx.integrations!, { id: 'int-dt', platform: 'dingtalk' }]
    }
    await executeTool(
      dt,
      'sendMessage',
      { action: 'postMessage', toUser: '0123', platform: 'dingtalk', message: 'x' },
      d
    )
    expect(gw.openDirectMessage).toHaveBeenCalledWith('0123')
    expect(gw.postMessage).toHaveBeenCalledWith('D-0123', 'x', undefined, authorIdentity)

    vi.mocked(gw.postMessage).mockClear()
    await executeTool(
      dt,
      'sendMessage',
      { action: 'postMessage', toUser: ['0123', '0456'], channel: 'C1', platform: 'dingtalk', message: 'x' },
      d
    )
    expect(postMentioning).toHaveBeenCalledWith('C1', 'x', ['0123', '0456'], authorIdentity)
    expect(gw.postMessage).not.toHaveBeenCalled()
  })

  it('direct-messages the asker from a Teams channel, and refuses a channel mention it cannot render', async () => {
    const gw = fakeGateway()
    const d = makeDeps({ gatewayFor: () => gw, recordOutbound: async () => {} })
    const teams = {
      ...ctx,
      platform: 'msteams',
      integrationId: 'int-teams',
      channel: '19:general@thread.tacv2',
      integrations: [...ctx.integrations!, { id: 'int-teams', platform: 'msteams' }]
    }
    // The session's own platform opens the DM, so no `platform` is needed; the id is the one the turn names its sender by.
    await executeTool(
      teams,
      'sendMessage',
      { action: 'postMessage', toUser: '00000000-0000-0000-0000-00000000a11c', message: '17 x 23 = 391' },
      d
    )
    expect(gw.openDirectMessage).toHaveBeenCalledWith('00000000-0000-0000-0000-00000000a11c')
    expect(gw.postMessage).toHaveBeenCalledWith(
      'D-00000000-0000-0000-0000-00000000a11c',
      '17 x 23 = 391',
      undefined,
      authorIdentity
    )

    vi.mocked(gw.postMessage).mockClear()
    await expect(
      executeTool(
        teams,
        'sendMessage',
        { action: 'postMessage', toUser: 'a11c', channel: '19:general@thread.tacv2', message: 'x' },
        d
      )
    ).rejects.toThrow('toUser with channel (an @-mention in a channel) is not supported on Microsoft Teams')
    expect(gw.postMessage).not.toHaveBeenCalled()
  })

  describe('on WeCom', () => {
    // A WeCom session in a member's direct chat; WeCom's write rule confirms the post's own conversation only.
    const wc = {
      ...ctx,
      platform: 'wecom',
      integrationId: 'int-wc',
      channel: 'dm:user-carol',
      thread: 'dm',
      deliveryThread: 'dm',
      isDm: true,
      integrations: [...ctx.integrations!, { id: 'int-wc', platform: 'wecom' }]
    }

    async function live() {
      const server = new FakeWeComServer()
      const conn = new WeComConnection(
        { botId: 'aibot-example', secret: 'secret-placeholder', integrations: [] },
        { onMessage: () => {}, log: quietLog, createSocket: server.createSocket }
      )
      await conn.start()
      const recorded: { channel: string; thread?: string; ts: string }[] = []
      const seeded: { thread: string; isDm?: boolean }[] = []
      const d = makeDeps({
        gatewayFor: () => conn,
        recordOutbound: async (_c, channel, thread, _text, ts) => void recorded.push({ channel, thread, ts }),
        spawnChannelRootSession: async (req) => {
          seeded.push({ thread: req.thread, ...(req.isDm !== undefined ? { isDm: req.isDm } : {}) })
          return true
        },
        resolveAttachment: async (_c, name) =>
          name === 'chart.png'
            ? { bytes: Buffer.from('89504e470d0a1a0a6578616d706c65', 'hex'), name, mimeType: 'image/png' }
            : undefined
      })
      return { server, conn, d, recorded, seeded }
    }

    it('direct-messages a member by userid, keyed to the direct chat session', async () => {
      const { server, conn, d, recorded, seeded } = await live()
      // The session's own platform opens the DM, so no `platform` is needed.
      const res = (await executeTool(
        wc,
        'sendMessage',
        { action: 'postMessage', toUser: 'user-alice', message: 'Review done.' },
        d
      )) as { post: { channel: string; ts: string } }
      const frame = server.last.frames('aibot_send_msg')[0]!
      expect(frame.body).toMatchObject({ chatid: 'user-alice', chat_type: 1, markdown: { content: 'Review done.' } })
      expect(res.post).toMatchObject({ channel: 'dm:user-alice', ts: frame.headers.req_id })
      expect(recorded).toEqual([{ channel: 'dm:user-alice', thread: 'dm', ts: frame.headers.req_id }])
      expect(seeded).toEqual([{ thread: 'dm', isDm: true }])
      await conn.stop()
    })

    it("refuses the channel mention form, which WeCom's proactive message does not document", async () => {
      const { server, conn, d } = await live()
      await expect(
        executeTool(
          wc,
          'sendMessage',
          { action: 'postMessage', toUser: 'user-alice', channel: 'dm:user-carol', message: 'x' },
          d
        )
      ).rejects.toThrow('toUser with channel (an @-mention in a channel) is not supported on WeCom')
      expect(server.last.frames('aibot_send_msg')).toEqual([])
      await conn.stop()
    })

    it("hands WeCom's refusal to the agent as the tool's error, sending once and recording nothing", async () => {
      const { server, conn, d, recorded, seeded } = await live()
      server.answers.set('aibot_send_msg', 40001)
      await expect(
        executeTool(wc, 'sendMessage', { action: 'postMessage', toUser: 'user-bob', message: 'Ready.' }, d)
      ).rejects.toThrow(/only after someone there has messaged it.*Nothing was sent\./)
      expect(server.last.frames('aibot_send_msg')).toHaveLength(1)
      expect(recorded).toEqual([])
      expect(seeded).toEqual([])
      await conn.stop()
    })

    it('posts a file with its caption into its own conversation', async () => {
      const { server, conn, d, recorded } = await live()
      await executeTool(
        wc,
        'sendMessage',
        { action: 'postMessage', channel: 'dm:user-carol', attachment: 'chart.png', message: 'Q3' },
        d
      )
      expect(server.last.frames('aibot_send_msg').map((f) => f.body!.msgtype)).toEqual(['image', 'markdown'])
      expect(recorded).toMatchObject([{ channel: 'dm:user-carol', thread: 'dm' }])
      await conn.stop()
    })
  })

  describe('on Mattermost', () => {
    it('supports updating an existing channel thread and routing channel toUser mentions to postMentioning', async () => {
      const threadId = 'mmpost00000000000000000001'
      const postMentioning = vi.fn(async () => 'mmpost00000000000000000009')
      const gw = fakeGateway({
        postMentioning,
        getThreadReplies: vi.fn(async (_channel, thread) =>
          thread === threadId
            ? [{ sender: 'u1', ts: threadId, text: 'root', isBot: false, chrome: false, attachments: [] }]
            : []
        )
      })
      const { deps: d, recorded } = deps(gw)
      const mmCtx: SessionContext = {
        ...ctx,
        platform: 'mattermost',
        integrationId: 'int-mm',
        channel: 'mmch00000000000000000001',
        thread: 'mmpost00000000000000000000',
        deliveryThread: 'mmpost00000000000000000000',
        integrations: [...ctx.integrations!, { id: 'int-mm', platform: 'mattermost' }]
      }

      const plain = (await executeTool(
        mmCtx,
        'sendMessage',
        {
          action: 'postMessage',
          channel: 'mmch00000000000000000002',
          thread: threadId,
          platform: 'mattermost',
          message: 'update'
        },
        d
      )) as Record<string, unknown>
      expect(gw.postMessage).toHaveBeenCalledWith(
        'mmch00000000000000000002',
        'update',
        threadId,
        expect.objectContaining({
          agentAuthorId: 'bot-a',
          response: expect.objectContaining({ deliveryState: 'final' })
        })
      )
      expect(plain).toMatchObject({ post: { channel: 'mmch00000000000000000002', thread: threadId } })
      expect(recorded).toContainEqual({
        channel: 'mmch00000000000000000002',
        thread: threadId,
        text: 'update',
        ts: 'ts-123'
      })

      await executeTool(
        mmCtx,
        'sendMessage',
        {
          action: 'postMessage',
          channel: 'mmch00000000000000000002',
          toUser: ['mmuser00000000000000000001', 'mmuser00000000000000000002'],
          platform: 'mattermost',
          message: 'please check'
        },
        d
      )
      expect(postMentioning).toHaveBeenCalledWith(
        'mmch00000000000000000002',
        'please check',
        ['mmuser00000000000000000001', 'mmuser00000000000000000002'],
        authorIdentity
      )

      await expect(
        executeTool(
          mmCtx,
          'sendMessage',
          {
            action: 'postMessage',
            channel: 'mmch00000000000000000002',
            thread: threadId,
            toUser: ['mmuser00000000000000000001'],
            platform: 'mattermost',
            message: 'please check'
          },
          d
        )
      ).rejects.toThrow(/unexpected `thread`/)
    })
  })

  it('refuses a channel mention where the gateway cannot carry one', async () => {
    const gw = fakeGateway()
    const d = makeDeps({ gatewayFor: () => gw, recordOutbound: async () => {} })
    // A DingTalk session mentioning people in its own group, the one place DingTalk's write rule can confirm.
    const dt = {
      ...ctx,
      platform: 'dingtalk',
      integrationId: 'int-dt',
      channel: 'C1',
      integrations: [...ctx.integrations!, { id: 'int-dt', platform: 'dingtalk' }]
    }
    await expect(
      executeTool(
        dt,
        'sendMessage',
        { action: 'postMessage', toUser: '0123', channel: 'C1', platform: 'dingtalk', message: 'x' },
        d
      )
    ).rejects.toThrow('cannot mention people in a channel')
    expect(gw.postMessage).not.toHaveBeenCalled()
  })

  it('keeps a DM on the session platform unless the caller names another, so an id never reaches a platform it is not from', async () => {
    // A Telegram session that also owns a Slack bot: its sender's id is a Telegram id, never a Slack user.
    const gw = fakeGateway()
    const { deps: d } = deps(gw)
    const fromTelegram = {
      ...ctx,
      platform: 'telegram',
      integrationId: 'int-tg',
      integrations: [
        { id: 'int-tg', platform: 'telegram' },
        { id: 'int-1', platform: 'slack' }
      ]
    }
    await expect(
      executeTool(fromTelegram, 'sendMessage', { action: 'postMessage', toUser: '42', message: 'x' }, d)
    ).rejects.toThrow(
      'sendMessage: toUser is only supported on Slack or DingTalk or WeCom or Microsoft Teams or Mattermost (not telegram) yet'
    )
    expect(gw.openDirectMessage).not.toHaveBeenCalled()
    expect(gw.postMessage).not.toHaveBeenCalled()
    // Naming the platform is how a DM reaches a colleague there, by their id on that platform.
    const res = (await executeTool(
      fromTelegram,
      'sendMessage',
      { action: 'postMessage', toUser: 'U9', platform: 'slack', message: 'ping' },
      d
    )) as {
      post: Record<string, unknown>
    }
    expect(gw.openDirectMessage).toHaveBeenCalledWith('U9')
    expect(res.post).toMatchObject({ platform: 'slack', integrationId: 'int-1', channel: 'D-U9' })
  })

  it('reports a selected integration whose live connection cannot open a DM', async () => {
    // The platform declares the port; THIS gateway does not implement it (a
    // send-only connection). The live probe is the second, narrower gate.
    const gw = fakeGateway({ openDirectMessage: undefined })
    const { deps: d } = deps(gw)
    await expect(
      executeTool(ctx, 'sendMessage', { action: 'postMessage', toUser: 'U9', message: 'ping' }, d)
    ).rejects.toThrow('sendMessage: the selected Slack integration cannot open direct messages')
    expect(gw.postMessage).not.toHaveBeenCalled()
  })
})

describe('executeTool: read tools', () => {
  it('getCurrentChannel returns the bound channel + thread', async () => {
    const { deps: d } = deps(fakeGateway())
    const res = (await executeTool(ctx, 'getCurrentChannel', {}, d)) as Record<string, unknown>
    expect(res).toMatchObject({ channel: 'C_CURRENT', thread: '111.1', name: 'general' })
    expect(res).not.toHaveProperty('topic')
    expect(res).not.toHaveProperty('description')
  })

  // assistant-mode.md §5.13: a getting-to-know task reads the place's own topic and description.
  it('getCurrentChannel reports the topic and description the platform keeps', async () => {
    const getChannelInfo = vi.fn(async (id: string) => ({
      id,
      name: 'release-train',
      topic: 'Freeze on Thursdays',
      description: 'Where releases are coordinated'
    }))
    const { deps: d } = deps(fakeGateway({ getChannelInfo }))
    const res = (await executeTool(ctx, 'getCurrentChannel', {}, d)) as Record<string, unknown>
    expect(res).toMatchObject({
      channel: 'C_CURRENT',
      name: 'release-train',
      topic: 'Freeze on Thursdays',
      description: 'Where releases are coordinated'
    })
  })

  it('listChannelMembers defaults to the current channel', async () => {
    const gw = fakeGateway()
    const { deps: d } = deps(gw)
    const res = (await executeTool(ctx, 'listChannelMembers', {}, d)) as Record<string, unknown>
    expect(gw.listMembers).toHaveBeenCalledWith('C_CURRENT')
    expect(res.members).toEqual([{ id: 'U1', name: 'alice', isBot: false }])
  })

  it('lets research read only a channel its hook admits, bounded per channel and round', async () => {
    const getChannelHistory = vi.fn(async () => ({
      messages: [
        { sender: 'U1', ts: '100.3', text: 'a', isBot: false },
        { sender: 'U1', ts: '100.2', text: 'b', isBot: false },
        { sender: 'U1', ts: '100.1', text: 'c', isBot: false }
      ],
      hasMore: true,
      nextCursor: 'more'
    }))
    const refusal = vi.fn(async (_ctx: unknown, read: { channel: string }) =>
      read.channel === 'C_PUBLIC' ? undefined : 'research reads only the internal public channels the bot is already in'
    )
    const researchHistory = { refusal, since: () => 0, grant: vi.fn(() => 2) }
    const research = { ...ctx, thread: researchCoordinate('d-1') }
    const d = { ...deps(fakeGateway({ getChannelHistory })).deps, researchHistory }
    await expect(executeTool(research, 'getChannelHistory', { channel: 'C_OTHER' }, d)).rejects.toThrow(
      'internal public channels the bot is already in'
    )
    expect(getChannelHistory).not.toHaveBeenCalled()
    const read = (await executeTool(research, 'getChannelHistory', { channel: 'C_PUBLIC' }, d)) as {
      messages: unknown[]
      hasMore: boolean
      note?: string
    }
    expect(read.messages).toHaveLength(2)
    expect(read).toMatchObject({ hasMore: false, note: expect.stringContaining('messages of this channel') })
    expect(researchHistory.grant).toHaveBeenCalledWith(research, expect.objectContaining({ channel: 'C_PUBLIC' }), 3)
  })

  it("names each person's directory key on a builder round, and no bot's", async () => {
    const getChannelHistory = vi.fn(async () => ({
      messages: [
        { sender: 'U1', ts: '100.5', text: 'hello', isBot: false },
        { sender: 'B1', ts: '100.6', text: 'beep', isBot: true }
      ],
      hasMore: false
    }))
    const getThreadReplies = vi.fn(async () => [
      { sender: 'U1', ts: '100.5', text: 'root', isBot: false, chrome: false, attachments: [] },
      { sender: 'B1', ts: '100.7', text: 'reply', isBot: true, chrome: false, attachments: [] }
    ])
    const directoryReads = vi.fn(async () => new Map([['U1', 'slack:T0EXAMPLE:U1']]))
    const d = { ...deps(fakeGateway({ getChannelHistory, getThreadReplies })).deps, directoryReads }
    const history = (await executeTool(ctx, 'getChannelHistory', {}, d)) as { messages: Record<string, unknown>[] }
    expect(history.messages.map((m) => m.senderKey)).toEqual(['slack:T0EXAMPLE:U1', undefined])
    expect(directoryReads).toHaveBeenCalledWith(ctx, expect.objectContaining({ channel: 'C_CURRENT', senders: ['U1'] }))
    const thread = (await executeTool(ctx, 'getThreadHistory', { thread: '100.5' }, d)) as {
      messages: Record<string, unknown>[]
    }
    expect(thread.messages.map((m) => m.senderKey)).toEqual(['slack:T0EXAMPLE:U1', undefined])
    // Off a builder round the hook answers nothing, and the rows are as before.
    directoryReads.mockResolvedValueOnce(undefined as never)
    const plain = (await executeTool(ctx, 'getChannelHistory', {}, d)) as { messages: Record<string, unknown>[] }
    expect(plain.messages.every((m) => m.senderKey === undefined)).toBe(true)
  })

  it('reads one channel-history page and forwards Slack pagination arguments', async () => {
    const link = 'https://workspace.example.test/archives/C_CURRENT/p1005'
    const getChannelHistory = vi.fn(async () => ({
      messages: [{ sender: 'U1', ts: '100.5', text: 'hello', isBot: false, link }],
      hasMore: true,
      nextCursor: 'next-page'
    }))
    const gw = fakeGateway({ getChannelHistory })
    const { deps: d } = deps(gw)

    const res = (await executeTool(
      ctx,
      'getChannelHistory',
      { cursor: 'previous-page', limit: 2, oldest: '100.0', latest: '100.5' },
      d
    )) as Record<string, unknown>

    expect(getChannelHistory).toHaveBeenCalledWith('C_CURRENT', {
      cursor: 'previous-page',
      limit: 2,
      oldest: '100.0',
      latest: '100.5'
    })
    expect(res).toMatchObject({
      platform: 'slack',
      channel: 'C_CURRENT',
      messages: [{ sender: 'U1', ts: '100.5', text: 'hello', isBot: false, link }],
      hasMore: true,
      nextCursor: 'next-page'
    })

    // Another channel by `channel`: a public one is read (the connection joins it on demand).
    const other = (await executeTool(ctx, 'getChannelHistory', { channel: 'C_OTHER' }, d)) as Record<string, unknown>
    expect(getChannelHistory).toHaveBeenLastCalledWith('C_OTHER', {})
    expect(other).toMatchObject({ channel: 'C_OTHER' })
  })

  // Reads pass the read rule (place-gate.ts), a turn with no person behind it reads public channels only; posts keep channel-reach.ts.
  describe('another conversation', () => {
    const reply = { sender: 'U1', ts: '100.1', text: 'hello', isBot: false, chrome: false, attachments: [] }
    const describing = (kinds: Record<string, { isPrivate?: boolean; isIm?: boolean }>) =>
      fakeGateway({
        getChannelInfo: vi.fn(async (id: string) => ({ id, name: 'x', ...(kinds[id] ?? {}) })),
        getChannelHistory: vi.fn(async () => ({ messages: [], hasMore: false })),
        getThreadReplies: vi.fn(async () => [reply])
      })
    /** A turn no person is behind, judged by what the platform says of each conversation. */
    const nobody = (gw: MessageGateway): OpsDeps => ({
      ...deps(gw).deps,
      readAskers: undefined,
      placeSnapshot: undefined,
      placeStore: undefined
    })

    it('reads nothing private and writes nowhere else for a turn no person is behind', async () => {
      const gw = describing({ G_PRIVATE: { isPrivate: true } })
      const d = nobody(gw)
      const refused = /no person started this run/
      await expect(executeTool(ctx, 'getChannelHistory', { channel: 'G_PRIVATE' }, d)).rejects.toThrow(NOT_SHARED)
      await expect(executeTool(ctx, 'getThreadHistory', { channel: 'G_PRIVATE', thread: '1' }, d)).rejects.toThrow(
        NOT_SHARED
      )
      await expect(
        executeTool(ctx, 'sendMessage', { action: 'postMessage', channel: 'G_PRIVATE', message: 'hi' }, d)
      ).rejects.toThrow(refused)
      await expect(
        executeTool(
          ctx,
          'sendMessage',
          { action: 'postMessage', toUser: ['U1'], channel: 'G_PRIVATE', message: 'hi' },
          d
        )
      ).rejects.toThrow(refused)
      // The agent-to-agent channel form keeps the reach rule.
      await expect(
        executeTool(
          ctx,
          'sendMessage',
          { action: 'callAgent', toAgent: 'peer-1', channel: 'G_PRIVATE', message: 'hi' },
          d
        )
      ).rejects.toThrow(/private Slack conversation/)
      expect(gw.getChannelHistory).not.toHaveBeenCalled()
      expect(gw.getThreadReplies).not.toHaveBeenCalled()
      expect(gw.postMessage).not.toHaveBeenCalled()
    })

    it('checks getReactions and listBookmarks too, which read another conversation', async () => {
      const gw = describing({ G_PRIVATE: { isPrivate: true }, C_PUBLIC: { isPrivate: false } })
      gw.getReactions = vi.fn(async () => [])
      gw.listBookmarks = vi.fn(async () => [])
      const d = nobody(gw)
      await expect(executeTool(ctx, 'getReactions', { channel: 'G_PRIVATE', messageTs: '1' }, d)).rejects.toThrow(
        NOT_SHARED
      )
      await expect(executeTool(ctx, 'listBookmarks', { channel: 'G_PRIVATE' }, d)).rejects.toThrow(NOT_SHARED)
      expect(gw.getReactions).not.toHaveBeenCalled()
      expect(gw.listBookmarks).not.toHaveBeenCalled()
      await executeTool(ctx, 'getReactions', { messageTs: '1' }, d)
      await executeTool(ctx, 'listBookmarks', { channel: 'C_PUBLIC' }, d)
      expect(gw.getReactions).toHaveBeenCalledWith('C_CURRENT', '1')
      expect(gw.listBookmarks).toHaveBeenCalledWith('C_PUBLIC')
    })

    it('refuses a direct message the session was not started in', async () => {
      const gw = describing({ D_OTHER: { isIm: true } })
      await expect(executeTool(ctx, 'getChannelHistory', { channel: 'D_OTHER' }, nobody(gw))).rejects.toThrow(
        NOT_SHARED
      )
      await expect(
        executeTool(ctx, 'sendMessage', { action: 'postMessage', channel: 'D_OTHER', message: 'hi' }, nobody(gw))
      ).rejects.toThrow(/no person started this run/)
    })

    it('reads and posts in a public channel, and in its own private conversation without asking', async () => {
      const gw = describing({ C_CURRENT: { isPrivate: true }, C_PUBLIC: { isPrivate: false } })
      const { deps: d } = deps(gw)
      await executeTool(ctx, 'getChannelHistory', { channel: 'C_PUBLIC' }, d)
      expect(gw.getChannelHistory).toHaveBeenCalledWith('C_PUBLIC', {})
      await executeTool(ctx, 'sendMessage', { action: 'postMessage', channel: 'C_PUBLIC', message: 'yo' }, d)
      expect(gw.postMessage).toHaveBeenCalledWith('C_PUBLIC', 'yo', undefined, authorIdentity)
      // The session's own conversation is never described: being invoked there IS the consent.
      await executeTool(ctx, 'getChannelHistory', {}, d)
      expect(gw.getChannelHistory).toHaveBeenLastCalledWith('C_CURRENT', {})
      expect(gw.getChannelInfo).not.toHaveBeenCalledWith('C_CURRENT')
    })

    it('answers a read or a post of a conversation it cannot describe like any closed one', async () => {
      // Neither says whether a place exists, whether the platform does not know it or could not be asked.
      for (const failure of [
        Object.assign(new Error('channel_not_found'), { data: { error: 'channel_not_found' } }),
        new Error('ratelimited')
      ]) {
        const gw = fakeGateway({
          getChannelInfo: vi.fn(async () => {
            throw failure
          }),
          getChannelHistory: vi.fn(async () => ({ messages: [], hasMore: false }))
        })
        const d: OpsDeps = { ...deps(gw).deps, placeSnapshot: undefined }
        await expect(executeTool(ctx, 'getChannelHistory', { channel: 'C_GONE' }, d)).rejects.toThrow(NOT_SHARED)
        await expect(
          executeTool(ctx, 'sendMessage', { action: 'postMessage', channel: 'C_GONE', message: 'hi' }, d)
        ).rejects.toThrow("I can't post there from here.")
        expect(gw.getChannelHistory).not.toHaveBeenCalled()
        expect(gw.postMessage).not.toHaveBeenCalled()
      }
    })

    it('refuses a private group on a platform whose member listing cannot say who is in it', async () => {
      const tgSession: SessionContext = {
        ...ctx,
        platform: 'telegram',
        integrationId: 'int-tg',
        channel: '-100123',
        thread: 'tg:100',
        integrations: [{ id: 'int-tg', platform: 'telegram' }]
      }
      const gw = describing({ '-100999': { isPrivate: true }, '-100888': { isPrivate: false } })
      const d: OpsDeps = { ...deps(gw).deps, placeSnapshot: undefined }
      await expect(
        executeTool(tgSession, 'sendMessage', { action: 'postMessage', channel: '-100999', message: 'hi' }, d)
      ).rejects.toThrow("I can't post there from here.")
      // A public group needs no listing.
      await executeTool(tgSession, 'sendMessage', { action: 'postMessage', channel: '-100888', message: 'hi' }, d)
      expect(gw.postMessage).toHaveBeenCalledTimes(1)
      expect(gw.postMessage).toHaveBeenCalledWith('-100888', 'hi', undefined, authorIdentity)
    })
  })

  it('routes a read to another connected platform via the `platform` arg', async () => {
    // Slack session; agent also has a Telegram bot. Ask for Telegram channels — the
    // read must resolve the Telegram gateway, not the current Slack one.
    const slackGw = fakeGateway({ listChannels: vi.fn(async () => [{ id: 'C_SLACK' }]) })
    const tgGw = fakeGateway({
      listChannels: vi.fn(async () => []),
      listMembers: vi.fn(async () => [{ id: '42', name: 'bob' }])
    })
    const { deps: base } = deps(slackGw)
    const d: OpsDeps = { ...base, gatewayFor: (id) => (id === 'int-tg' ? tgGw : slackGw) }
    const dual = { ...ctx, integrations: [...ctx.integrations!, { id: 'int-tg', platform: 'telegram' }] }

    const chans = (await executeTool(dual, 'listChannels', { platform: 'telegram' }, d)) as Record<string, unknown>
    expect(chans).toEqual({ platform: 'telegram', channels: [], source: 'live' })
    expect(tgGw.listChannels).toHaveBeenCalled()
    expect(slackGw.listChannels).not.toHaveBeenCalled()

    // A cross-platform member read has no "current channel" — it must be supplied.
    await expect(executeTool(dual, 'listChannelMembers', { platform: 'telegram' }, d)).rejects.toThrow(
      /channel is required/
    )
    const members = (await executeTool(
      dual,
      'listChannelMembers',
      { platform: 'telegram', channel: '-100' },
      d
    )) as Record<string, unknown>
    expect(tgGw.listMembers).toHaveBeenCalledWith('-100')
    expect(members).toMatchObject({ platform: 'telegram', channel: '-100' })
  })

  it('falls back to observed session history when the live channel list is empty (Telegram)', async () => {
    const tgGw = fakeGateway({ listChannels: vi.fn(async () => []) })
    const { deps: base } = deps(tgGw)
    const observed = [
      { id: '-100', name: 'team chat' },
      { id: '55', name: '@bob' }
    ]
    const d: OpsDeps = { ...base, observedChannels: async () => observed }
    const dual = {
      ...ctx,
      platform: 'telegram',
      integrationId: 'int-tg',
      integrations: [{ id: 'int-tg', platform: 'telegram' }]
    }

    const res = (await executeTool(dual, 'listChannels', {}, d)) as Record<string, unknown>
    expect(res).toEqual({ platform: 'telegram', integrationId: 'int-tg', channels: observed, source: 'observed' })
  })

  it('listKnownUsers returns observed users and needs no live gateway', async () => {
    const users = [{ id: '55', name: '@bob' }, { id: '77' }]
    const d = makeDeps({ gatewayFor: () => undefined, now: () => 0, observedUsers: async () => users })
    const dual = {
      ...ctx,
      platform: 'telegram',
      integrationId: 'int-tg',
      integrations: [{ id: 'int-tg', platform: 'telegram' }]
    }
    const res = (await executeTool(dual, 'listKnownUsers', {}, d)) as Record<string, unknown>
    expect(res).toEqual({ platform: 'telegram', integrationId: 'int-tg', users })
    // Rejects a platform the agent isn't connected to.
    await expect(executeTool(dual, 'listKnownUsers', { platform: 'discord' }, d)).rejects.toThrow(
      /no discord integration/
    )
  })

  it("is integration-aware with two bots on one platform: reads route by integrationId, history follows the session's own bot", async () => {
    // Agent has TWO Slack bots; the session was triggered by int-a.
    const gwA = fakeGateway({ listChannels: vi.fn(async () => [{ id: 'CA' }]) })
    const gwB = fakeGateway({
      listChannels: vi.fn(async () => [{ id: 'CB' }]),
      getUserProfile: vi.fn(async (u) => ({ id: u, name: 'from-B' }))
    })
    const observedChannels = vi.fn(async () => [{ id: 'C_HIST' }])
    const observedUsers = vi.fn(async () => [{ id: 'U_HIST' }])
    const base = deps(gwA).deps
    const d: OpsDeps = { ...base, gatewayFor: (id) => (id === 'int-b' ? gwB : gwA), observedChannels, observedUsers }
    const twoBots = {
      ...ctx,
      integrationId: 'int-a',
      integrations: [
        { id: 'int-a', platform: 'slack' },
        { id: 'int-b', platform: 'slack' }
      ]
    }

    // A live read routes to the CHOSEN bot, not just the first candidate.
    expect(await executeTool(twoBots, 'listChannels', { integrationId: 'int-b' }, d)).toMatchObject({
      channels: [{ id: 'CB' }],
      source: 'live'
    })
    expect(await executeTool(twoBots, 'getUserProfile', { integrationId: 'int-b', user: 'U9' }, d)).toMatchObject({
      name: 'from-B'
    })

    // A history-backed path belongs to ONE bot, and this session's own is the trusted tiebreak
    // (#1965 — the same guard `sendMessage` uses), so it is read and nothing is asked.
    const gwEmpty = fakeGateway({ listChannels: vi.fn(async () => []) })
    const d2: OpsDeps = { ...d, gatewayFor: () => gwEmpty }
    const chans = (await executeTool(twoBots, 'listChannels', {}, d2)) as Record<string, unknown>
    expect(chans).toEqual({
      platform: 'slack',
      integrationId: 'int-a',
      channels: [{ id: 'C_HIST' }],
      source: 'observed'
    })
    const kus = (await executeTool(twoBots, 'listKnownUsers', {}, d2)) as Record<string, unknown>
    expect(kus).toEqual({ platform: 'slack', integrationId: 'int-a', users: [{ id: 'U_HIST' }] })
    expect(observedChannels).toHaveBeenCalledWith('bot-a', 'slack', 'int-a')
    expect(observedUsers).toHaveBeenCalledWith('bot-a', 'slack', 'int-a')
  })

  it('throws on missing live connection', async () => {
    const d = makeDeps({ gatewayFor: () => undefined, now: () => 0 })
    await expect(executeTool(ctx, 'getCurrentChannel', {}, d)).rejects.toThrow(/no live platform connection/)
  })

  it('throws on an unknown tool', async () => {
    const { deps: d } = deps(fakeGateway())
    await expect(executeTool(ctx, 'nope', {}, d)).rejects.toThrow(/unknown tool/)
  })

  it.each(['startOrchestration', 'getOrchestration', 'cancelOrchestration'])(
    'answers a warm session calling the removed %s as an unknown tool',
    async (name) => {
      const { deps: d } = deps(fakeGateway())
      await expect(executeTool(ctx, name, { orchestrationId: 'o' }, d)).rejects.toThrow(`unknown tool: ${name}`)
    }
  )
})

describe('executeTool: getThreadHistory', () => {
  const reply = (over: Record<string, unknown> = {}) => ({
    sender: 'U1',
    ts: '100.1',
    text: 'hello',
    isBot: false,
    chrome: false,
    attachments: [],
    ...over
  })

  it('reads the bound channel by default and forwards the window', async () => {
    const getThreadReplies = vi.fn(async () => [reply()])
    const { deps: d } = deps(fakeGateway({ getThreadReplies }))

    const res = (await executeTool(
      ctx,
      'getThreadHistory',
      { thread: '99.9', limit: 25, oldest: '100.0', latest: '200.0' },
      d
    )) as Record<string, unknown>

    expect(getThreadReplies).toHaveBeenCalledWith('C_CURRENT', '99.9', 25, {
      oldest: '100.0',
      latest: '200.0',
      throwOnError: true,
      readState: { truncated: false }
    })
    expect(res).toMatchObject({ platform: 'slack', channel: 'C_CURRENT', thread: '99.9', truncated: false })
  })

  // Status chrome is this daemon's own streaming placeholders — noise to a reader, and the
  // one thing the provider read cannot filter for us.
  it('drops chrome rows and projects attachments the agent can then fetch', async () => {
    const getThreadReplies = vi.fn(
      async (_c: string, _t: string, _m?: number, w?: { readState?: { truncated: boolean } }) => {
        if (w?.readState) w.readState.truncated = true
        return [
          reply({ chrome: true, text: 'thinking…' }),
          reply({
            ts: '100.2',
            agentAuthorId: 'agent-7',
            appId: 'A123',
            chromeOwnerAgentId: 'agent-7',
            link: 'https://workspace.example.test/archives/C_CURRENT/p1002?thread_ts=99.9&cid=C_CURRENT',
            attachments: [
              { id: 'F1', name: 'chart.png', mimeType: 'image/png', sourceUrl: 'https://files.slack.com/x' }
            ]
          })
        ]
      }
    )
    const { deps: d } = deps(fakeGateway({ getThreadReplies }))

    const res = (await executeTool(ctx, 'getThreadHistory', { thread: '99.9' }, d)) as {
      truncated: boolean
      messages: Record<string, unknown>[]
    }

    expect(res.truncated).toBe(true)
    expect(res.messages).toEqual([
      {
        sender: 'U1',
        ts: '100.2',
        text: 'hello',
        isBot: false,
        agentId: 'agent-7',
        attachments: [{ name: 'chart.png', mimeType: 'image/png', url: 'https://files.slack.com/x' }],
        link: 'https://workspace.example.test/archives/C_CURRENT/p1002?thread_ts=99.9&cid=C_CURRENT'
      }
    ])
  })

  it('names a sender where the platform’s read carries the name', async () => {
    const getThreadReplies = vi.fn(async () => [reply({ senderName: 'Example Person' }), reply({ ts: '100.2' })])
    const { deps: d } = deps(fakeGateway({ getThreadReplies }))
    const res = (await executeTool(ctx, 'getThreadHistory', { thread: '99.9' }, d)) as {
      messages: Record<string, unknown>[]
    }
    expect(res.messages.map((m) => m.senderName)).toEqual(['Example Person', undefined])
  })

  it('needs an explicit channel on another bot, and refuses a connection without the port', async () => {
    const otherBot = fakeGateway()
    const { deps: base } = deps(fakeGateway({ getThreadReplies: vi.fn(async () => []) }))
    const d: OpsDeps = {
      ...base,
      gatewayFor: (id) => (id === 'int-1b' ? otherBot : fakeGateway({ getThreadReplies: vi.fn(async () => []) }))
    }
    const twoBots = { ...ctx, integrations: [...ctx.integrations!, { id: 'int-1b', platform: 'slack' }] }

    await expect(executeTool(twoBots, 'getThreadHistory', { integrationId: 'int-1b', thread: '1' }, d)).rejects.toThrow(
      /channel is required/
    )
    // Off the session's own bot, a turn nobody is behind reads nothing, before any port is probed.
    await expect(
      executeTool(
        twoBots,
        'getThreadHistory',
        { integrationId: 'int-1b', channel: 'C_OTHER', thread: '1' },
        { ...d, readAskers: undefined }
      )
    ).rejects.toThrow(NOT_SHARED)
    const portless: OpsDeps = { ...base, gatewayFor: () => otherBot }
    await expect(
      executeTool(twoBots, 'getThreadHistory', { channel: 'C_OTHER', thread: '1' }, portless)
    ).rejects.toThrow(/thread history is unavailable/)
  })

  it('has no platform selector: the read stays on the session platform whatever the agent bridges', async () => {
    const { deps: d } = deps(fakeGateway({ getThreadReplies: vi.fn(async () => []) }))
    const dual = { ...ctx, integrations: [...ctx.integrations!, { id: 'int-tg', platform: 'telegram' }] }
    // A stray `platform` is not an argument this tool takes — nothing routes on it.
    const res = (await executeTool(dual, 'getThreadHistory', { platform: 'telegram', thread: '1' }, d)) as {
      platform: string
      channel: string
    }
    expect(res).toMatchObject({ platform: 'slack', channel: 'C_CURRENT' })
  })
})

describe('executeTool: reactions', () => {
  it('adds a reaction, tolerating the colons a model may wrap it in', async () => {
    const addReaction = vi.fn(async () => {})
    const { deps: d } = deps(fakeGateway({ addReaction }))

    const res = (await executeTool(ctx, 'addReaction', { messageTs: '100.1', emoji: ':eyes:' }, d)) as Record<
      string,
      unknown
    >

    expect(addReaction).toHaveBeenCalledWith('C_CURRENT', '100.1', 'eyes')
    expect(res).toEqual({ platform: 'slack', channel: 'C_CURRENT', messageTs: '100.1', emoji: 'eyes', added: true })
  })

  it('reads reactions off another channel when told which', async () => {
    const getReactions = vi.fn(async () => [{ name: 'tada', count: 2, users: ['U1', 'U2'] }])
    const { deps: d } = deps(fakeGateway({ getReactions }))

    const res = (await executeTool(ctx, 'getReactions', { channel: 'C_OTHER', messageTs: '100.1' }, d)) as Record<
      string,
      unknown
    >

    expect(getReactions).toHaveBeenCalledWith('C_OTHER', '100.1')
    expect(res).toMatchObject({ channel: 'C_OTHER', reactions: [{ name: 'tada', count: 2, users: ['U1', 'U2'] }] })
  })

  it('refuses on a connection that does not offer them', async () => {
    const { deps: d } = deps(fakeGateway())
    await expect(executeTool(ctx, 'addReaction', { messageTs: '1', emoji: 'eyes' }, d)).rejects.toThrow(
      /reactions is unavailable/
    )
  })
})

describe('executeTool: directory reads', () => {
  /** A full member asking in a conversation confirmed internal, unless a test says otherwise. */
  function directoryDeps(gw: MessageGateway, over: Partial<OpsDeps> = {}): OpsDeps {
    return { ...deps(gw).deps, targetExternal: async () => false, ...over }
  }
  const guest: Partial<OpsDeps> = {
    readLookups: () => ({ ...ASKER_WHO_MAY_WRITE.readLookups!('bot-a'), fullMember: async () => false })
  }
  const getUserProfile = vi.fn(async (u: string) => ({
    id: u,
    name: 'ada',
    title: 'Backend Engineer',
    statusText: 'On holiday',
    statusEmoji: ':palm_tree:',
    deleted: false
  }))

  it('shares title, status and deactivation with a full member in an internal conversation', async () => {
    const res = await executeTool(ctx, 'getUserProfile', { user: 'U7' }, directoryDeps(fakeGateway({ getUserProfile })))
    expect(res).toMatchObject({ title: 'Backend Engineer', statusText: 'On holiday', deleted: false })
    expect(res).not.toHaveProperty('withheld')
  })

  it.each([
    ['a guest or an outsider is asking', guest],
    ['no person is behind the turn', { readAskers: async () => ({ people: [], nobody: true }) }],
    ['the conversation is shared with another organization', { targetExternal: async () => true }],
    ['the share cannot be confirmed', { targetExternal: undefined }]
  ] satisfies [string, Partial<OpsDeps>][])('keeps only the name-level fields when %s', async (_why, over) => {
    const res = await executeTool(
      ctx,
      'getUserProfile',
      { user: 'U7' },
      directoryDeps(fakeGateway({ getUserProfile }), over)
    )
    expect(res).toEqual({ platform: 'slack', id: 'U7', name: 'ada', withheld: expect.stringMatching(/left out/) })
  })

  it('looks up the member with that email, lower-cased before the lookup', async () => {
    const lookupUserByEmail = vi.fn(async () => ({ id: 'U7', realName: 'Ada Example', statusText: 'On holiday' }))
    const d = directoryDeps(fakeGateway({ lookupUserByEmail }))

    const res = await executeTool(ctx, 'lookupUserByEmail', { email: 'Ada@Example.com' }, d)

    expect(lookupUserByEmail).toHaveBeenCalledWith('ada@example.com')
    expect(res).toEqual({
      platform: 'slack',
      found: true,
      user: { id: 'U7', realName: 'Ada Example', statusText: 'On holiday' }
    })
  })

  it('answers found: false when no member has the email', async () => {
    const d = directoryDeps(fakeGateway({ lookupUserByEmail: vi.fn(async () => undefined) }))
    expect(await executeTool(ctx, 'lookupUserByEmail', { email: 'nobody@example.com' }, d)).toEqual({
      platform: 'slack',
      found: false
    })
  })

  it('refuses something that is not an email before calling the platform', async () => {
    const lookupUserByEmail = vi.fn(async () => undefined)
    const d = directoryDeps(fakeGateway({ lookupUserByEmail }))
    await expect(executeTool(ctx, 'lookupUserByEmail', { email: 'Ada Example' }, d)).rejects.toThrow(
      /must be an email address/
    )
    expect(lookupUserByEmail).not.toHaveBeenCalled()
  })

  it('refuses an email lookup on a connection that does not offer it', async () => {
    const d = directoryDeps(fakeGateway())
    await expect(executeTool(ctx, 'lookupUserByEmail', { email: 'ada@example.com' }, d)).rejects.toThrow(
      /email lookup is unavailable/
    )
  })

  it.each([
    ['a guest or an outsider is asking', guest],
    ['no person is behind the turn', { readAskers: async () => ({ people: [], nobody: true }) }],
    ['the conversation is shared with another organization', { targetExternal: async () => true }],
    ['the share cannot be confirmed', { targetExternal: undefined }]
  ] satisfies [string, Partial<OpsDeps>][])(
    'refuses an email lookup before the platform call when %s',
    async (_why, over) => {
      const lookupUserByEmail = vi.fn(async () => ({ id: 'U7' }))
      const d = directoryDeps(fakeGateway({ lookupUserByEmail }), over)
      await expect(executeTool(ctx, 'lookupUserByEmail', { email: 'ada@example.com' }, d)).rejects.toThrow(
        /full members of this workspace.*Nothing was looked up/
      )
      expect(lookupUserByEmail).not.toHaveBeenCalled()
    }
  )

  it('answers a name-only profile read for anyone, with no note', async () => {
    const d = directoryDeps(fakeGateway(), guest)
    expect(await executeTool(ctx, 'getUserProfile', { user: 'U1' }, d)).toEqual({
      platform: 'slack',
      id: 'U1',
      name: 'alice',
      isBot: false
    })
  })
})

describe('executeTool: deleteMessage', () => {
  it('deletes in the session conversation by default', async () => {
    const del = vi.fn(async () => true)
    const { deps: d } = deps(fakeGateway({ deleteMessage: del }))

    const res = await executeTool(ctx, 'deleteMessage', { messageTs: '100.1' }, d)

    expect(del).toHaveBeenCalledWith('C_CURRENT', '100.1')
    expect(res).toEqual({ platform: 'slack', channel: 'C_CURRENT', messageTs: '100.1', deleted: true })
  })

  it('reports a platform refusal as deleted:false rather than throwing', async () => {
    const del = vi.fn(async () => false)
    const { deps: d } = deps(fakeGateway({ deleteMessage: del }))

    const res = await executeTool(ctx, 'deleteMessage', { channel: 'C_OTHER', messageTs: '100.1' }, d)

    expect(del).toHaveBeenCalledWith('C_OTHER', '100.1')
    expect(res).toMatchObject({ channel: 'C_OTHER', deleted: false })
  })

  it('refuses on a connection that does not offer it', async () => {
    const { deps: d } = deps(fakeGateway())
    await expect(executeTool(ctx, 'deleteMessage', { messageTs: '1' }, d)).rejects.toThrow(
      /message deletion is unavailable/
    )
  })
})

describe('executeTool: bookmarks', () => {
  it('defaults to the session conversation and returns what is pinned', async () => {
    const list = vi.fn(async () => [{ id: 'Bk1', title: 'Runbook', link: 'https://x.test/rb' }])
    const { deps: d } = deps(fakeGateway({ listBookmarks: list }))

    const res = (await executeTool(ctx, 'listBookmarks', {}, d)) as Record<string, unknown>
    expect(list).toHaveBeenCalledWith('C_CURRENT')
    expect(res).toMatchObject({ channel: 'C_CURRENT', bookmarks: [{ id: 'Bk1', title: 'Runbook' }] })
  })

  it('pins a link in a channel the model named', async () => {
    const add = vi.fn(async () => ({ id: 'Bk2', title: 'Dash', link: 'https://x.test/d' }))
    const { deps: d } = deps(fakeGateway({ addBookmark: add }))

    await executeTool(ctx, 'addBookmark', { channel: 'C_OTHER', title: 'Dash', link: 'https://x.test/d' }, d)
    expect(add).toHaveBeenCalledWith('C_OTHER', { title: 'Dash', link: 'https://x.test/d' })
  })

  it('removes by the id a read returned', async () => {
    const remove = vi.fn(async () => undefined)
    const { deps: d } = deps(fakeGateway({ removeBookmark: remove }))

    const res = (await executeTool(ctx, 'removeBookmark', { bookmarkId: 'Bk1' }, d)) as Record<string, unknown>
    expect(remove).toHaveBeenCalledWith('C_CURRENT', 'Bk1')
    expect(res).toMatchObject({ removed: 'Bk1' })
  })

  // `ctx.channel` belongs to the SESSION's bot. Defaulting to it for another bot hands that
  // bot a channel it may not be in, which fails as `channel_not_found` well away from the cause.
  it('requires an explicit channel when the target is another bot', async () => {
    const add = vi.fn(async () => ({ id: 'Bk1', title: 't' }))
    const { deps: d } = deps(fakeGateway({ addBookmark: add }))
    const twoBots: SessionContext = {
      ...ctx,
      integrations: [
        { id: 'int-1', platform: 'slack' },
        { id: 'int-1b', platform: 'slack' }
      ]
    }

    await expect(
      executeTool(twoBots, 'addBookmark', { integrationId: 'int-1b', title: 't', link: 'https://x.test' }, d)
    ).rejects.toThrow(/channel is required/)
    expect(add).not.toHaveBeenCalled()

    // Naming one is all it takes.
    await executeTool(twoBots, 'addBookmark', { integrationId: 'int-1b', channel: 'C_OTHER', title: 't', link: 'l' }, d)
    expect(add).toHaveBeenCalledWith('C_OTHER', { title: 't', link: 'l' })
  })

  it('never reaches a Slack bot from a session on another platform — there is no selector for it', async () => {
    const add = vi.fn(async () => ({ id: 'Bk1', title: 't' }))
    const { deps: base } = deps(fakeGateway({ addBookmark: add }))
    // The Slack bot CAN pin; the session's Telegram bot cannot — and only the latter is reachable.
    const d: OpsDeps = {
      ...base,
      gatewayFor: (id) => (id === 'int-1' ? fakeGateway({ addBookmark: add }) : fakeGateway())
    }
    const elsewhere: SessionContext = {
      ...ctx,
      platform: 'telegram',
      integrationId: 'int-tg',
      channel: '-100123',
      integrations: [
        { id: 'int-tg', platform: 'telegram' },
        { id: 'int-1', platform: 'slack' }
      ]
    }
    // The session's own (Telegram) gateway is the only one in reach, and it pins nothing.
    await expect(
      executeTool(elsewhere, 'addBookmark', { platform: 'slack', channel: 'C_SLACK', title: 't', link: 'l' }, d)
    ).rejects.toThrow(/bookmarks is unavailable on this Telegram connection/)
    expect(add).not.toHaveBeenCalled()
  })

  it('refuses on a platform that does not pin links', async () => {
    const { deps: d } = deps(fakeGateway())
    await expect(executeTool(ctx, 'addBookmark', { title: 't', link: 'l' }, d)).rejects.toThrow(
      /bookmarks is unavailable/
    )
  })
})

describe('executeTool: lists', () => {
  // A write is addressed by column id and keyed by column type, and Slack publishes no schema
  // endpoint — so the read has to carry the columns or the write tools are unusable.
  it('returns rows together with the columns a write needs', async () => {
    const page = {
      columns: [{ id: 'Col1', type: 'rich_text' }],
      items: [{ id: 'Rec1', fields: { Col1: 'ship it' } }],
      nextCursor: 'p2'
    }
    const read = vi.fn(async () => page)
    const { deps: d } = deps(fakeGateway({ readList: read }))

    const res = (await executeTool(ctx, 'readList', { listId: 'F1', limit: 50 }, d)) as Record<string, unknown>
    expect(read).toHaveBeenCalledWith('F1', { limit: 50 })
    expect(res).toMatchObject({ listId: 'F1', columns: page.columns, items: page.items, nextCursor: 'p2' })
  })

  it('appends a row from column ids the read handed back', async () => {
    const add = vi.fn(async () => ({ id: 'Rec2', fields: {} }))
    const { deps: d } = deps(fakeGateway({ addListItem: add }))
    const fields = [{ columnId: 'Col1', type: 'rich_text', value: ['x'] }]

    await executeTool(ctx, 'addListItem', { listId: 'F1', fields }, d)
    expect(add).toHaveBeenCalledWith('F1', fields)
  })

  it('refuses a write that names no column', async () => {
    const { deps: d } = deps(fakeGateway({ addListItem: vi.fn() }))
    await expect(executeTool(ctx, 'addListItem', { listId: 'F1', fields: [] }, d)).rejects.toThrow(
      /at least one column/
    )
  })

  it('updates only the named fields of a row', async () => {
    const update = vi.fn(async () => undefined)
    const { deps: d } = deps(fakeGateway({ updateListItem: update }))
    const fields = [{ columnId: 'Col1', type: 'checkbox', value: true }]

    await executeTool(ctx, 'updateListItem', { listId: 'F1', itemId: 'Rec1', fields }, d)
    expect(update).toHaveBeenCalledWith('F1', 'Rec1', fields)
  })
})

describe('executeTool: createConversation', () => {
  it('creates a channel and opens a direct conversation from the same tool', async () => {
    const createConversation = vi.fn(async (spec: { name?: string }) => ({ id: spec.name ? 'C_NEW' : 'D_NEW' }))
    const { deps: d } = deps(fakeGateway({ createConversation }))

    await executeTool(ctx, 'createConversation', { name: 'plans', isPrivate: true, users: ['U1'] }, d)
    expect(createConversation).toHaveBeenLastCalledWith({ name: 'plans', isPrivate: true, users: ['U1'] })

    const dm = (await executeTool(ctx, 'createConversation', { users: ['U1', 'U2'] }, d)) as Record<string, unknown>
    expect(createConversation).toHaveBeenLastCalledWith({ users: ['U1', 'U2'] })
    expect(dm).toEqual({ platform: 'slack', conversation: { id: 'D_NEW' } })
  })

  it('rejects a call that names neither a channel nor anyone to talk to', async () => {
    const { deps: d } = deps(fakeGateway({ createConversation: vi.fn(async () => ({ id: 'C_NEW' })) }))
    await expect(executeTool(ctx, 'createConversation', {}, d)).rejects.toThrow(/pass `name`.*or `users`/)
    await expect(executeTool(ctx, 'createConversation', { users: ['U1'], isPrivate: true }, d)).rejects.toThrow(
      /`isPrivate` describes a channel/
    )
  })
})

describe('executeTool: scheduleMessage', () => {
  const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString()

  it('resolves an ISO instant to the epoch second the platform wants', async () => {
    const scheduleMessage = vi.fn(async (channel: string, _t: string, postAt: number) => ({
      id: 'Q1',
      channel,
      postAt
    }))
    const { deps: d } = deps(fakeGateway({ scheduleMessage }))
    const at = iso(10 * 60 * 1000)

    const res = (await executeTool(ctx, 'scheduleMessage', { message: 'standup', postAt: at }, d)) as Record<
      string,
      unknown
    >

    const expected = Math.floor(Date.parse(at) / 1000)
    expect(scheduleMessage).toHaveBeenCalledWith('C_CURRENT', 'standup', expected)
    expect(res).toMatchObject({ platform: 'slack', id: 'Q1', channel: 'C_CURRENT', postAt: expected })
  })

  // The platform's own bounds, checked here so the agent gets something it can repair from
  // rather than a bare `time_in_past`.
  it('rejects a time it cannot schedule, before calling the platform', async () => {
    const scheduleMessage = vi.fn(async () => ({ id: 'Q1', channel: 'C_CURRENT', postAt: 0 }))
    const { deps: d } = deps(fakeGateway({ scheduleMessage }))

    await expect(executeTool(ctx, 'scheduleMessage', { message: 'x', postAt: 'tomorrow' }, d)).rejects.toThrow(
      /not an ISO-8601 instant/
    )
    await expect(executeTool(ctx, 'scheduleMessage', { message: 'x', postAt: iso(30 * 1000) }, d)).rejects.toThrow(
      /at least 2 minutes/
    )
    await expect(
      executeTool(ctx, 'scheduleMessage', { message: 'x', postAt: iso(200 * 24 * 3600 * 1000) }, d)
    ).rejects.toThrow(/at most 120 days/)
    expect(scheduleMessage).not.toHaveBeenCalled()
  })
})

describe('executeTool: canvases', () => {
  it('creates and reads one back', async () => {
    const createCanvas = vi.fn(async () => ({ id: 'F1', title: 'Plan', url: 'https://x/canvas' }))
    const readCanvas = vi.fn(async () => ({ id: 'F1', title: 'Plan', sections: [{ id: 's1' }] }))
    const { deps: d } = deps(fakeGateway({ createCanvas, readCanvas }))

    await executeTool(ctx, 'createCanvas', { title: 'Plan', markdown: '# Plan', channel: 'C1' }, d)
    expect(createCanvas).toHaveBeenCalledWith('Plan', '# Plan', 'C1')

    const read = (await executeTool(ctx, 'readCanvas', { canvasId: 'F1' }, d)) as Record<string, unknown>
    expect(readCanvas).toHaveBeenCalledWith('F1')
    expect(read).toEqual({ platform: 'slack', canvas: { id: 'F1', title: 'Plan', sections: [{ id: 's1' }] } })
  })

  it('applies edits, and rejects one the platform would only refuse later', async () => {
    const updateCanvas = vi.fn(async () => {})
    const { deps: d } = deps(fakeGateway({ updateCanvas }))

    const res = (await executeTool(
      ctx,
      'updateCanvas',
      {
        canvasId: 'F1',
        edits: [
          { operation: 'replace', markdown: '# New' },
          { operation: 'insert_after', sectionId: 's1', markdown: 'more' },
          { operation: 'delete', sectionId: 's2' }
        ]
      },
      d
    )) as Record<string, unknown>

    expect(updateCanvas).toHaveBeenCalledWith('F1', [
      { operation: 'replace', markdown: '# New' },
      { operation: 'insert_after', sectionId: 's1', markdown: 'more' },
      { operation: 'delete', sectionId: 's2' }
    ])
    expect(res).toEqual({ platform: 'slack', canvasId: 'F1', applied: 3 })

    await expect(
      executeTool(ctx, 'updateCanvas', { canvasId: 'F1', edits: [{ operation: 'insert_after', markdown: 'x' }] }, d)
    ).rejects.toThrow(/needs a sectionId/)
    await expect(
      executeTool(ctx, 'updateCanvas', { canvasId: 'F1', edits: [{ operation: 'replace' }] }, d)
    ).rejects.toThrow(/needs markdown/)
  })
})

describe('executeTool: readSlackFile', () => {
  it('returns an image as native MCP image content (base64) for image/* urls', async () => {
    const png = Buffer.from('PNGDATA')
    const gw = fakeGateway({ downloadFile: vi.fn(async () => png) })
    const { deps: d } = deps(gw)
    const res = (await executeTool(ctx, 'readSlackFile', { url: 'https://files/x.png' }, d)) as {
      mcpContent: { type: string; data?: string; mimeType?: string }[]
    }
    expect(gw.downloadFile).toHaveBeenCalledWith('https://files/x.png', expect.any(Number))
    expect(res.mcpContent).toEqual([{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }])
  })

  it('honors an explicit mimeType hint and returns text content for text files', async () => {
    const gw = fakeGateway({ downloadFile: vi.fn(async () => Buffer.from('hello world')) })
    const { deps: d } = deps(gw)
    const res = (await executeTool(ctx, 'readSlackFile', { url: 'https://files/note', mimeType: 'text/plain' }, d)) as {
      mcpContent: { type: string; text?: string }[]
    }
    expect(res.mcpContent).toEqual([{ type: 'text', text: 'hello world' }])
  })

  it('summarizes non-image binary when the daemon cannot save to the workspace', async () => {
    const gw = fakeGateway({ downloadFile: vi.fn(async () => Buffer.from([1, 2, 3, 4])) })
    const { deps: d } = deps(gw)
    const res = (await executeTool(
      ctx,
      'readSlackFile',
      { url: 'https://files/archive.zip', mimeType: 'application/zip' },
      d
    )) as { mcpContent: { type: string; text?: string }[] }
    expect(res.mcpContent[0]!.type).toBe('text')
    expect(res.mcpContent[0]!.text).toMatch(/4 bytes of application\/zip/)
  })

  it('saves a non-image binary into the session uploads area and names the path', async () => {
    const pdf = Buffer.from('%PDF-1.4 fake')
    const gw = fakeGateway({ downloadFile: vi.fn(async () => pdf) })
    const saveAttachment = vi.fn(async (_c: SessionContext, name: string) => ({
      ok: true as const,
      path: `/home/agent/files/session-example/uploads/${name}`,
      name: `files:uploads/${name}`
    }))
    const d = makeDeps({ gatewayFor: () => gw, saveAttachment, now: () => 1000 })
    const res = (await executeTool(
      ctx,
      'readSlackFile',
      { url: 'https://files.slack.com/files-pri/T1-F1/download/Q3%20report.pdf' },
      d
    )) as { mcpContent: { type: string; text?: string }[] }
    expect(saveAttachment).toHaveBeenCalledWith(ctx, 'Q3 report.pdf', pdf)
    expect(res.mcpContent[0]!.text).toContain(
      'Saved 13 bytes of application/pdf to `/home/agent/files/session-example/uploads/Q3 report.pdf` (`files:uploads/Q3 report.pdf`)'
    )
  })

  it('resolves a Slack file ID to its download URL and saves the file', async () => {
    const zip = Buffer.from('PK zip')
    const gw = fakeGateway({
      downloadFile: vi.fn(async () => zip),
      getFileInfo: vi.fn(async () => ({
        name: 'Skill 技能.zip',
        mimeType: 'application/zip',
        sourceUrl: 'https://files.slack.com/files-pri/T1-F1/download/skill___.zip',
        channels: [ctx.channel]
      }))
    })
    const saveAttachment = vi.fn(async (_c: SessionContext, name: string) => ({
      ok: true as const,
      path: `/home/agent/files/session-example/uploads/${name}`,
      name: `files:uploads/${name}`
    }))
    const d = makeDeps({ gatewayFor: () => gw, saveAttachment, now: () => 1000 })
    const res = (await executeTool(ctx, 'readSlackFile', { url: 'F0CK2QMKE20' }, d)) as {
      mcpContent: { type: string; text?: string }[]
    }
    expect(gw.getFileInfo).toHaveBeenCalledWith('F0CK2QMKE20')
    expect(gw.downloadFile).toHaveBeenCalledWith(
      'https://files.slack.com/files-pri/T1-F1/download/skill___.zip',
      expect.any(Number)
    )
    expect(saveAttachment).toHaveBeenCalledWith(ctx, 'Skill 技能.zip', zip)
    expect(res.mcpContent[0]!.text).toContain('(`files:uploads/Skill 技能.zip`)')
  })

  it('refuses a Slack file ID shared only where this conversation cannot read, before downloading', async () => {
    const gw = fakeGateway({
      downloadFile: vi.fn(async () => Buffer.from('secret')),
      getFileInfo: async () => ({
        name: 'secret.zip',
        mimeType: 'application/zip',
        sourceUrl: 'https://files.slack.com/files-pri/T1-F2/download/secret.zip',
        channels: ['C_PRIVATE']
      })
    })
    const d = makeDeps({
      gatewayFor: () => gw,
      placeSnapshot: (_integration, channel) => ({ isPrivate: channel === 'C_PRIVATE' }),
      readLookups: () => ({
        ...ASKER_WHO_MAY_WRITE.readLookups!('bot-a'),
        member: async (_integration, channel) => channel !== 'C_PRIVATE'
      })
    })
    await expect(executeTool(ctx, 'readSlackFile', { url: 'F2' }, d)).rejects.toThrow(
      /readSlackFile: I cannot read that attachment from this conversation\.$/
    )
    expect(gw.downloadFile).not.toHaveBeenCalled()
  })

  it('names a Telegram file (no URL) from its MIME type and reports a failed save', async () => {
    const gw = fakeGateway({ downloadFile: vi.fn(async () => Buffer.from('PK')) })
    const saveAttachment = vi.fn(async () => ({ ok: false as const, reason: 'sandboxed' as const }))
    const d = makeDeps({ gatewayFor: () => gw, saveAttachment, now: () => 1000 })
    const res = (await executeTool(ctx, 'readTelegramFile', { url: 'AgACAgID', mimeType: 'application/zip' }, d)) as {
      mcpContent: { type: string; text?: string }[]
    }
    expect(saveAttachment).toHaveBeenCalledWith(ctx, 'attachment.zip', Buffer.from('PK'))
    expect(res.mcpContent[0]!.text).toMatch(/sandbox workspace is unreachable/)
  })

  it('errors clearly when the download fails (e.g. missing files:read)', async () => {
    const gw = fakeGateway({ downloadFile: vi.fn(async () => null) })
    const { deps: d } = deps(gw)
    await expect(executeTool(ctx, 'readSlackFile', { url: 'https://files/x.png' }, d)).rejects.toThrow(
      /could not download|files:read/
    )
  })
})

describe('attachmentFileName', () => {
  it('takes the last URL segment, decoded', () => {
    expect(
      attachmentFileName('https://files.slack.com/files-pri/T1-F1/download/Q3%20report.pdf', 'application/pdf')
    ).toBe('Q3 report.pdf')
  })
  it('neutralizes traversal, separators, control characters and marker delimiters', () => {
    expect(attachmentFileName('https://x/f/..%2F..%2Fetc%2Fpasswd', 'application/octet-stream')).toBe('_.._etc_passwd')
    expect(attachmentFileName('https://x/f/%2e%2e', 'application/pdf')).toBe('attachment.pdf')
    expect(attachmentFileName('https://x/f/a%00b(1).zip', 'application/zip')).toBe('ab_1_.zip')
    expect(attachmentFileName('https://x/f/.hidden.tar', 'application/x-tar')).toBe('hidden.tar')
  })
  it('names an unnamed reference from its MIME type and adds a missing extension', () => {
    expect(attachmentFileName('AgACAgID', 'application/pdf')).toBe('attachment.pdf')
    expect(attachmentFileName('AgACAgID', 'application/x-unknown')).toBe('attachment')
    expect(
      attachmentFileName('https://x/f/report', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    ).toBe('report.xlsx')
  })
  it('bounds the length but keeps the extension', () => {
    const long = 'a'.repeat(300) + '.pdf'
    const out = attachmentFileName(`https://x/f/${long}`, 'application/pdf')
    expect(out.length).toBe(120)
    expect(out.endsWith('.pdf')).toBe(true)
  })
})

describe('executeTool: telegram tool names dispatch through the same gateway', () => {
  it('readTelegramFile downloads via the gateway (file_id as url)', async () => {
    const gw = fakeGateway({ downloadFile: vi.fn(async () => Buffer.from('doc')) })
    const { deps: d } = deps(gw)
    const res = (await executeTool(ctx, 'readTelegramFile', { url: 'AgACAgID', mimeType: 'text/plain' }, d)) as {
      mcpContent: { type: string; text?: string }[]
    }
    expect(gw.downloadFile).toHaveBeenCalledWith('AgACAgID', expect.any(Number))
    expect(res.mcpContent).toEqual([{ type: 'text', text: 'doc' }])
  })
})

describe('executeTool: attachment-only platform connection', () => {
  it('reads a QQ file without requiring the generic message gateway', async () => {
    const reader = { downloadFile: vi.fn(async () => Buffer.from('QQ document')) }
    const d = makeDeps({ gatewayFor: () => undefined, attachmentReaderFor: () => reader })
    const res = (await executeTool(
      { ...ctx, platform: 'qq', integrationId: 'int-qq' },
      'readQQFile',
      { url: 'https://gchat.qpic.cn/document.txt', mimeType: 'text/plain' },
      d
    )) as { mcpContent: { type: string; text?: string }[] }
    expect(reader.downloadFile).toHaveBeenCalledWith('https://gchat.qpic.cn/document.txt', expect.any(Number))
    expect(res.mcpContent).toEqual([{ type: 'text', text: 'QQ document' }])
  })
})

describe('executeTool: listAgents', () => {
  // A deps bundle whose channelAgents dep records the request it received and
  // returns a canned roster. gatewayFor throws to prove discovery does NOT need a
  // platform gateway (it runs before the gateway gate).
  function discoveryDeps(over: Partial<OpsDeps> = {}): {
    deps: OpsDeps
    calls: { platform: string; channel?: string; currentChannel?: string; requesterAgentId: string }[]
  } {
    const calls: { platform: string; channel?: string; currentChannel?: string; requesterAgentId: string }[] = []
    const d = makeDeps({
      gatewayFor: () => {
        throw new Error('gatewayFor must not be called for listAgents')
      },
      channelAgents: async (req) => {
        calls.push({
          platform: req.platform,
          channel: req.channel,
          currentChannel: req.currentChannel,
          requesterAgentId: req.requesterAgentId
        })
        return {
          platform: req.platform,
          ...(req.channel !== undefined ? { channel: req.channel } : {}),
          agents: [{ agentId: 'peer-1', name: 'peer', status: 'active' as const }]
        }
      },
      now: () => 0,
      ...over
    })
    return { deps: d, calls }
  }

  // The whole point of the org-scoped directory: NO channel is sent unless the agent asked
  // for one, so a session with no IM integration can still discover peers.
  it('sends NO channel by default (org-wide scope) and returns a channel-less roster', async () => {
    const { deps: d, calls } = discoveryDeps()
    const res = (await executeTool(ctx, 'listAgents', {}, d)) as { channel?: string; agents: unknown[] }
    expect(calls).toEqual([
      { platform: 'slack', channel: undefined, currentChannel: 'C_CURRENT', requesterAgentId: 'bot-a' }
    ])
    expect(res).not.toHaveProperty('channel')
    expect(res.agents).toEqual([{ agentId: 'peer-1', name: 'peer', status: 'active' }])
  })

  it('passes `channel` through as a filter when the agent asks for one', async () => {
    const { deps: d, calls } = discoveryDeps()
    const res = (await executeTool(ctx, 'listAgents', { channel: 'C_OTHER' }, d)) as { channel?: string }
    expect(calls[0]).toMatchObject({ channel: 'C_OTHER', currentChannel: 'C_CURRENT' })
    expect(res.channel).toBe('C_OTHER')
  })

  it('still answers to the deprecated `listChannelAgents` name, with the same org-wide default', async () => {
    const { deps: d, calls } = discoveryDeps()
    const res = (await executeTool(ctx, 'listChannelAgents', {}, d)) as { agents: unknown[] }
    expect(calls[0]).toEqual({
      platform: 'slack',
      channel: undefined,
      currentChannel: 'C_CURRENT',
      requesterAgentId: 'bot-a'
    })
    expect(res.agents).toHaveLength(1)
  })

  it('takes requesterAgentId + platform from the session context, NOT tool input', async () => {
    const { deps: d, calls } = discoveryDeps()
    // Attacker-controlled args attempt to impersonate another agent / probe another
    // platform — both must be ignored in favor of the trusted session context.
    await executeTool(ctx, 'listAgents', { requesterAgentId: 'someone-else', platform: 'telegram' }, d)
    expect(calls[0]).toEqual({
      platform: 'slack',
      channel: undefined,
      currentChannel: 'C_CURRENT',
      requesterAgentId: 'bot-a'
    })
  })

  // The daemon identifies the CALLING TURN by its logical sessionKey, which is how a turn
  // whose discovery scope the daemon fixed itself (the #536 self-introduce turn) can be
  // bounded in code rather than by prompt. All three coordinates are trusted context.
  it('carries the trusted turn coordinates (thread + transport scope) so the daemon can identify the turn', async () => {
    const calls: Record<string, unknown>[] = []
    const d = makeDeps({
      channelAgents: async (req) => {
        calls.push({ ...req })
        return { platform: req.platform, agents: [] }
      }
    })
    await executeTool({ ...ctx, transportScope: 'bot-1' }, 'listAgents', {}, d)
    expect(calls[0]).toMatchObject({
      currentChannel: 'C_CURRENT',
      currentThread: '111.1',
      currentTransportScope: 'bot-1',
      requesterAgentId: 'bot-a'
    })
    // A session with no physical-bot scope simply omits it (never a literal undefined on the wire).
    await executeTool(ctx, 'listAgents', {}, d)
    expect(calls[1]).not.toHaveProperty('currentTransportScope')
    expect(calls[1]).toMatchObject({ currentThread: '111.1' })
  })
})

describe('executeTool: sendMessage (wake / reply)', () => {
  function wakeDeps(over: Partial<OpsDeps> = {}): {
    deps: OpsDeps
    calls: MessageAgentReq[]
    gw: MessageGateway
    recorded: unknown[]
  } {
    const calls: MessageAgentReq[] = []
    const recorded: unknown[] = []
    const gw = fakeGateway()
    const d = makeDeps({
      gatewayFor: () => gw,
      messageAgent: async (req) => {
        calls.push(req)
        return { delivered: true, targetSession: `slack:${req.channel}:${req.thread ?? 'root'}:${req.toAgentId}` }
      },
      recordOutbound: async (_c, channel, thread, text, ts) => void recorded.push({ channel, thread, text, ts }),
      now: () => 0,
      ...over
    })
    return { deps: d, calls, gw, recorded }
  }

  it('toAgent dm form (no channel) wakes the peer at the current coords, with no channel post', async () => {
    const { deps: d, calls, gw } = wakeDeps()
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: 'peer-1', message: 'help' },
      d
    )) as {
      ok: boolean
      wake?: { delivered: boolean }
      post?: unknown
    }
    expect(res.ok).toBe(true)
    expect(res.wake?.delivered).toBe(true)
    expect(res.post).toBeUndefined() // no separate channel post
    expect(gw.postMessage).not.toHaveBeenCalled() // channel-less wake is postless (#854)
    expect(calls[0]).toEqual({
      callerAgentId: 'bot-a',
      platform: 'slack',
      callerIntegrationId: 'int-1',
      callerChannel: 'C_CURRENT',
      callerThread: '111.1',
      toAgentId: 'peer-1',
      text: 'help',
      channel: 'C_CURRENT',
      thread: '111.1',
      // §3.1: the postless form's child runs HEADLESS. Otherwise "postless" would only
      // describe the wake — nothing announces the call, but the child's own answer would
      // still land in the caller's channel, which is the interruption this form avoids.
      postless: true
    })
  })

  it('channel + toAgent (no thread) posts a ROOT message and lands the peer in that post’s thread', async () => {
    // New semantics: a `channel` alongside `toAgent` posts a visible root message AND wakes the
    // peer INTO that post's ts, so the collaboration is visible + threaded (both share the ts).
    const { deps: d, calls, gw, recorded } = wakeDeps()
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: 'peer-1', channel: 'C_X', message: 'over to you' },
      d
    )) as {
      ok: boolean
      wake?: unknown
      post?: { channel: string; thread: string | null; ts: string }
    }
    expect(res.ok).toBe(true)
    expect(res.wake).toBeDefined()
    // Visible root post through the gateway, stamped with the calling agent's stable id
    // and the finalized pairing metadata the target's rendezvous keys on.
    expect(gw.postMessage).toHaveBeenCalledWith('C_X', 'over to you', undefined, pairedAuthorIdentity)
    expect(res.post).toEqual({ platform: 'slack', integrationId: 'int-1', channel: 'C_X', thread: null, ts: 'ts-123' })
    expect(recorded).toEqual([{ channel: 'C_X', thread: 'ts-123', text: 'over to you', ts: 'ts-123' }])
    // The peer is woken INTO the post's ts, and the post ts is carried through as the wake's
    // transcriptTs so the wake row collapses onto the recorded post's PK (no duplicate hand-off).
    expect(calls[0]).toMatchObject({ toAgentId: 'peer-1', channel: 'C_X', thread: 'ts-123', transcriptTs: 'ts-123' })
    // §3.2: BOTH halves carry the SAME minted id — that identity is the entire basis for
    // the target recognizing them as one delivery, so assert they actually match rather
    // than that each is merely present.
    const postedId = (gw.postMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![3] as {
      response?: { agentCallDeliveryId?: string }
    }
    expect(postedId.response?.agentCallDeliveryId).toBeTruthy()
    expect(calls[0]!.agentCallDeliveryId).toBe(postedId.response?.agentCallDeliveryId)
  })

  it('channel + toAgent self posts a paired ROOT message and wakes the caller without allowSelf', async () => {
    const { deps: d, calls, gw } = wakeDeps()
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: 'bot-a', channel: 'C_X', message: 'continue here' },
      d
    )) as {
      ok: boolean
      wake?: { delivered: boolean }
      post?: { channel: string; thread: string | null; ts: string }
    }

    expect(res).toMatchObject({
      ok: true,
      wake: { delivered: true },
      post: { channel: 'C_X', thread: null, ts: 'ts-123' }
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      callerAgentId: 'bot-a',
      toAgentId: 'bot-a',
      channel: 'C_X',
      thread: 'ts-123',
      transcriptTs: 'ts-123'
    })
    expect(calls[0]).not.toHaveProperty('postless')

    const postedIdentity = (gw.postMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![3] as {
      response?: { mentionedAgentIds?: string[]; agentCallDeliveryId?: string }
    }
    expect(postedIdentity.response?.mentionedAgentIds).toEqual(['bot-a'])
    expect(postedIdentity.response?.agentCallDeliveryId).toBeTruthy()
    expect(calls[0]!.agentCallDeliveryId).toBe(postedIdentity.response?.agentCallDeliveryId)
  })

  it('does not authorize a self wake when the gateway returns no provider message id', async () => {
    const gw = fakeGateway({ postMessage: vi.fn(async () => undefined) })
    const { deps: d, calls } = wakeDeps({ gatewayFor: () => gw })
    d.messageAgent = async (req) => {
      calls.push(req)
      return { delivered: false, reason: 'self' } as MessageAgentResult
    }

    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: 'bot-a', channel: 'C_X', message: 'continue here' },
      d
    )) as { wake?: { delivered: boolean; reason?: string }; post?: { ts: string } }

    expect(res.post?.ts).toBe('local-0')
    expect(res.wake).toEqual({ delivered: false, reason: 'self' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).not.toHaveProperty('thread')
    expect(calls[0]).not.toHaveProperty('transcriptTs')
    expect(calls[0]).not.toHaveProperty('agentCallDeliveryId')
  })

  it('mints NO pairing id for a postless wake or a bare channel post', async () => {
    // §3.2: the id means "a visible post accompanies this wake". Stamping it on a bare
    // channel post would make ingress hold that post for an internal envelope that is
    // never coming, and it would expire as a spurious delivery failure.
    const postless = wakeDeps()
    await executeTool(ctx, 'sendMessage', { action: 'callAgent', toAgent: 'peer-1', message: 'quietly' }, postless.deps)
    expect(postless.calls[0]!.agentCallDeliveryId).toBeUndefined()

    const bare = wakeDeps()
    await executeTool(ctx, 'sendMessage', { action: 'postMessage', channel: 'C_X', message: 'fyi' }, bare.deps)
    expect(bare.gw.postMessage).toHaveBeenCalledWith('C_X', 'fyi', undefined, authorIdentity)
  })

  it('rejects `thread` on an agent target — the in-thread form is gone', async () => {
    // §2.2: `toAgent + channel + thread` is invalid. To reach a peer in the thread you are
    // already in, @-mention it in your ordinary reply (§2.1).
    const { deps: d, calls, gw } = wakeDeps()
    await expect(
      executeTool(
        ctx,
        'sendMessage',
        { action: 'callAgent', toAgent: 'peer-1', channel: 'C_X', thread: '222.2', message: 'ping' },
        d
      )
    ).rejects.toThrow(/thread/)
    expect(gw.postMessage).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it('renders the target’s exact mention into the channel-root post', async () => {
    // §3.2: the visible half of a paired call names its recipient, so a human reading the
    // channel sees who it is for and the peer is addressed in the body — not only in
    // metadata. The address comes from the daemon's directory, never from model text.
    const {
      deps: d,
      calls,
      gw
    } = wakeDeps({
      mentionAddressFor: ({ agentId, channel }) =>
        agentId === 'peer-1' && channel === 'C_X' ? '<@U01PEER>' : undefined
    })
    await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: 'peer-1', channel: 'C_X', message: 'ping' },
      d
    )
    expect(gw.postMessage).toHaveBeenCalledWith('C_X', '<@U01PEER> ping', undefined, pairedAuthorIdentity)
    // The wake anchors to the post's own ts, and carries it so the two collapse onto one
    // transcript row rather than duplicating the hand-off.
    expect(calls[0]).toMatchObject({ toAgentId: 'peer-1', channel: 'C_X', thread: 'ts-123', transcriptTs: 'ts-123' })
  })

  it('still posts and wakes when the target has no address in that conversation', async () => {
    // A peer with no platform presence there (or a shared bot with no slug) simply gets an
    // unmentioned post plus its internal wake — the delivery happens, it is only less legible.
    const { deps: d, calls, gw } = wakeDeps({ mentionAddressFor: () => undefined })
    await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: 'peer-1', channel: 'C_X', message: 'ping' },
      d
    )
    expect(gw.postMessage).toHaveBeenCalledWith('C_X', 'ping', undefined, pairedAuthorIdentity)
    expect(calls[0]).toMatchObject({ toAgentId: 'peer-1', transcriptTs: 'ts-123' })
  })

  it('a wake that preflight rejects leaves NO visible post (but still runs the wake)', async () => {
    // preflightWake reports the wake will be refused (e.g. not_allowed). The channel post must be
    // skipped so no misleading hand-off is left; messageAgent still runs (it re-checks and returns
    // the typed reason — stubbed here to just record the call).
    const { deps: d, calls, gw } = wakeDeps({ preflightWake: () => 'not_allowed' })
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: 'peer-1', channel: 'C_X', message: 'nope' },
      d
    )) as {
      ok: boolean
      wake?: unknown
      post?: unknown
    }
    expect(gw.postMessage).not.toHaveBeenCalled()
    expect(res.post).toBeUndefined()
    expect(res.wake).toBeDefined()
    // The wake ran, and with the post skipped it carries no transcriptTs.
    expect(calls[0]).toMatchObject({ toAgentId: 'peer-1', channel: 'C_X' })
    expect(calls[0]!.transcriptTs).toBeUndefined()
  })

  it('posts a webchat caller’s channel call on the named platform and wakes the peer there', async () => {
    const webchat: SessionContext = {
      ...ctx,
      platform: 'webchat',
      integrationId: undefined,
      channel: 'conv-1',
      thread: 'webchat:conv-1',
      deliveryThread: 'webchat:conv-1'
    }
    const { deps: d, calls, gw } = wakeDeps()
    const res = (await executeTool(
      webchat,
      'sendMessage',
      { action: 'callAgent', toAgent: 'peer-1', channel: 'C_X', platform: 'slack', message: 'over to you' },
      d
    )) as { post?: { platform: string; channel: string } }
    expect(gw.postMessage).toHaveBeenCalledTimes(1)
    expect(res.post).toMatchObject({ platform: 'slack', integrationId: 'int-1', channel: 'C_X' })
    // The caller stays on its webchat session; only the wake's coordinate moves to Slack.
    expect(calls[0]).toMatchObject({
      platform: 'webchat',
      targetPlatform: 'slack',
      callerChannel: 'conv-1',
      callerThread: 'webchat:conv-1',
      channel: 'C_X',
      thread: 'ts-123',
      transcriptTs: 'ts-123'
    })
  })

  it('names the agent’s platforms when a channel call defaults to one it has no bot on', async () => {
    const webchat: SessionContext = { ...ctx, platform: 'webchat', integrationId: undefined, channel: 'conv-1' }
    const { deps: d, calls, gw } = wakeDeps()
    await expect(
      executeTool(
        webchat,
        'sendMessage',
        { action: 'callAgent', toAgent: 'peer-1', channel: 'C_X', message: 'over to you' },
        d
      )
    ).rejects.toThrow('this agent has no webchat integration; its platforms are Slack — pass `platform`')
    expect(gw.postMessage).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it('leaves a same-platform channel call without a target platform', async () => {
    const { deps: d, calls } = wakeDeps()
    await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: 'peer-1', channel: 'C_X', platform: 'slack', message: 'over to you' },
      d
    )
    expect(calls[0]).not.toHaveProperty('targetPlatform')
  })

  it('rejects attacker-supplied identity fields instead of honoring them', async () => {
    const { deps: d, calls } = wakeDeps()
    await expect(
      executeTool(
        ctx,
        'sendMessage',
        {
          action: 'callAgent',
          toAgent: 'peer-1',
          channel: 'C_OTHER',
          message: 'help',
          callerAgentId: 'victim',
          platform: 'telegram'
        },
        d
      )
    ).rejects.toThrow(/action `callAgent` does not accept `callerAgentId`/)
    expect(calls).toHaveLength(0)
  })

  it('anchors a POSTLESS wake to the caller’s own session coordinates', async () => {
    // §3.1: with no `channel`, the call is postless and its child session is headless. The
    // coordinates come from the TRUSTED caller session — a channel the model named is not
    // evidence the caller may reach it, so it never becomes the child's key.
    const { deps: d, calls, gw } = wakeDeps()
    await executeTool(ctx, 'sendMessage', { action: 'callAgent', toAgent: 'peer-1', message: 'x' }, d)
    expect(gw.postMessage).not.toHaveBeenCalled()
    expect(calls[0]).toMatchObject({ toAgentId: 'peer-1', channel: ctx.channel, thread: ctx.thread })
    expect(calls[0]!.transcriptTs).toBeUndefined()
  })

  it.each([
    { extra: {}, label: 'empty target' },
    { extra: { platform: 'slack' }, label: 'platform-only target' }
  ])('rejects $label before dispatch and returns repairable target examples', async ({ extra }) => {
    const { deps: d } = wakeDeps()
    await expect(executeTool(ctx, 'sendMessage', { action: 'postMessage', ...extra, message: 'x' }, d)).rejects.toThrow(
      /action `postMessage` requires `toUser` or `channel`.*getToolGuide/
    )
  })

  it('toUser plus channel is the channel-root form: posts a root @-mention', async () => {
    const { deps: d, gw } = wakeDeps()
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'postMessage', toUser: 'U1', channel: 'C1', message: 'private' },
      d
    )) as {
      post?: { channel: string; thread: string | null }
    }
    expect(gw.postMessage).toHaveBeenCalledWith('C1', '<@U1> private', undefined, authorIdentity)
    expect(res.post).toMatchObject({ channel: 'C1', thread: null })
  })

  it('toUser array plus channel posts one message mentioning every listed user', async () => {
    const { deps: d, gw, recorded } = wakeDeps()
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'postMessage', toUser: ['U1', '<@U2>'], channel: 'C1', message: 'please review' },
      d
    )) as { post?: { channel: string; thread: string | null } }
    expect(gw.postMessage).toHaveBeenCalledWith('C1', '<@U1> <@U2> please review', undefined, authorIdentity)
    expect(recorded.at(-1)).toMatchObject({ channel: 'C1', text: '<@U1> <@U2> please review' })
    expect(res.post).toMatchObject({ channel: 'C1', thread: null })
  })

  it('rejects `thread` on a toUser target — there is no visible in-thread form', async () => {
    const { deps: d, gw } = wakeDeps()
    await expect(
      executeTool(
        ctx,
        'sendMessage',
        { action: 'postMessage', toUser: ['U1', 'U2'], channel: 'C1', thread: '222.2', message: 'please' },
        d
      )
    ).rejects.toThrow(/thread/)
    expect(gw.postMessage).not.toHaveBeenCalled()
  })

  it('rejects a toUser array without channel instead of treating it as a group DM', async () => {
    const { deps: d, gw } = wakeDeps()
    await expect(
      executeTool(ctx, 'sendMessage', { action: 'postMessage', toUser: ['U1', 'U2'], message: 'x' }, d)
    ).rejects.toThrow(/array requires `channel`/)
    expect(gw.postMessage).not.toHaveBeenCalled()
  })

  it.each([
    { toUser: [], label: 'empty array' },
    { toUser: ['U1', ''], label: 'empty member id' },
    { toUser: ['U1', 42], label: 'non-string member id' },
    { toUser: ['U1', '<@U1>'], label: 'duplicate member id' }
  ])('rejects an invalid toUser $label before posting', async ({ toUser }) => {
    const { deps: d, gw } = wakeDeps()
    await expect(
      executeTool(ctx, 'sendMessage', { action: 'postMessage', toUser, channel: 'C1', message: 'x' }, d)
    ).rejects.toThrow(/toUser/)
    expect(gw.postMessage).not.toHaveBeenCalled()
  })

  it('rejects `thread` on a toUser DM', async () => {
    const { deps: d } = wakeDeps()
    await expect(
      executeTool(ctx, 'sendMessage', { action: 'postMessage', toUser: 'U1', thread: '222.2', message: 'x' }, d)
    ).rejects.toThrow(/thread/)
  })

  it('rejects mixing toAgent and toUser in one call', async () => {
    const { deps: d } = wakeDeps()
    await expect(
      executeTool(ctx, 'sendMessage', { action: 'callAgent', toAgent: 'peer-1', toUser: 'U1', message: 'x' }, d)
    ).rejects.toThrow(/action `callAgent` does not accept `toUser`/)
  })

  it.each([
    { args: { action: 'replyToSession', messageId: 'msg-1', channel: 'C1' }, label: 'reply + channel' },
    { args: { action: 'postMessage', toUser: 'U1', correlationId: 'o1.0' }, label: 'user + correlation' },
    { args: { action: 'callAgent', toAgent: 'peer-1', channel: 'C1', thread: '1.1' }, label: 'agent + thread' },
    { args: { action: 'postMessage', channel: 'C1', correlationId: 'o1.0' }, label: 'channel + correlation' }
  ])('rejects mixed fields on a $label instead of silently ignoring them', async ({ args }) => {
    const { deps: d } = wakeDeps()
    await expect(executeTool(ctx, 'sendMessage', { ...args, message: 'x' }, d)).rejects.toThrow(/does not accept/)
  })

  it('messageId is a reply routed to deps.replyToSession', async () => {
    const replyCalls: ReplyToSessionReq[] = []
    const d = makeDeps({
      gatewayFor: () => {
        throw new Error('gatewayFor must not be called for a SessionTarget reply')
      },
      messageAgent: async () => {
        throw new Error('messageAgent must not be called for a SessionTarget reply')
      },
      replyToSession: async (req) => {
        replyCalls.push(req)
        return { delivered: true, targetSession: 'origin-key', inReplyTo: req.messageId }
      }
    })
    const res = await executeTool(
      ctx,
      'sendMessage',
      { action: 'replyToSession', messageId: 'msg-1', message: 'done' },
      d
    )
    // The ReplyToSessionResult is returned verbatim (NOT wrapped in { ok, wake, post }).
    expect(res).toEqual({ delivered: true, targetSession: 'origin-key', inReplyTo: 'msg-1' })
    expect(replyCalls[0]).toEqual({
      callerAgentId: 'bot-a',
      platform: 'slack',
      callerChannel: 'C_CURRENT',
      callerThread: '111.1',
      messageId: 'msg-1',
      text: 'done'
    })
  })

  it('refuses a reply addressed by sessionId, or without messageId, before any delivery', async () => {
    const replyToSession = vi.fn()
    const d = makeDeps({ replyToSession })
    for (const args of [{ sessionId: 'sess-1' }, {}, { messageId: '' }, { messageId: null }]) {
      await expect(
        executeTool(ctx, 'sendMessage', { action: 'replyToSession', ...args, message: 'done' }, d)
      ).rejects.toThrow(
        /requires `messageId`.*Reply with the id of the message you are answering, shown with that message/s
      )
    }
    await expect(
      executeTool(ctx, 'sendMessage', { action: 'replyToSession', sessionId: 'sess-1', message: 'done' }, d)
    ).rejects.toThrow(/does not accept `sessionId`/)
    expect(replyToSession).not.toHaveBeenCalled()
  })

  it('rejects a correlationId on a SessionTarget reply as an unknown argument', async () => {
    const replyToSession = vi.fn()
    const d = makeDeps({ replyToSession })
    await expect(
      executeTool(
        ctx,
        'sendMessage',
        { action: 'replyToSession', messageId: 'msg-1', correlationId: 'o1.0', message: 'done' },
        d
      )
    ).rejects.toThrow(/action `replyToSession` does not accept `correlationId`/)
    expect(replyToSession).not.toHaveBeenCalled()
  })

  // The woken peer runs in its own session; the caller needs its id to follow the work it just
  // delegated (viewSessionStatus). Only an ADMITTED wake opened one.
  it('returns the woken session as childSessionId', async () => {
    const { deps: d } = wakeDeps()
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: 'peer-1', message: 'go' },
      d
    )) as {
      childSessionId?: string
      wake?: { targetSession: string }
    }
    expect(res.childSessionId).toBe(res.wake!.targetSession)
  })

  it('tells a needsReply caller to finish the current turn and wait instead of retrying', async () => {
    const { deps: d } = wakeDeps()
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: { agentId: 'peer-1', needsReply: true }, message: 'go' },
      d
    )) as Record<string, any>
    expect(res.reply).toEqual({ requested: true, state: 'awaiting' })
    expect(res.nextAction).toBe('finish-turn-and-wait')
    expect(res.message).toMatch(/End this turn.*do not retry/i)
  })

  it('omits childSessionId when the wake was refused — nothing was opened', async () => {
    const { deps: d } = wakeDeps({
      messageAgent: async () => ({ delivered: false, targetSession: 'slack:C:root:peer-1', reason: 'not_allowed' })
    })
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: 'peer-1', message: 'go' },
      d
    )) as {
      childSessionId?: string
      wake?: { reason?: string }
    }
    expect(res.childSessionId).toBeUndefined()
    expect(res.wake?.reason).toBe('not_allowed')
  })

  it('omits childSessionId for a plain channel post — a post is not a delegated session', async () => {
    const { deps: d } = wakeDeps()
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'postMessage', channel: 'C_X', message: 'fyi' },
      d
    )) as {
      childSessionId?: string
    }
    expect(res.childSessionId).toBeUndefined()
  })

  it('accepts the object toAgent form and forwards needsReply as trusted request metadata', async () => {
    const { deps: d, calls } = wakeDeps()
    await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: { agentId: 'peer-1', needsReply: true }, message: 'take this over' },
      d
    )
    expect(calls[0]!.toAgentId).toBe('peer-1')
    expect(calls[0]!.needsReply).toBe(true)
    // needsReply must NOT leak into the delivered text — it becomes a standing directive on the
    // child's session instead, which the daemon owns.
    expect(calls[0]!.text).toBe('take this over')
  })

  it('leaves needsReply absent for the bare-string form and for an explicit false', async () => {
    const { deps: d, calls } = wakeDeps()
    await executeTool(ctx, 'sendMessage', { action: 'callAgent', toAgent: 'peer-1', message: 'a' }, d)
    await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: { agentId: 'peer-1', needsReply: false }, message: 'b' },
      d
    )
    expect(calls[0]!.needsReply).toBeUndefined()
    expect(calls[1]!.needsReply).toBeUndefined()
  })

  it.each(['true', 'True', 'TRUE', 'tRuE'])('normalizes string needsReply=%s to true', async (needsReply) => {
    const { deps: d, calls } = wakeDeps()
    await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: { agentId: 'peer-1', needsReply }, message: 'report back' },
      d
    )
    expect(calls[0]).toMatchObject({ toAgentId: 'peer-1', needsReply: true })
  })

  it.each(['false', 'False', 'FALSE', 'fAlSe'])('normalizes string needsReply=%s to false', async (needsReply) => {
    const { deps: d, calls } = wakeDeps()
    await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: { agentId: 'peer-1', needsReply }, message: 'fire and forget' },
      d
    )
    expect(calls[0]!.needsReply).toBeUndefined()
  })

  it('parses a JSON-stringified structured toAgent target', async () => {
    const { deps: d, calls } = wakeDeps()
    await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: '{"agentId":"peer-1","needsReply":"True"}', message: 'report back' },
      d
    )
    expect(calls[0]).toMatchObject({ toAgentId: 'peer-1', needsReply: true })
  })

  it('the object toAgent form still composes with a visible channel post', async () => {
    const { deps: d, calls, gw } = wakeDeps()
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: { agentId: 'peer-1', needsReply: true }, channel: 'C_X', message: 'over to you' },
      d
    )) as { post?: { ts: string }; childSessionId?: string }
    expect(gw.postMessage).toHaveBeenCalled()
    expect(res.post?.ts).toBe('ts-123')
    expect(calls[0]).toMatchObject({ toAgentId: 'peer-1', channel: 'C_X', thread: 'ts-123', needsReply: true })
    expect(res.childSessionId).toBe('slack:C_X:ts-123:peer-1')
  })

  it.each([
    { toAgent: {}, label: 'an object with no agentId' },
    { toAgent: { agentId: 'peer-1', urgent: true }, label: 'an unknown option' },
    { toAgent: { agentId: 'peer-1', needsReply: 'yes' }, label: 'an unsupported string needsReply' },
    { toAgent: ['peer-1'], label: 'an array' },
    { toAgent: 42, label: 'a number' }
  ])('rejects $label for toAgent instead of silently dropping it', async ({ toAgent }) => {
    const { deps: d, calls } = wakeDeps()
    await expect(executeTool(ctx, 'sendMessage', { action: 'callAgent', toAgent, message: 'x' }, d)).rejects.toThrow()
    expect(calls).toHaveLength(0)
  })

  it.each(['{', '{"agentId":"peer-1"', '{"agentId":"peer-1","needsReply":"maybe"}'])(
    'rejects malformed or ambiguous JSON-stringified toAgent: %s',
    async (toAgent) => {
      const { deps: d, calls } = wakeDeps()
      await expect(executeTool(ctx, 'sendMessage', { action: 'callAgent', toAgent, message: 'x' }, d)).rejects.toThrow()
      expect(calls).toHaveLength(0)
    }
  )
})

// viewSessionStatus is the read counterpart of a SessionTarget reply: the identity + coords come
// from the trusted SessionContext and only `sessionId` is model input. ops.ts owns the argument
// contract and the deliberately-indistinguishable unknown/not-yours error; the daemon owns the
// lineage check itself (see daemon-message-agent.test.ts).
describe('executeTool: viewSessionStatus', () => {
  const childStatus = {
    sessionId: 'slack:C_X:ts-1:peer-1',
    agentId: 'peer-1',
    status: 'in-progress' as const,
    state: 'prompting' as const,
    updatedAt: 5,
    reply: { requested: true, state: 'awaiting' as const },
    nextAction: 'finish-turn-and-wait' as const,
    message: 'Message delivered; end this turn and wait.'
  }

  it('passes the trusted caller coords and returns the daemon status verbatim', async () => {
    const calls: SessionStatusReq[] = []
    const d = makeDeps({
      viewSessionStatus: async (req) => {
        calls.push(req)
        return childStatus
      }
    })
    const res = await executeTool(ctx, 'viewSessionStatus', { sessionId: 'slack:C_X:ts-1:peer-1' }, d)
    expect(res).toEqual(childStatus)
    expect(calls[0]).toEqual({
      callerAgentId: 'bot-a',
      platform: 'slack',
      callerChannel: 'C_CURRENT',
      callerThread: '111.1',
      sessionId: 'slack:C_X:ts-1:peer-1'
    })
  })

  it('surfaces an unauthorized/unknown session as one error that does not confirm existence', async () => {
    const d = makeDeps({ viewSessionStatus: async () => null })
    for (const args of [{ sessionId: 'someone-elses' }, { taskId: 'someone-elses' }])
      await expect(executeTool(ctx, 'viewSessionStatus', args, d)).rejects.toThrow(
        /not a task or session started by this session/
      )
  })

  it('reads a task by its taskId as it reads a called session by its sessionId', async () => {
    const seen: string[] = []
    const d = makeDeps({
      viewSessionStatus: async (req: { sessionId: string }) => {
        seen.push(req.sessionId)
        return null
      }
    } as never)
    await expect(executeTool(ctx, 'viewSessionStatus', { taskId: 'task-1' }, d)).rejects.toThrow()
    expect(seen).toEqual(['task-1'])
  })

  it('requires exactly one of taskId or sessionId', async () => {
    const d = makeDeps({
      viewSessionStatus: async () => {
        throw new Error('must not be called without exactly one handle')
      }
    })
    for (const args of [{}, { taskId: 't-1', sessionId: 's-1' }])
      await expect(executeTool(ctx, 'viewSessionStatus', args, d)).rejects.toThrow(
        /pass exactly one of `taskId` \(a task this session started\) or `sessionId`/
      )
    await expect(executeTool(ctx, 'viewSessionStatus', { taskId: '' }, d)).rejects.toThrow(
      /missing required string argument: taskId/
    )
  })

  it('reports unavailability when the daemon does not supply the callback (chat CLI)', async () => {
    const d = makeDeps()
    delete (d as Partial<OpsDeps>).viewSessionStatus
    await expect(executeTool(ctx, 'viewSessionStatus', { sessionId: 'x' }, d)).rejects.toThrow(/unavailable/)
  })
})

describe('executeTool: submitCodeReview', () => {
  it('takes agent/session identity from trusted context and passes only semantic review input', async () => {
    const submitCodeReview = vi.fn(async () => ({
      state: 'submitted' as const,
      reviewId: '99',
      event: 'REQUEST_CHANGES' as const,
      verdict: 'fail' as const,
      commitId: 'a'.repeat(40)
    }))
    const { deps: d } = deps(fakeGateway())
    d.submitCodeReview = submitCodeReview

    const result = await executeTool(
      ctx,
      'submitCodeReview',
      {
        // These attacker-supplied target fields are ignored.
        repoFullName: 'evil/repo',
        pullNumber: 1,
        agentId: 'victim',
        event: 'REQUEST_CHANGES',
        verdict: 'fail',
        body: 'Please fix this.',
        comments: [{ path: 'src/a.ts', body: 'Bug here.', line: 9, side: 'RIGHT' }]
      },
      d
    )

    expect(result).toMatchObject({ state: 'submitted', reviewId: '99' })
    expect(submitCodeReview).toHaveBeenCalledWith({
      agentId: 'bot-a',
      platform: 'slack',
      channel: 'C_CURRENT',
      thread: '111.1',
      event: 'REQUEST_CHANGES',
      verdict: 'fail',
      body: 'Please fix this.',
      comments: [{ path: 'src/a.ts', body: 'Bug here.', line: 9, side: 'RIGHT' }]
    })
  })

  it('fails closed when no review effect boundary is wired', async () => {
    const { deps: d } = deps(fakeGateway())
    await expect(
      executeTool(ctx, 'submitCodeReview', { event: 'COMMENT', verdict: 'neutral', body: 'note' }, d)
    ).rejects.toThrow(/unavailable/)
  })

  it('still dispatches the pre-promotion `submitGithubReview` name to the same entry', async () => {
    const submitCodeReview = vi.fn(async () => ({ provider: 'gitlab', state: 'submitted' }))
    const { deps: d } = deps(fakeGateway())
    d.submitCodeReview = submitCodeReview
    await executeTool(ctx, 'submitGithubReview', { event: 'COMMENT', verdict: 'neutral', body: 'note' }, d)
    expect(submitCodeReview).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'bot-a', event: 'COMMENT', verdict: 'neutral', body: 'note' })
    )
  })

  it('validates inline coordinates before calling the effect boundary', async () => {
    const submitCodeReview = vi.fn()
    const { deps: d } = deps(fakeGateway())
    d.submitCodeReview = submitCodeReview
    await expect(
      executeTool(
        ctx,
        'submitCodeReview',
        {
          event: 'COMMENT',
          verdict: 'neutral',
          body: 'note',
          comments: [{ path: 'x.ts', body: 'bad line', line: 0, side: 'RIGHT' }]
        },
        d
      )
    ).rejects.toThrow(/positive integer/)
    expect(submitCodeReview).not.toHaveBeenCalled()
  })

  // A malformed entry must name its own INDEX — that is the whole repair instruction for a
  // model holding a long batch, so the number has to survive the argument-schema plumbing.
  it.each([
    {
      tool: 'submitCodeReview',
      args: {
        event: 'COMMENT',
        verdict: 'neutral',
        body: 'note',
        comments: [{ path: 'x.ts', body: 'b', line: 1, side: 'LEFT' }, 'nope']
      },
      expected: 'comments[1] must be an object'
    },
    {
      tool: 'replyGithubReviewThreads',
      args: { replies: [{ threadRootCommentId: '1', body: 'ok' }, 7] },
      expected: 'replies[1] must be an object'
    }
  ])('$tool names the offending entry by index', async ({ tool, args, expected }) => {
    const { deps: d } = deps(fakeGateway())
    d.submitCodeReview = vi.fn()
    d.replyGithubReviewThreads = vi.fn()
    await expect(executeTool(ctx, tool, args, d)).rejects.toThrow(expected)
  })
})

describe('executeTool: startCodeReview', () => {
  it('names the turn only by trusted session identity, whatever the model passes', async () => {
    const startCodeReview = vi.fn(async () => ({ state: 'started' as const, note: 'in progress' }))
    const { deps: d } = deps(fakeGateway())
    d.startCodeReview = startCodeReview

    // An attacker-supplied target is not an argument this tool has.
    const result = await executeTool(ctx, 'startCodeReview', { repoFullName: 'evil/repo', pullNumber: 1 }, d)

    expect(result).toEqual({ state: 'started', note: 'in progress' })
    expect(startCodeReview).toHaveBeenCalledWith({
      agentId: 'bot-a',
      platform: 'slack',
      channel: 'C_CURRENT',
      thread: '111.1'
    })
  })

  it('fails closed on a daemon with no review seam', async () => {
    const { deps: d } = deps(fakeGateway())
    await expect(executeTool(ctx, 'startCodeReview', {}, d)).rejects.toThrow('formal code reviews are unavailable')
  })
})

describe('executeTool: replyGithubReviewThreads', () => {
  it('takes session identity from trusted context and validates decimal roots', async () => {
    const replyGithubReviewThreads = vi.fn(async () => ({
      replies: [{ threadRootCommentId: '123', state: 'published' as const, commentId: '999' }]
    }))
    const { deps: d } = deps(fakeGateway())
    d.replyGithubReviewThreads = replyGithubReviewThreads

    await expect(
      executeTool(
        ctx,
        'replyGithubReviewThreads',
        {
          repo: 'evil/repo',
          number: 1,
          replies: [{ threadRootCommentId: '123', body: 'Fixed in the latest push.' }]
        },
        d
      )
    ).resolves.toMatchObject({ replies: [{ commentId: '999' }] })
    expect(replyGithubReviewThreads).toHaveBeenCalledWith({
      agentId: 'bot-a',
      platform: 'slack',
      channel: 'C_CURRENT',
      thread: '111.1',
      replies: [{ threadRootCommentId: '123', body: 'Fixed in the latest push.' }]
    })

    await expect(
      executeTool(
        ctx,
        'replyGithubReviewThreads',
        {
          replies: [{ threadRootCommentId: '01', body: 'bad target' }]
        },
        d
      )
    ).rejects.toThrow(/positive decimal string/)
  })
})

describe('executeTool: platform session tools', () => {
  it('refuses native reports from a headless turn before any publication', async () => {
    const postBlocks = vi.fn(async () => '1.001')
    const d = makeDeps({
      sessionToolConnectionFor: () => ({ postBlocks }),
      shareTarget: () => ({ ok: false, reason: 'headless' })
    })
    await expect(
      executeTool(ctx, 'presentSlackReport', { title: 'Report', sections: [{ title: 'Details', text: 'Done' }] }, d)
    ).rejects.toThrow('no visible conversation')
    expect(postBlocks).not.toHaveBeenCalled()
  })

  it('records native reports in the live delivery thread with finalized authorship and the current hop', async () => {
    const postBlocks = vi.fn(async (..._args: unknown[]) => '1.001')
    const recordOutbound = vi.fn(async () => undefined)
    const d = makeDeps({
      recordOutbound,
      sessionToolConnectionFor: () => ({ postBlocks }),
      deliveryThreadNow: () => '2.002',
      currentHopCount: () => 2,
      shareTarget: () => ({ ok: true, platform: ctx.platform, channel: ctx.channel, thread: '2.002' })
    })
    await executeTool(ctx, 'presentSlackReport', { title: 'Report', sections: [{ title: 'Details', text: 'Done' }] }, d)
    expect(postBlocks.mock.calls[0]![3]).toBe('2.002')
    expect(postBlocks.mock.calls[0]![4]).toMatchObject({
      agentAuthorId: ctx.agentId,
      response: { deliveryState: 'final', hopCount: 2 }
    })
    expect(recordOutbound).toHaveBeenCalledWith(
      ctx,
      ctx.channel,
      '2.002',
      expect.stringContaining('Report'),
      '1.001',
      ctx.integrationId
    )
  })

  const linearCtx: SessionContext = {
    ...ctx,
    platform: 'linear',
    integrationId: 'int-ln',
    channel: 'org-uuid',
    thread: 'session-uuid',
    integrations: [{ id: 'int-ln', platform: 'linear' }]
  }

  it('routes a Linear tool to the platform’s own dispatch through the session’s connection', async () => {
    const request = vi.fn(async () => ({ teams: { nodes: [{ id: 't-1', key: 'ENG', name: 'Engineering' }] } }))
    const d = makeDeps({ sessionToolConnectionFor: () => ({ request }) })
    const res = await executeTool(linearCtx, 'listTeams', {}, d)
    expect(request).toHaveBeenCalledTimes(1)
    expect(res).toEqual({ teams: [{ key: 'ENG', name: 'Engineering', id: 't-1' }] })
  })

  it('refuses the tool from a session on any other platform, before touching a connection', async () => {
    const sessionToolConnectionFor = vi.fn(() => ({ request: vi.fn() }))
    const d = makeDeps({ sessionToolConnectionFor })
    await expect(executeTool(ctx, 'listTeams', {}, d)).rejects.toThrow(/only available in a Linear session/)
    expect(sessionToolConnectionFor).not.toHaveBeenCalled()
  })

  it('never falls back to the reply-surface registry, which omits Linear by design', async () => {
    // A daemon that wires only `gatewayFor` — even one answering a Linear-shaped connection —
    // has not wired these tools: the reply registry is the wrong lookup, not a fallback.
    const gatewayFor = vi.fn(() => ({ ...fakeGateway(), request: vi.fn() }) as unknown as MessageGateway)
    const d = makeDeps({ gatewayFor })
    await expect(executeTool(linearCtx, 'listTeams', {}, d)).rejects.toThrow(/not wired on this daemon/)
    expect(gatewayFor).not.toHaveBeenCalled()
  })

  it('names the missing connection when the Linear session has none live', async () => {
    const d = makeDeps({ sessionToolConnectionFor: () => undefined })
    await expect(executeTool(linearCtx, 'getIssue', { issue: 'ENG-1' }, d)).rejects.toThrow(
      /no live Linear connection for integration int-ln/
    )
  })

  /** A Linear connection that answers the two calls a comment makes, recording the body posted. */
  const commenting = () => {
    const seen: { body?: string } = {}
    const request = vi.fn(async (query: string, variables: Record<string, unknown>) => {
      if (/IssueRef/.test(query)) return { issue: { id: 'i-1', identifier: 'ENG-1', team: { id: 't-1' } } }
      seen.body = (variables.input as { body: string }).body
      return { commentCreate: { success: true, comment: { id: 'c-1' } } }
    })
    return { request, seen }
  }

  it('hands the tool this turn’s footer identity, resolved against the trusted context', async () => {
    const { request, seen } = commenting()
    const sessionToolAttributionFor = vi.fn(async () => ({
      botName: 'agent-one',
      botUrl: 'https://console.example.test/agents/a1',
      runtime: 'Claude Code',
      model: 'opus-5',
      sessionUrl: 'https://console.example.test/sessions/s1'
    }))
    const d = makeDeps({ sessionToolConnectionFor: () => ({ request }), sessionToolAttributionFor })
    await executeTool(linearCtx, 'createIssueComment', { issue: 'ENG-1', body: 'shipped' }, d)
    // Resolved from the SESSION context, never from a tool argument.
    expect(sessionToolAttributionFor).toHaveBeenCalledWith(linearCtx)
    expect(seen.body).toBe(
      'shipped\n\nsent by [agent-one](https://console.example.test/agents/a1) (Claude Code · opus-5) · ' +
        '[open in session](https://console.example.test/sessions/s1)'
    )
  })

  it('leaves the comment unfootered when no attribution resolver is wired', async () => {
    const { request, seen } = commenting()
    const d = makeDeps({ sessionToolConnectionFor: () => ({ request }) })
    await executeTool(linearCtx, 'createIssueComment', { issue: 'ENG-1', body: 'shipped' }, d)
    expect(seen.body).toBe('shipped')
  })
})

describe('executeTool: searchPublicMessages', () => {
  const hit = {
    channel: 'C_CURRENT',
    channelName: 'general',
    messageTs: '100.1',
    text: 'we decided to ship',
    author: 'alice',
    authorId: 'U1',
    isBot: false,
    permalink: 'https://x/p1'
  }

  it('searches the bound conversation and passes the turn’s message as the authorization', async () => {
    const search = vi.fn(async () => ({ messages: [hit], nextCursor: 'page-2' }))
    const { deps: base } = deps(fakeGateway({ searchPublicMessages: search }))
    const d: OpsDeps = { ...base, searchOrigin: () => 'slack:C_CURRENT:99.9' }

    const res = (await executeTool(ctx, 'searchPublicMessages', { query: 'shipping decision', limit: 5 }, d)) as Record<
      string,
      unknown
    >

    // The channel is the session's, never the model's — there is no argument for it.
    expect(search).toHaveBeenCalledWith('shipping decision', { channel: 'C_CURRENT', limit: 5 }, 'slack:C_CURRENT:99.9')
    expect(res).toMatchObject({ platform: 'slack', query: 'shipping decision', messages: [hit], nextCursor: 'page-2' })
    // Stamped so the transcript recorder redacts the row — Slack forbids storing what this
    // API returns, and the note carries the same rule to the agent.
    expect(res.policy).toContain(EPHEMERAL_RESULT_MARKER)
  })

  // A cron or agent-to-agent turn has no originating message, so it has nothing to
  // authorize a search with. The adapter is what refuses; core simply passes undefined.
  it('passes undefined when no inbound message started the turn', async () => {
    const search = vi.fn(async () => ({ messages: [] }))
    const { deps: base } = deps(fakeGateway({ searchPublicMessages: search }))
    const d: OpsDeps = { ...base, searchOrigin: () => undefined }

    await executeTool(ctx, 'searchPublicMessages', { query: 'anything' }, d)
    expect(search).toHaveBeenCalledWith('anything', { channel: 'C_CURRENT' }, undefined)
  })

  it('resolves ISO bounds to the epoch seconds the provider takes, and refuses a bad one', async () => {
    const search = vi.fn(async () => ({ messages: [] }))
    const { deps: base } = deps(fakeGateway({ searchPublicMessages: search }))
    const d: OpsDeps = { ...base, searchOrigin: () => 'origin-1' }

    await executeTool(ctx, 'searchPublicMessages', { query: 'q', after: '2026-01-01T00:00:00Z' }, d)
    expect(search).toHaveBeenCalledWith(
      'q',
      { channel: 'C_CURRENT', after: Date.parse('2026-01-01T00:00:00Z') / 1000 },
      'origin-1'
    )

    await expect(executeTool(ctx, 'searchPublicMessages', { query: 'q', before: 'last tuesday' }, d)).rejects.toThrow(
      /before is not an ISO-8601 instant/
    )
  })

  // Slack documents `context_channel_id` as "scoping when applicable" without saying whether it
  // filters or only weights, so the tool cannot inherit its promise from the provider.
  // The provider reaches public channels workspace-wide and honours no narrowing, so a hit
  // from elsewhere is a real answer rather than something to hide. An earlier revision filtered
  // to the bound conversation and returned nothing at all in a DM or private channel.
  it('returns hits from other channels rather than filtering them away', async () => {
    const stray = { ...hit, channel: 'C_ELSEWHERE', text: 'a genuinely relevant hit next door' }
    const search = vi.fn(async () => ({ messages: [hit, stray] }))
    const { deps: base } = deps(fakeGateway({ searchPublicMessages: search }))
    const d: OpsDeps = { ...base, searchOrigin: () => 'origin-1' }

    const res = (await executeTool(ctx, 'searchPublicMessages', { query: 'q' }, d)) as { messages: unknown[] }
    expect(res.messages).toEqual([hit, stray])
  })

  it('refuses on a connection that does not offer search', async () => {
    const { deps: d } = deps(fakeGateway())
    await expect(executeTool(ctx, 'searchPublicMessages', { query: 'q' }, d)).rejects.toThrow(
      /message search is unavailable/
    )
  })
})

/** The ONE ask key "which of your bots on this platform?" travels under, shared by the gateway resolver and the history-backed reads so a tool that does both asks once. */
const ASK_KEY = 'integrationId.telegram'

/** The exact wire schema that key carries: a titled enum over the trusted session snapshot, and NO root key beyond the three codex's deny-unknown-fields re-parse accepts. */
const ASK_SCHEMA = {
  type: 'object',
  properties: {
    integrationId: {
      type: 'string',
      title: 'Telegram integration',
      description:
        'The bot this call acts as; a chat reached via one bot is not reachable by another, and neither is its observed history.',
      enum: ['tg-a', 'tg-b']
    }
  },
  required: ['integrationId']
}

// #1965 Gap A: the two history-backed reads answered an agent with more than one bot on the platform with an empty list plus a note naming an `integrationId` the model had no way to obtain. They ask the agent's own host instead, behind the same guard the send path uses, and keep that exact result when they cannot ask.
describe('executeTool: a history-backed read asks which bot (#1965 Gap A)', () => {
  // A Slack session whose agent ALSO has two Telegram bots: neither owns this conversation, so
  // "whose history?" has no trusted tiebreak — the one case the ask exists for.
  const crossPlatform: SessionContext = {
    ...ctx,
    integrations: [
      { id: 'int-1', platform: 'slack' },
      { id: 'tg-a', platform: 'telegram' },
      { id: 'tg-b', platform: 'telegram' }
    ]
  }
  const tg = { platform: 'telegram' }
  const observed = { channels: [{ id: '-100', name: 'team chat' }], users: [{ id: '55', name: '@bob' }] }
  /** The per-call port `McpControlServer` builds: this round's answers and nothing else. */
  const port = (answers: Record<string, AskAnswer> = {}) => ({ answer: (key: string) => answers[key] })
  const accept = (id: string) => ({ action: 'accept' as const, content: { integrationId: id } })

  /** A Telegram gateway that cannot enumerate its chats (the platform that drives this fallback). */
  function readDeps(over: Partial<OpsDeps> = {}) {
    const gw = fakeGateway({ listChannels: vi.fn(async () => []) })
    const observedChannels = vi.fn(async () => observed.channels)
    const observedUsers = vi.fn(async () => observed.users)
    const d: OpsDeps = {
      ...makeDeps({ gatewayFor: () => gw, now: () => 0 }),
      observedChannels,
      observedUsers,
      ...over
    }
    return { gw, observedChannels, observedUsers, d }
  }

  it('asks which bot instead of suppressing the answer, and reads no history on that round', async () => {
    const { observedUsers, d } = readDeps({ ask: port() })
    const err = await executeTool(crossPlatform, 'listKnownUsers', tg, d).then(
      () => undefined,
      (e: unknown) => e
    )
    expect(err).toBeInstanceOf(AskRequired)
    const ask = (err as AskRequired).ask
    expect(ask.key).toBe(ASK_KEY)
    // The enum is the trusted session snapshot, never tool input; no ROOT key beyond the three.
    expect(ask.requestedSchema).toEqual(ASK_SCHEMA)
    expect(observedUsers).not.toHaveBeenCalled()
  })

  it("reads the chosen bot's history on the round that carries the answer", async () => {
    const { observedUsers, d } = readDeps({ ask: port({ [ASK_KEY]: accept('tg-b') }) })
    expect(await executeTool(crossPlatform, 'listKnownUsers', tg, d)).toEqual({
      platform: 'telegram',
      integrationId: 'tg-b',
      users: observed.users
    })
    // The prerequisite this PR carries: without the third argument the answer would be inert.
    expect(observedUsers).toHaveBeenCalledWith('bot-a', 'telegram', 'tg-b')
  })

  // An old in-sandbox bridge declares no ask support, so `deps.ask` is absent there (image skew is the normal case); same fall-through for a decline and for an answer we never offered.
  it.each([
    ['no ask port at all', undefined],
    ['a decline', port({ [ASK_KEY]: { action: 'decline' } })],
    ['a cancel', port({ [ASK_KEY]: { action: 'cancel' } })],
    ['an answer naming a bot we never offered', port({ [ASK_KEY]: accept('tg-z') })]
  ])("keeps today's exact suppressed result on %s", async (_label, ask) => {
    const { observedUsers, d } = readDeps(ask ? { ask } : {})
    expect(await executeTool(crossPlatform, 'listKnownUsers', tg, d)).toEqual({
      platform: 'telegram',
      users: [],
      note: MULTI_INTEGRATION_NOTE
    })
    expect(observedUsers).not.toHaveBeenCalled()
  })

  // A human answered and that bot simply has no history: say so, or the model reads a bare `[]` as a mis-specified call, re-calls the tool, and a second identical card reaches the same human.
  it("reports an empty human-chosen read as that bot's own empty history", async () => {
    const { d } = readDeps({
      ask: port({ [ASK_KEY]: accept('tg-b') }),
      observedUsers: async () => []
    })
    const res = (await executeTool(crossPlatform, 'listKnownUsers', tg, d)) as Record<string, unknown>
    expect(res).toMatchObject({ platform: 'telegram', integrationId: 'tg-b', users: [] })
    expect(res.note).toMatch(/`tg-b` Telegram bot has no observed history/)
    expect(res.note).not.toBe(MULTI_INTEGRATION_NOTE)
  })

  // THE REPLAY RULE: the answer arrives on a fresh tool call that re-runs the whole handler. The ask now sits in `resolveGatewayForPlatform`, ABOVE the live enumeration, so the asking round spends no platform call at all and the answering round spends exactly one — on the bot the human named.
  it('spends exactly one live enumeration across the asking and the answering round', async () => {
    const answers: Record<string, AskAnswer> = {}
    const { gw, observedChannels, d } = readDeps({ ask: { answer: (key: string) => answers[key] } })

    await expect(executeTool(crossPlatform, 'listChannels', tg, d)).rejects.toBeInstanceOf(AskRequired)
    expect(gw.listChannels).not.toHaveBeenCalled()
    expect(observedChannels).not.toHaveBeenCalled()

    answers[ASK_KEY] = accept('tg-b')
    expect(await executeTool(crossPlatform, 'listChannels', tg, d)).toEqual({
      platform: 'telegram',
      integrationId: 'tg-b',
      channels: observed.channels,
      source: 'observed'
    })
    expect(gw.listChannels).toHaveBeenCalledTimes(1)
    expect(observedChannels).toHaveBeenCalledWith('bot-a', 'telegram', 'tg-b')
  })

  // The suppression note asks for exactly this, and until now re-calling with one still got the note: the observed fallback ignored `integrationId` entirely.
  it('takes an explicit integrationId as the answer and never asks', async () => {
    const { gw, observedChannels, d } = readDeps({ ask: port() })
    const res = (await executeTool(crossPlatform, 'listChannels', { ...tg, integrationId: 'tg-b' }, d)) as Record<
      string,
      unknown
    >
    expect(res).toEqual({
      platform: 'telegram',
      integrationId: 'tg-b',
      channels: observed.channels,
      source: 'observed'
    })
    expect(res).not.toHaveProperty('note')
    expect(observedChannels).toHaveBeenCalledWith('bot-a', 'telegram', 'tg-b')
    expect(gw.listChannels).toHaveBeenCalledTimes(1)
  })

  // The SAME guard the send path uses (`ambiguousIntegrations`): this session's own bot answers
  // "whose history" too, and it is the bot whose ids an unqualified `sendMessage` can reach.
  it("never asks when this session's own bot is one of the candidates", async () => {
    const sameBot = { ...crossPlatform, platform: 'telegram', integrationId: 'tg-a' }
    const { observedUsers, d } = readDeps({ ask: port() })
    expect(await executeTool(sameBot, 'listKnownUsers', {}, d)).toEqual({
      platform: 'telegram',
      integrationId: 'tg-a',
      users: observed.users
    })
    expect(observedUsers).toHaveBeenCalledWith('bot-a', 'telegram', 'tg-a')
  })

  // The live enumeration is no longer exempt: it used to run on whichever candidate came first, so the ask is now made before it (see the cross-platform block below) — but a single bot on the platform is still no question at all.
  it('never asks when the agent has one bot on the target platform', async () => {
    const oneBot = {
      ...crossPlatform,
      integrations: [
        { id: 'int-1', platform: 'slack' },
        { id: 'tg-a', platform: 'telegram' }
      ]
    }
    const solo = readDeps({ ask: port() })
    expect(await executeTool(oneBot, 'listKnownUsers', tg, solo.d)).toEqual({
      platform: 'telegram',
      users: observed.users
    })
    expect(solo.observedUsers).toHaveBeenCalledWith('bot-a', 'telegram', undefined)
  })

  // The answer lives only in the SDK's per-call state, so a result that did not name the bot left the model with ids and no way to reach them: the next unqualified call resolves to `tg-a` and cannot see a chat `tg-b` was in.
  it('names the chosen bot so a follow-up call can route back through it', async () => {
    const gwA = fakeGateway({ listChannels: vi.fn(async () => []) })
    const gwB = fakeGateway({ listChannels: vi.fn(async () => []) })
    const { d } = readDeps({
      ask: port({ [ASK_KEY]: accept('tg-b') }),
      gatewayFor: (id: string) => (id === 'tg-b' ? gwB : gwA)
    })
    const res = (await executeTool(crossPlatform, 'listChannels', tg, d)) as Record<string, unknown>
    expect(res.integrationId).toBe('tg-b')

    const sent = (await executeTool(
      crossPlatform,
      'sendMessage',
      { action: 'postMessage', platform: 'telegram', integrationId: res.integrationId, channel: '-100', message: 'hi' },
      d
    )) as { post: Record<string, unknown> }
    expect(sent.post).toMatchObject({ platform: 'telegram', integrationId: 'tg-b', channel: '-100' })
    expect(gwB.postMessage).toHaveBeenCalled()
    expect(gwA.postMessage).not.toHaveBeenCalled()
  })

  // The ask is human-paced, so the turn can die while the card is open: the answering round meets the turn gate first and refuses, the documented outcome rather than a read of stale history.
  it('lets the turn gate refuse the answering round', async () => {
    const { observedUsers, d } = readDeps({
      ask: port({ [ASK_KEY]: accept('tg-b') }),
      canRun: () => false
    })
    await expect(executeTool(crossPlatform, 'listKnownUsers', tg, d)).rejects.toThrow(
      /this agent turn has been stopped/
    )
    expect(observedUsers).not.toHaveBeenCalled()
  })
})

// #1965 Gap A: `resolveGatewayForPlatform` ended in `candidates[0]`. For a SAME-platform call the first arm keeps the session put, which is right; for a genuine CROSS-platform call the fallback picked whichever of the agent's bots came first, silently — the audit's only silent wrong answer. It asks the agent's own host instead, and the ~16 call sites are untouched because the ask travels as the `AskRequired` sentinel `McpControlServer` already catches centrally.
describe('executeTool: a cross-platform call asks which bot to act as (#1965 Gap A)', () => {
  // A Slack session whose agent also has TWO Telegram bots: neither owns this conversation.
  const crossPlatform: SessionContext = {
    ...ctx,
    integrations: [
      { id: 'int-1', platform: 'slack' },
      { id: 'tg-a', platform: 'telegram' },
      { id: 'tg-b', platform: 'telegram' }
    ]
  }
  const tg = { platform: 'telegram' }
  /** The per-call port `McpControlServer` builds: this round's answers and nothing else. */
  const port = (answers: Record<string, AskAnswer> = {}) => ({ answer: (key: string) => answers[key] })
  const accept = (id: string) => ({ action: 'accept' as const, content: { integrationId: id } })

  /** Two live Telegram bots that answer differently, so which one was picked is visible in the result. */
  function botDeps(over: Partial<OpsDeps> = {}) {
    // `listBookmarks` is declared so the facet check below the resolver is not what refuses.
    const gwA = fakeGateway({
      getUserProfile: vi.fn(async (u) => ({ id: u, name: 'from-a' })),
      listBookmarks: vi.fn(async () => [])
    })
    const gwB = fakeGateway({
      getUserProfile: vi.fn(async (u) => ({ id: u, name: 'from-b' })),
      listBookmarks: vi.fn(async () => [])
    })
    const d: OpsDeps = { ...makeDeps({ gatewayFor: (id) => (id === 'tg-b' ? gwB : gwA), now: () => 0 }), ...over }
    return { gwA, gwB, d }
  }

  it('asks instead of picking the first candidate, and touches no gateway on that round', async () => {
    const { gwA, gwB, d } = botDeps({ ask: port() })
    const err = await executeTool(crossPlatform, 'getUserProfile', { ...tg, user: '55' }, d).then(
      () => undefined,
      (e: unknown) => e
    )
    expect(err).toBeInstanceOf(AskRequired)
    expect((err as AskRequired).ask.key).toBe(ASK_KEY)
    // The KEY is shared so a tool cannot ask twice; the MESSAGE is read only on the round that mints it, so the card still says what is being decided.
    expect((err as AskRequired).ask.message).toBe(
      "None of this agent's Telegram bots owns this conversation. Which one should read this user profile?"
    )
    // The enum is the trusted session snapshot, never tool input; no ROOT key beyond the three.
    expect((err as AskRequired).ask.requestedSchema).toEqual(ASK_SCHEMA)
    // Replay-safe by POSITION: the resolver runs above every read, so the asking round spends nothing.
    expect(gwA.getUserProfile).not.toHaveBeenCalled()
    expect(gwB.getUserProfile).not.toHaveBeenCalled()
  })

  it('acts as the bot the host named on the round that carries the answer', async () => {
    const { gwA, d } = botDeps({ ask: port({ [ASK_KEY]: accept('tg-b') }) })
    expect(await executeTool(crossPlatform, 'getUserProfile', { ...tg, user: '55' }, d)).toMatchObject({
      platform: 'telegram',
      name: 'from-b'
    })
    expect(gwA.getUserProfile).not.toHaveBeenCalled()
  })

  // An old in-sandbox bridge declares no ask support (image skew is the normal case), a human can decline, and a host could answer with an id we never offered. Each keeps TODAY's exact pick.
  it.each([
    ['no ask port at all', undefined],
    ['a decline', port({ [ASK_KEY]: { action: 'decline' } })],
    ['a cancel', port({ [ASK_KEY]: { action: 'cancel' } })],
    ['an answer naming a bot we never offered', port({ [ASK_KEY]: accept('tg-z') })]
  ])("keeps today's first-candidate pick on %s", async (_label, ask) => {
    const { gwB, d } = botDeps(ask ? { ask } : {})
    expect(await executeTool(crossPlatform, 'getUserProfile', { ...tg, user: '55' }, d)).toMatchObject({
      name: 'from-a'
    })
    expect(gwB.getUserProfile).not.toHaveBeenCalled()
  })

  it('never asks when the call names an integrationId', async () => {
    const { gwB, d } = botDeps({ ask: port() })
    expect(
      await executeTool(crossPlatform, 'getUserProfile', { ...tg, integrationId: 'tg-b', user: '55' }, d)
    ).toMatchObject({ name: 'from-b' })
    expect(gwB.getUserProfile).toHaveBeenCalledWith('55')
  })

  // SAME-PLATFORM IS BYTE-IDENTICAL: this session's own bot is the trusted tiebreak, so the guard (`ambiguousIntegrations`) is empty and no card is ever raised — including for the `ctx.platform` action tools, whose platform is always the session's own.
  it("never asks a same-platform call: this session's own bot is the answer", async () => {
    const ownBot = { ...crossPlatform, platform: 'telegram', integrationId: 'tg-a', channel: '-100' }
    const { gwA, gwB, d } = botDeps({ ask: port() })
    expect(await executeTool(ownBot, 'getUserProfile', { user: '55' }, d)).toMatchObject({ name: 'from-a' })
    expect(await executeTool(ownBot, 'listChannelMembers', {}, d)).toMatchObject({ channel: '-100' })
    expect(gwA.listMembers).toHaveBeenCalledWith('-100')
    expect(gwB.getUserProfile).not.toHaveBeenCalled()
  })

  // ONE question per platform per tool call. `listChannels` resolves a gateway AND may fall back to observed history, and the bridge allows only two rounds per call — so both legs read the SAME ask key, or the second leg's card would arrive on a round that can no longer ask.
  it('asks once for a read that resolves a gateway and then falls back to history', async () => {
    const answers: Record<string, AskAnswer> = {}
    const observedChannels = vi.fn(async () => [{ id: '-100', name: 'team chat' }])
    // The platform that drives the fallback: a bot API that cannot enumerate its own chats.
    const gwA = fakeGateway({ listChannels: vi.fn(async () => []) })
    const gwB = fakeGateway({ listChannels: vi.fn(async () => []) })
    const d: OpsDeps = {
      ...makeDeps({ gatewayFor: (id) => (id === 'tg-b' ? gwB : gwA), now: () => 0 }),
      observedChannels,
      ask: { answer: (key: string) => answers[key] }
    }

    await expect(executeTool(crossPlatform, 'listChannels', tg, d)).rejects.toBeInstanceOf(AskRequired)
    answers[ASK_KEY] = accept('tg-b')
    // No second AskRequired: the history leg consumes the gateway leg's answer.
    expect(await executeTool(crossPlatform, 'listChannels', tg, d)).toEqual({
      platform: 'telegram',
      integrationId: 'tg-b',
      channels: [{ id: '-100', name: 'team chat' }],
      source: 'observed'
    })
    expect(gwB.listChannels).toHaveBeenCalledTimes(1)
    expect(gwA.listChannels).not.toHaveBeenCalled()
    expect(observedChannels).toHaveBeenCalledWith('bot-a', 'telegram', 'tg-b')
  })

  // The guess this PR removes, at its most visible: a live channel list is a different set of ids per bot, and the caller had no way to know which bot's it got.
  it('enumerates live on the chosen bot, not on whichever came first', async () => {
    const gwA = fakeGateway({ listChannels: vi.fn(async () => [{ id: 'CA' }]) })
    const gwB = fakeGateway({ listChannels: vi.fn(async () => [{ id: 'CB' }]) })
    const d: OpsDeps = {
      ...makeDeps({ gatewayFor: (id) => (id === 'tg-b' ? gwB : gwA), now: () => 0 }),
      ask: port({ [ASK_KEY]: accept('tg-b') })
    }
    // …and it names that bot, exactly as the observed branch does: a live channel list is one bot's ids too, and without it the follow-up `sendMessage` would resolve to tg-a and find CB unreachable.
    expect(await executeTool(crossPlatform, 'listChannels', tg, d)).toEqual({
      platform: 'telegram',
      integrationId: 'tg-b',
      channels: [{ id: 'CB' }],
      source: 'live'
    })
    expect(gwA.listChannels).not.toHaveBeenCalled()
  })

  // The whole point of naming it: the id the live read returned routes a follow-up call back through the same bot.
  it('routes a follow-up send back through the bot the live read named', async () => {
    const gwA = fakeGateway({ listChannels: vi.fn(async () => [{ id: 'CA' }]) })
    const gwB = fakeGateway({ listChannels: vi.fn(async () => [{ id: 'CB' }]) })
    const d: OpsDeps = {
      ...makeDeps({ gatewayFor: (id) => (id === 'tg-b' ? gwB : gwA), now: () => 0 }),
      ask: port({ [ASK_KEY]: accept('tg-b') })
    }
    const res = (await executeTool(crossPlatform, 'listChannels', tg, d)) as Record<string, unknown>
    const sent = (await executeTool(
      crossPlatform,
      'sendMessage',
      { action: 'postMessage', ...tg, integrationId: res.integrationId, channel: 'CB', message: 'hi' },
      d
    )) as { post: Record<string, unknown> }
    expect(sent.post).toMatchObject({ platform: 'telegram', integrationId: 'tg-b', channel: 'CB' })
    expect(gwB.postMessage).toHaveBeenCalled()
    expect(gwA.postMessage).not.toHaveBeenCalled()
  })

  // …and it stays omitted where nothing was picked: one bot on that platform is the bot an unqualified follow-up resolves to anyway, so there is nothing to carry.
  it('names no bot on a live read the agent had only one candidate for', async () => {
    const oneBot = { ...crossPlatform, integrations: [{ id: 'tg-a', platform: 'telegram' }] }
    const gwA = fakeGateway({ listChannels: vi.fn(async () => [{ id: 'CA' }]) })
    const d: OpsDeps = { ...makeDeps({ gatewayFor: () => gwA, now: () => 0 }), ask: port() }
    expect(await executeTool(oneBot, 'listChannels', tg, d)).toEqual({
      platform: 'telegram',
      channels: [{ id: 'CA' }],
      source: 'live'
    })
  })

  // The card is human-paced, so the turn can die while it is open: the answering round meets the turn gate first and refuses, rather than acting as a bot for a turn that is gone.
  it('lets the turn gate refuse the answering round', async () => {
    const { gwB, d } = botDeps({ ask: port({ [ASK_KEY]: accept('tg-b') }), canRun: () => false })
    await expect(executeTool(crossPlatform, 'getUserProfile', { ...tg, user: '55' }, d)).rejects.toThrow(
      /this agent turn has been stopped/
    )
    expect(gwB.getUserProfile).not.toHaveBeenCalled()
  })

  // One shared key, one message per caller: the human is told which decision they are making.
  it.each([
    ['getUserProfile', { ...tg, user: '55' }, 'read this user profile'],
    ['listChannels', { ...tg }, 'list channels'],
    ['listChannelMembers', { ...tg, channel: '-100' }, 'list the members of this channel'],
    ['listKnownUsers', { ...tg }, 'list the users it has seen']
  ])('names what %s is asking about in the card it mints', async (tool, args, purpose) => {
    const { d } = botDeps({ ask: port() })
    const err = await executeTool(crossPlatform, tool, args, d).then(
      () => undefined,
      (e: unknown) => e
    )
    expect(err).toBeInstanceOf(AskRequired)
    expect((err as AskRequired).ask.message).toBe(
      `None of this agent's Telegram bots owns this conversation. Which one should ${purpose}?`
    )
  })

  // NO ANSWER CAN REPAIR A CHANNEL-LESS CROSS-PLATFORM CALL: the ask fires exactly when no candidate owns this conversation, which is exactly when `channel` stops defaulting in and becomes required. So it must not spend a human interruption — nor one of the two rounds the bridge allows — to arrive at the identical repairable error it gave before the ask existed.
  it('asks nothing for a channel-less cross-platform read, and fails repairably', async () => {
    const { gwA, gwB, d } = botDeps({ ask: port() })
    const err = await executeTool(crossPlatform, 'listChannelMembers', tg, d).then(
      () => undefined,
      (e: unknown) => e
    )
    expect(err).not.toBeInstanceOf(AskRequired)
    expect((err as Error).message).toMatch(/channel is required to list members on telegram/)
    expect(gwA.listMembers).not.toHaveBeenCalled()
    expect(gwB.listMembers).not.toHaveBeenCalled()
  })

  // THE OFFER IS THE TRUSTED SNAPSHOT, not the connections live at this instant: `gatewayFor` may rotate between the round that mints the card and the round that carries its answer, and an offer filtered by it would refuse the id the human had just picked.
  it('offers every candidate, not only the ones with a live connection right now', async () => {
    const threeBots = {
      ...crossPlatform,
      integrations: [...(crossPlatform.integrations ?? []), { id: 'tg-c', platform: 'telegram' }]
    }
    const gw = fakeGateway()
    const d: OpsDeps = {
      ...makeDeps({ gatewayFor: (id) => (id === 'tg-b' ? undefined : gw), now: () => 0 }),
      ask: port()
    }
    const err = await executeTool(threeBots, 'getUserProfile', { ...tg, user: '55' }, d).then(
      () => undefined,
      (e: unknown) => e
    )
    expect(err).toBeInstanceOf(AskRequired)
    expect((err as AskRequired).ask.requestedSchema.properties.integrationId).toMatchObject({
      enum: ['tg-a', 'tg-b', 'tg-c']
    })
  })

  // THE ANSWER OUTLIVES THE CONNECTION: the human picked tg-b and tg-b's connection went down while the card was open. Acting as tg-a instead would be precisely the silent wrong bot this PR exists to remove, so the pick stands and its own dead connection is what fails — the same error a call naming `integrationId: 'tg-b'` outright would get.
  it.each([
    ['two bots offered', ['tg-a', 'tg-b']],
    ['three bots offered', ['tg-a', 'tg-b', 'tg-c']]
  ])('keeps the bot the human picked when its connection dies first: %s', async (_label, ids) => {
    const session = { ...crossPlatform, integrations: ids.map((id) => ({ id, platform: 'telegram' })) }
    const gwA = fakeGateway({ getUserProfile: vi.fn(async (u) => ({ id: u, name: 'from-a' })) })
    const d: OpsDeps = {
      ...makeDeps({ gatewayFor: (id) => (id === 'tg-b' ? undefined : gwA), now: () => 0 }),
      ask: port({ [ASK_KEY]: accept('tg-b') })
    }
    await expect(executeTool(session, 'getUserProfile', { ...tg, user: '55' }, d)).rejects.toThrow(
      /no live telegram connection for integration tg-b/
    )
    expect(gwA.getUserProfile).not.toHaveBeenCalled()
  })

  // An action is the visible half of the same defect: a reaction posted as the wrong bot cannot be taken back.
  it('never acts as another bot when the chosen one goes down mid-card', async () => {
    const unowned = {
      ...crossPlatform,
      platform: 'telegram',
      integrationId: undefined,
      integrations: [
        { id: 'tg-a', platform: 'telegram' },
        { id: 'tg-b', platform: 'telegram' }
      ]
    }
    const gwA = fakeGateway({ addReaction: vi.fn(async () => {}) })
    const d: OpsDeps = {
      ...makeDeps({ gatewayFor: (id) => (id === 'tg-b' ? undefined : gwA), now: () => 0 }),
      ask: port({ [ASK_KEY]: accept('tg-b') })
    }
    await expect(
      executeTool(unowned, 'addReaction', { channel: '-100', messageTs: '1', emoji: 'x' }, d)
    ).rejects.toThrow(/no live telegram connection for integration tg-b/)
    expect(gwA.addReaction).not.toHaveBeenCalled()
  })

  // The offer being round-stable is what the untrusted-input guard rests on: an id outside the trusted snapshot is still refused, so "independent of the live set" never means "any string".
  it('still refuses an id that was never a candidate, live or not', async () => {
    const gwA = fakeGateway({ getUserProfile: vi.fn(async (u) => ({ id: u, name: 'from-a' })) })
    const d: OpsDeps = {
      ...makeDeps({ gatewayFor: () => gwA, now: () => 0 }),
      ask: port({ [ASK_KEY]: accept('tg-z') })
    }
    expect(await executeTool(crossPlatform, 'getUserProfile', { ...tg, user: '55' }, d)).toMatchObject({
      name: 'from-a'
    })
  })

  // `ctx.integrationId` is OPTIONAL — a session registers without one (a memory-only turn, a cron wake) — so the guard is non-empty on the session's OWN platform too, and the ~11 `ctx.platform` action tools reach the ask as well. That is what `sameBotSelector`'s descriptor now promises.
  describe('a session no bot owns asks on its own platform too', () => {
    const unowned: SessionContext = {
      ...crossPlatform,
      platform: 'telegram',
      integrationId: undefined,
      integrations: [
        { id: 'tg-a', platform: 'telegram' },
        { id: 'tg-b', platform: 'telegram' }
      ]
    }

    it('asks which bot an action acts as', async () => {
      const { d } = botDeps({ ask: port() })
      const err = await executeTool(unowned, 'addReaction', { channel: '-100', messageTs: '1', emoji: 'x' }, d).then(
        () => undefined,
        (e: unknown) => e
      )
      expect(err).toBeInstanceOf(AskRequired)
      expect((err as AskRequired).ask.key).toBe(ASK_KEY)
      expect((err as AskRequired).ask.message).toMatch(/Which one should react to a message\?$/)
    })

    // The same unanswerable shape as the cross-platform read: no channel, so no answer can help.
    it.each([
      ['addReaction', { messageTs: '1', emoji: 'x' }, /channel is required to react to a message on telegram/],
      ['getThreadHistory', { thread: '9' }, /channel is required to read a thread on telegram/],
      ['listBookmarks', {}, /channel is required when the bookmark is on another bot/]
    ])('asks nothing for a channel-less %s, and fails repairably', async (tool, args, message) => {
      const { d } = botDeps({ ask: port() })
      const err = await executeTool(unowned, tool, args, d).then(
        () => undefined,
        (e: unknown) => e
      )
      expect(err).not.toBeInstanceOf(AskRequired)
      expect((err as Error).message).toMatch(message)
    })

    // THE SAME RULE ONE LEVEL DOWN, and the general form of the `listChannelMembers` bug: a refusal derived from the ARGUMENTS ALONE reads the same whichever bot the human names, so it belongs ABOVE the ask — otherwise the card spends a human interruption, and one of the two rounds the bridge allows, to arrive at the message the call always gave.
    it.each([
      ['createConversation', { isPrivate: true }, /pass `name` to create a channel, or `users` to open a DM/],
      ['scheduleMessage', { channel: '-100', message: 'hi', postAt: 'soon' }, /postAt is not an ISO-8601 instant/],
      [
        'scheduleMessage',
        { channel: '-100', message: 'hi', postAt: new Date(Date.now() + 60_000).toISOString() },
        /postAt must be at least 2 minutes in the future/
      ],
      ['updateCanvas', { canvasId: 'F1', edits: [{ operation: 'delete' }] }, /delete needs a sectionId from readCanvas/]
    ])('asks nothing for an argument no bot can repair: %s', async (tool, args, message) => {
      const gatewayFor = vi.fn(() => fakeGateway())
      const d: OpsDeps = { ...makeDeps({ gatewayFor, now: () => 0 }), ask: port() }
      const err = await executeTool(unowned, tool, args, d).then(
        () => undefined,
        (e: unknown) => e
      )
      expect(err).not.toBeInstanceOf(AskRequired)
      expect((err as Error).message).toMatch(message)
      // The refusal is above the resolve, so no bot was even looked up on the way to it.
      expect(gatewayFor).not.toHaveBeenCalled()
    })
  })

  // OUT OF SCOPE BY PRODUCT DECISION: `sendMessage` asks nothing here. Its effect is visible and irreversible, so a card that steers it is a product question `docs/product-conventions.md` would have to admit first — filed separately. The send path does not opt in, so it keeps the first-candidate pick even with an ANSWERING port present.
  describe('the send path never asks', () => {
    it.each([
      ['with no ask port at all', undefined],
      [
        'with an answering ask port present',
        { answer: () => ({ action: 'accept' as const, content: { integrationId: 'tg-b' } }) }
      ]
    ])('keeps the first-candidate pick %s', async (_label, ask) => {
      const gw = fakeGateway()
      const { deps: base } = deps(gw)
      const d: OpsDeps = ask ? { ...base, ask } : base
      const res = (await executeTool(
        crossPlatform,
        'sendMessage',
        { action: 'postMessage', ...tg, channel: '-100', message: 'hi' },
        d
      )) as {
        post: Record<string, unknown>
      }
      expect(res.post).toMatchObject({ platform: 'telegram', integrationId: 'tg-a', channel: '-100' })
      expect(gw.postMessage).toHaveBeenCalledWith('-100', 'hi', undefined, authorIdentity)
    })
  })
})

// The ask is OPT-IN, so pin the default directly: a call site that says nothing — `sendMessage`, and every future one — keeps today's first-candidate pick by construction rather than by remembering a gate, and only `ask: true` puts a card in front of a human.
describe('resolveGatewayForPlatform: the ask is opt-in', () => {
  const unownedTelegram: SessionContext = {
    ...ctx,
    integrations: [
      { id: 'tg-a', platform: 'telegram' },
      { id: 'tg-b', platform: 'telegram' }
    ]
  }

  it('keeps the first-candidate pick until a call site opts in', () => {
    const gwA = fakeGateway()
    const gwB = fakeGateway()
    const answering = { answer: () => ({ action: 'accept' as const, content: { integrationId: 'tg-b' } }) }
    const resolveDeps = { gatewayFor: (id: string) => (id === 'tg-b' ? gwB : gwA), ask: answering }
    expect(resolveGatewayForPlatform(unownedTelegram, resolveDeps, 'telegram')).toMatchObject({
      integrationId: 'tg-a',
      sameConvo: false
    })
    expect(resolveGatewayForPlatform(unownedTelegram, resolveDeps, 'telegram', undefined, {})).toMatchObject({
      integrationId: 'tg-a'
    })
    // …and the same deps DO ask once a call site opts in, so the assertions above are about the flag alone.
    expect(
      resolveGatewayForPlatform(unownedTelegram, resolveDeps, 'telegram', undefined, { ask: true }).integrationId
    ).toBe('tg-b')
  })

  it('puts no question to a host that opted in but cannot be asked', () => {
    const gw = fakeGateway()
    const resolveDeps = { gatewayFor: () => gw }
    expect(
      resolveGatewayForPlatform(unownedTelegram, resolveDeps, 'telegram', undefined, { ask: true }).integrationId
    ).toBe('tg-a')
  })
})
