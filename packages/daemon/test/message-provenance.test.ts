// What the daemon records about a transcript message, and the witness check over it (organization-handbook.md §6.2).
import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import type { NormalizedPlatformMessage } from '@agentconnect.md/protocol'
import {
  feishuEventToMessageLike,
  normalizeDingTalkMessage,
  normalizeDiscordMessage,
  normalizeEmailMessage,
  normalizeFeishuMessage,
  normalizeGoogleChatEvent,
  normalizeMattermostMessage,
  normalizeMsTeamsActivity,
  normalizeQQMessage,
  normalizeSlackMessage,
  normalizeTelegramMessage,
  normalizeWeChatMessage,
  normalizeWeComMessage
} from '@agentconnect.md/message'
import { renderDreamSessionFile } from '../src/dream/dreamer.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import {
  MESSAGE_AUDIENCE_TTL_MS,
  MessageAudiences,
  classifyAuthor,
  evidenceSupport,
  isCitable,
  isMessageReference,
  messageAudience,
  messageReference,
  messageReferenceOf,
  provenanceOf,
  type MessageAudience,
  type MessageProvenance
} from '../src/messages/provenance.js'
import {
  WitnessVerifier,
  type CitedSession,
  type PlaceStandingNow,
  type WitnessVerifierDeps
} from '../src/messages/witness-verifier.js'
import { ingestInboundTranscript } from '../src/session/turn/transcript-ingest.js'
import { LocalStore, SCHEMA_VERSION, type TranscriptEntry } from '../src/store/local-store.js'
import { openTestStore, tempStorePath, usingPostgresStore } from './store-support.js'

const AGENT = '11111111-1111-4111-8111-111111111111'
const PEER = '22222222-2222-4222-8222-222222222222'
const CHANNEL = 'C0EXAMPLE'
const THREAD = '1760000000.000100'

const scope = (agentId = AGENT, channel = CHANNEL, thread = THREAD) => ({
  transcriptChannel: channel,
  coordinate: thread,
  sessionKey: `k:${channel}:${thread}:${agentId}`,
  agentId
})

/** One inbound text row admitted into an agent's session, as an ingestion writes it. */
const row = (
  ts: string,
  sender: string,
  provenance?: MessageProvenance,
  over: Partial<TranscriptEntry> = {},
  agentId = AGENT
): TranscriptEntry => ({
  channel: CHANNEL,
  thread: THREAD,
  ts,
  sender,
  kind: 'text',
  text: `message ${ts}`,
  recipient: agentId,
  admission: { agentId, sessionKey: scope(agentId, over.channel ?? CHANNEL, over.thread ?? THREAD).sessionKey },
  ...(provenance ? { provenance } : {}),
  ...over
})

const slackMessage = (over: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
  msgId: `slack:${CHANNEL}:1760000000.000200`,
  traceId: 't',
  source: 'user',
  platform: 'slack',
  channel: CHANNEL,
  thread: THREAD,
  sender: { id: 'U0PERSON', isBot: false, authoredBy: 'person' },
  text: 'releases go out on Tuesdays',
  mentionedBots: [],
  isDm: false,
  ...over
})

describe('message reference', () => {
  it('is the same for two agents on different bots and for a redelivery, and never reads the text', () => {
    const first = messageReferenceOf(slackMessage({ transportScope: 'scope-a' }), '1760000000.000200')
    const second = messageReferenceOf(slackMessage({ transportScope: 'scope-b' }), '1760000000.000200')
    const retried = messageReferenceOf(slackMessage({ traceId: 'retry', text: 'edited text' }), '1760000000.000200')
    expect(first).toBe(second)
    expect(first).toBe(retried)
    expect(isMessageReference(first)).toBe(true)
    expect(first).not.toContain('Tuesdays')
  })

  it('differs by platform, conversation and message, with no ambiguity between adjacent parts', () => {
    const ref = (platform: string, channel: string, messageId: string) =>
      messageReference({ platform, channel, messageId })
    const refs = [
      ref('slack', 'C1', '1.1'),
      ref('slack', 'C1', '1.2'),
      ref('slack', 'C2', '1.1'),
      ref('mattermost', 'C1', '1.1'),
      ref('slack', 'C', '11.1'),
      ref('slack', 'C11', '.1')
    ]
    expect(new Set(refs).size).toBe(refs.length)
  })

  it('keeps a direct conversation’s reference inside the bot that holds it', () => {
    const dm = (transportScope: string) =>
      messageReferenceOf(slackMessage({ platform: 'telegram', channel: '42', isDm: true, transportScope }), '7')
    expect(dm('bot-a')).not.toBe(dm('bot-b'))
    expect(dm('bot-a')).toBe(dm('bot-a'))
  })

  it('names a canonical post by its post id, whatever slot its row landed on', () => {
    const post = slackMessage({ platform: 'webchat', channel: 'conv-1', transcriptPostId: 'post-1' })
    expect(messageReferenceOf(post, '1760000000000')).toBe(messageReferenceOf(post, '1760000000001'))
  })

  it('refuses anything that is not a reference it mints', () => {
    for (const value of ['', 'mr1_short', 'mr2_AAAAAAAAAAAAAAAAAAAAAA', 'mr1_AAAAAAAAAAAAAAAAAAAAA!', undefined, 7])
      expect(isMessageReference(value)).toBe(false)
  })
})

describe('author class', () => {
  const none = { agent: false }
  it('is a person only where the platform said so', () => {
    expect(classifyAuthor(slackMessage(), none)).toBe('person')
    expect(classifyAuthor(slackMessage({ sender: { id: 'U0PERSON', isBot: false } }), none)).toBe('unknown')
    expect(classifyAuthor(slackMessage({ sender: { id: '', isBot: false, authoredBy: 'person' } }), none)).toBe(
      'unknown'
    )
  })

  it('is an integration for a bot, a webhook, a hook, a schedule and the daemon’s own deliveries', () => {
    expect(classifyAuthor(slackMessage({ sender: { id: 'B0', isBot: true } }), none)).toBe('integration')
    expect(classifyAuthor(slackMessage({ sender: { id: 'B0', isBot: false, authoredBy: 'integration' } }), none)).toBe(
      'integration'
    )
    for (const source of ['hook', 'cron', 'system'] as const)
      expect(classifyAuthor(slackMessage({ source }), none)).toBe('integration')
  })

  it('is an agent when the daemon verified one, whatever the platform said', () => {
    expect(classifyAuthor(slackMessage(), { agent: true })).toBe('agent')
    expect(classifyAuthor(slackMessage({ source: 'agent' }), none)).toBe('agent')
    expect(classifyAuthor(slackMessage({ sender: { id: 'B0', isBot: true } }), { agent: true })).toBe('agent')
  })
})

describe('audience', () => {
  it('is members only for the shared layer of a conversation', () => {
    expect(messageAudience({ layer: 'shared', external: false }, true)).toBe('members')
    expect(messageAudience({ layer: 'person', external: false }, true)).toBe('private')
    expect(messageAudience({ layer: 'place', external: false }, true)).toBe('unconfirmed')
    expect(messageAudience({ layer: 'shared', external: true }, true)).toBe('external')
    expect(messageAudience({ layer: 'place', external: true }, true)).toBe('external')
  })

  it('confirms nothing for a session that is no conversation, though the layer rule calls it shared', () => {
    expect(messageAudience({ layer: 'shared', external: false }, false)).toBe('unconfirmed')
    expect(messageAudience(undefined, true)).toBe('unconfirmed')
  })

  it('asks a place once per period, shares a lookup in flight, and keeps a failed one', async () => {
    let now = 1_000
    let asked = 0
    let answer: MessageAudience | Error = 'members'
    const audiences = new MessageAudiences<string>({
      key: (place) => place,
      resolve: async () => {
        asked += 1
        if (answer instanceof Error) throw answer
        return answer
      },
      now: () => now
    })
    expect(audiences.recent('a')).toBeUndefined()
    expect(await Promise.all([audiences.resolve('a'), audiences.resolve('a')])).toEqual(['members', 'members'])
    expect(asked).toBe(1)
    expect(audiences.recent('a')).toBe('members')
    answer = 'external'
    now += MESSAGE_AUDIENCE_TTL_MS - 1
    expect(await audiences.resolve('a')).toBe('members')
    now += 1
    expect(audiences.recent('a')).toBeUndefined()
    expect(await audiences.resolve('a')).toBe('external')
    answer = new Error('platform down')
    expect(await audiences.resolve('b')).toBeUndefined()
    expect(await audiences.resolve('b')).toBeUndefined()
    expect(asked).toBe(3)
  })
})

describe('ingestion per platform module', () => {
  const none = { agent: false }
  const classOf = (message: NormalizedPlatformMessage | null | undefined) => {
    expect(message).toBeTruthy()
    return provenanceOf(message as NormalizedMessage, 'ts', none).authorClass
  }
  const mattermost = (props: Record<string, unknown>, context: Record<string, unknown> = {}) =>
    normalizeMattermostMessage(
      {
        event: 'posted',
        data: {
          channel_type: 'O',
          post: JSON.stringify({
            id: 'mmpost00000000000000000001',
            channel_id: 'mmch0000000000000000000001',
            user_id: 'mmusr000000000000000000001',
            message: 'releases go out on Tuesdays',
            create_at: 1_760_000_000_000,
            props
          })
        }
      },
      { botUserId: 'mmbot000000000000000000001', traceId: 't', ...context }
    )
  const teams = (from: Record<string, unknown>) => {
    const result = normalizeMsTeamsActivity(
      {
        type: 'message',
        id: '1767225600000',
        timestamp: '2026-01-01T00:00:10.123Z',
        serviceUrl: 'https://smba.example.test/amer/',
        channelId: 'msteams',
        from,
        recipient: { id: '28:00000000-0000-4000-8000-0000000000a1', name: 'Example Bot' },
        conversation: {
          id: '19:example-channel@thread.tacv2;messageid=1767225600000',
          conversationType: 'channel',
          tenantId: '00000000-0000-4000-8000-000000000002'
        },
        text: 'releases go out on Tuesdays',
        channelData: {
          tenant: { id: '00000000-0000-4000-8000-000000000002' },
          channel: { id: '19:example-channel@thread.tacv2' }
        }
      },
      {
        appId: '00000000-0000-4000-8000-0000000000a1',
        tenantId: '00000000-0000-4000-8000-000000000002',
        traceId: 't'
      }
    )
    return result.kind === 'message' ? result.message : undefined
  }
  const googleChat = () => {
    const message = {
      name: 'spaces/AAAA/messages/BBBB',
      sender: { name: 'users/100000000000000000001', type: 'HUMAN', displayName: 'Example Person' },
      text: 'releases go out on Tuesdays',
      thread: { name: 'spaces/AAAA/threads/CCCC' },
      space: { name: 'spaces/AAAA', type: 'SPACE', spaceType: 'SPACE' },
      createTime: '2026-01-01T00:00:10Z'
    }
    const result = normalizeGoogleChatEvent(
      {
        chat: {
          user: message.sender,
          eventTime: '2026-01-01T00:00:10Z',
          messagePayload: { space: message.space, message }
        }
      },
      { appUserName: 'users/100000000000000000009', traceId: 't' }
    )
    return result.kind === 'message' ? result.message : undefined
  }

  it('records a person on the platforms whose events say who posted', () => {
    const slack = { type: 'message', channel: CHANNEL, ts: '1760000000.000200', text: 'x' }
    expect(classOf(normalizeSlackMessage({ ...slack, user: 'U0PERSON' }))).toBe('person')
    expect(classOf(normalizeSlackMessage({ ...slack, user: 'U0BOT', bot_id: 'B0BOT' }))).toBe('integration')
    const discord = {
      id: '100000000000000010',
      channelId: '100000000000000001',
      content: 'x',
      authorId: '100000000000000002',
      authorIsBot: false,
      inGuild: true,
      isThread: false,
      mentionUserIds: [],
      attachments: []
    }
    expect(classOf(normalizeDiscordMessage(discord, { traceId: 't' }))).toBe('person')
    expect(classOf(normalizeDiscordMessage({ ...discord, authorIsBot: true }, { traceId: 't' }))).toBe('integration')
    const telegram = { message_id: 7, chat: { id: -1001, type: 'supergroup' as const }, text: 'x' }
    expect(classOf(normalizeTelegramMessage({ ...telegram, from: { id: 42, is_bot: false } }, { traceId: 't' }))).toBe(
      'person'
    )
    expect(classOf(normalizeTelegramMessage({ ...telegram, from: { id: 43, is_bot: true } }, { traceId: 't' }))).toBe(
      'integration'
    )
    const feishu = (senderType: string) =>
      normalizeFeishuMessage(
        feishuEventToMessageLike({
          sender: { sender_id: { open_id: 'ou_example', union_id: 'on_example' }, sender_type: senderType },
          message: { message_id: 'om_1', chat_id: 'oc_1', chat_type: 'group', content: '{"text":"x"}' }
        }),
        { traceId: 't' }
      )
    expect(classOf(feishu('user'))).toBe('person')
    expect(classOf(feishu('app'))).toBe('integration')
    expect(classOf(mattermost({}, { senderIsPerson: true }))).toBe('person')
    expect(classOf(mattermost({ from_bot: 'true' }))).toBe('integration')
    expect(classOf(mattermost({ from_webhook: 'true' }))).toBe('integration')
    expect(
      classOf(teams({ id: '29:1example', name: 'Example', aadObjectId: '00000000-0000-4000-8000-000000000003' }))
    ).toBe('person')
    expect(classOf(googleChat())).toBe('person')
  })

  it('records nothing provable where the platform does not say', () => {
    const slack = { type: 'message', channel: CHANNEL, ts: '1760000000.000200', text: 'x', user: 'U0PERSON' }
    // Posted through an app with the member's token; a profile lookup that never answered; an activity with no directory id.
    expect(classOf(normalizeSlackMessage({ ...slack, app_id: 'A0APP' }))).toBeUndefined()
    expect(classOf(mattermost({}))).toBeUndefined()
    expect(classOf(teams({ id: '29:1example', name: 'Example' }))).toBeUndefined()
    const telegram = { message_id: 7, chat: { id: -1001, type: 'supergroup' as const }, text: 'x' }
    expect(
      classOf(
        normalizeTelegramMessage(
          { ...telegram, from: { id: 777000, is_bot: false }, sender_chat: { id: -1002 } },
          { traceId: 't' }
        )
      )
    ).toBeUndefined()
    // These platforms' events carry no author type at all.
    expect(
      classOf(
        normalizeDingTalkMessage(
          {
            conversationType: '2',
            conversationId: 'cidEXAMPLE',
            msgId: 'msg-1',
            robotCode: 'dingexample',
            msgtype: 'text',
            text: { content: 'x' },
            senderId: '$:LWCP_v1:$example',
            senderStaffId: 'staff-1',
            isInAtList: true
          },
          { robotCode: 'dingexample', traceId: 't' }
        )
      )
    ).toBeUndefined()
    expect(
      classOf(
        normalizeWeComMessage(
          {
            aibotid: 'bot-1',
            msgid: 'm1',
            chattype: 'group',
            chatid: 'chat-1',
            from: { userid: 'user-1' },
            msgtype: 'text',
            text: { content: 'x' }
          },
          { botId: 'bot-1', traceId: 't' }
        )?.message
      )
    ).toBeUndefined()
    expect(
      classOf(
        normalizeWeChatMessage(
          {
            message_id: '7254917391048562001',
            from_user_id: 'user-1',
            to_user_id: 'bot-1',
            message_type: 1,
            message_state: 2,
            context_token: 'context-token-placeholder',
            item_list: [{ type: 1, text_item: { text: 'x' } }]
          },
          { botId: 'bot-1', boundUserId: 'user-1', traceId: 't' }
        )?.message
      )
    ).toBeUndefined()
    expect(
      classOf(
        normalizeQQMessage(
          '100',
          { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE', senderId: 'user', messageId: 'm1', content: 'x' },
          't'
        )
      )
    ).toBeUndefined()
    const email = normalizeEmailMessage(
      {
        headers: [
          {
            name: 'Authentication-Results',
            value:
              'mx.example.net; dkim=pass header.d=corp.example.test header.s=sel1 header.b=AbCd; dmarc=pass (p=reject) header.from=corp.example.test; spf=pass smtp.mailfrom=bounce@corp.example.test'
          },
          { name: 'From', value: 'Alice Example <alice@corp.example.test>' },
          { name: 'To', value: 'helper@mail.example.test' },
          { name: 'Subject', value: 'Release day' },
          { name: 'Date', value: 'Mon, 02 Nov 2026 09:30:00 +0000' },
          { name: 'Message-ID', value: '<m1@corp.example.test>' }
        ],
        from: [{ address: 'alice@corp.example.test', name: 'Alice Example' }],
        to: [{ address: 'helper@mail.example.test' }],
        text: 'x'
      },
      { agentAddress: 'helper@mail.example.test', traceId: 't', receivedAtMs: 1 }
    )
    expect(classOf(email.kind === 'message' ? email.message : undefined)).toBeUndefined()
  })

  it('writes the triggering message’s provenance with its row', async () => {
    const store = await openTestStore()
    const msg = slackMessage()
    const provenance = provenanceOf(msg, '1760000000.000200', { agent: false, audience: 'members' })
    await ingestInboundTranscript({
      store,
      agentId: AGENT,
      msg,
      transcriptChannel: CHANNEL,
      thread: THREAD,
      deliveryThread: THREAD,
      sessionKey: scope().sessionKey,
      ts: '1760000000.000200',
      download: async () => null,
      provenance
    })
    expect(await store.transcriptMessageByRef(scope(), provenance.ref)).toEqual({
      sender: 'U0PERSON',
      ref: provenance.ref,
      authorClass: 'person',
      audience: 'members'
    })
    await store.close()
  })
})

describe('transcript rows', () => {
  const person = (ts: string, audience?: MessageAudience): MessageProvenance => ({
    ref: messageReference({ platform: 'slack', channel: CHANNEL, messageId: ts }),
    authorClass: 'person',
    ...(audience ? { audience } : {})
  })

  it('keep one row and one reference for a message two agents admit and for a redelivery', async () => {
    const store = await openTestStore()
    const provenance = person('10.1', 'members')
    await store.appendTranscript(row('10.1', 'U0PERSON', provenance))
    await store.appendTranscript(row('10.1', 'U0PERSON', provenance, {}, PEER))
    await store.appendTranscript(row('10.1', 'U0PERSON', provenance))
    const mine = await store.dreamTranscriptText(scope(), 50)
    const theirs = await store.dreamTranscriptText(scope(PEER), 50)
    expect(mine).toEqual([{ sender: 'U0PERSON', text: 'message 10.1', kind: 'text', ...provenance }])
    expect(theirs).toEqual(mine)
    await store.close()
  })

  it('read a row written without provenance as unknown, and the agent’s own as an agent’s', async () => {
    const store = await openTestStore()
    await store.appendTranscript(row('10.1', 'U0PERSON'))
    await store.appendTranscript(row('10.2', AGENT))
    await store.appendTranscript(row('10.3', 'B0PEER', undefined, { trustedAgentBot: true }))
    expect(await store.dreamTranscriptText(scope(), 50)).toEqual([
      { sender: 'U0PERSON', text: 'message 10.1', kind: 'text' },
      { sender: AGENT, text: 'message 10.2', kind: 'text', authorClass: 'agent' },
      { sender: 'B0PEER', text: 'message 10.3', kind: 'text', authorClass: 'agent' }
    ])
    await store.close()
  })

  it('stamp a row a history import won once the message itself is delivered, and only once', async () => {
    const store = await openTestStore()
    await store.appendTranscript(row('10.1', 'U0PERSON'))
    await store.appendTranscript(row('10.1', 'U0PERSON', person('10.1', 'members')))
    // A second delivery claiming something else changes nothing.
    await store.appendTranscript(
      row('10.1', 'U0PERSON', {
        ref: messageReference({ platform: 'x', channel: 'y', messageId: 'z' }),
        authorClass: 'agent'
      })
    )
    expect(await store.dreamTranscriptText(scope(), 50)).toEqual([
      { sender: 'U0PERSON', text: 'message 10.1', kind: 'text', ...person('10.1', 'members') }
    ])
    await store.close()
  })

  it('add an audience resolved after the row was written, never a narrower one over it and never to an unstamped row', async () => {
    const store = await openTestStore()
    const late = person('10.1')
    await store.appendTranscript(row('10.1', 'U0PERSON', late))
    await store.appendTranscript(row('10.2', 'U0PERSON'))
    await store.appendTranscript(row('10.3', 'U0PERSON', person('10.3', 'external')))
    const stamp = async (ref: string, audience: MessageAudience) =>
      await store.stampTranscriptAudience({ transcriptChannel: CHANNEL, ref, audience, agentId: AGENT })
    await stamp(late.ref, 'members')
    await stamp(late.ref, 'private')
    await stamp(person('10.2').ref, 'members')
    await stamp(person('10.3').ref, 'members')
    expect((await store.dreamTranscriptText(scope(), 50)).map((r) => r.audience)).toEqual([
      'members',
      undefined,
      'external'
    ])
    // The triggering message's own ingest carries the audience when the first write could not.
    await store.appendTranscript(row('10.4', 'U0PERSON', person('10.4')))
    await store.appendTranscript(row('10.4', 'U0PERSON', person('10.4', 'members')))
    expect((await store.dreamTranscriptText(scope(), 50)).at(-1)?.audience).toBe('members')
    await store.close()
  })

  it('let outside sharing replace a recorded audience, and nothing replace outside sharing', async () => {
    const store = await openTestStore()
    const stamp = async (ref: string, audience: MessageAudience) =>
      await store.stampTranscriptAudience({ transcriptChannel: CHANNEL, ref, audience, agentId: AGENT })
    const audiences = async () => (await store.dreamTranscriptText(scope(), 50)).map((r) => r.audience)
    await store.appendTranscript(row('10.1', 'U0PERSON', person('10.1', 'members')))
    await store.appendTranscript(row('10.2', 'U0PERSON', person('10.2', 'private')))
    await store.appendTranscript(row('10.3', 'U0PERSON', person('10.3', 'members')))
    // A lookup that ended after the place turned external, and a later delivery of the same message that knew it.
    await stamp(person('10.1').ref, 'external')
    await store.appendTranscript(row('10.2', 'U0PERSON', person('10.2', 'external')))
    expect(await audiences()).toEqual(['external', 'external', 'members'])
    await stamp(person('10.1').ref, 'members')
    await store.appendTranscript(row('10.2', 'U0PERSON', person('10.2', 'members')))
    await stamp(person('10.3').ref, 'private')
    expect(await audiences()).toEqual(['external', 'external', 'members'])
    await store.close()
  })

  it('never put provenance on a tool row', async () => {
    const store = await openTestStore()
    await store.appendTranscript({
      ...row('10.1', AGENT, person('10.1', 'members')),
      kind: 'tool',
      text: 'Bash',
      admission: { agentId: AGENT, sessionKey: scope().sessionKey }
    })
    expect(await store.transcriptMessageByRef(scope(), person('10.1').ref)).toBeUndefined()
    await store.close()
  })
})

describe.skipIf(usingPostgresStore())('store migration', () => {
  it('leaves every row from before the columns unknown for good, and stamps rows written after', async () => {
    const path = tempStorePath('ac-provenance-')
    let store = await LocalStore.open(path)
    await store.appendTranscript(row('10.1', 'U0PERSON'))
    await store.appendTranscript(row('10.2', 'U0PERSON'))
    await store.close()
    // Put the file back to the schema before provenance, rows in place.
    const old = new DatabaseSync(path)
    old.exec('DROP INDEX transcript_message_ref')
    old.exec('DROP TABLE transcript_provenance_floor')
    for (const column of ['messageRef', 'authorClass', 'audience'])
      old.exec(`ALTER TABLE transcript DROP COLUMN ${column}`)
    old.exec('PRAGMA user_version = 96')
    old.close()

    store = await LocalStore.open(path)
    const check = new DatabaseSync(path)
    expect(check.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
    expect(check.prepare('SELECT seq FROM transcript_provenance_floor').get()).toEqual(
      check.prepare('SELECT MAX(seq) AS seq FROM transcript').get()
    )
    check.close()

    const legacy: MessageProvenance = {
      ref: messageReference({ platform: 'slack', channel: CHANNEL, messageId: '10.1' }),
      authorClass: 'person',
      audience: 'members'
    }
    // The same message delivered again after the upgrade never makes the old row a witness.
    await store.appendTranscript(row('10.1', 'U0PERSON', legacy))
    await store.stampTranscriptAudience({
      transcriptChannel: CHANNEL,
      ref: legacy.ref,
      audience: 'members',
      agentId: AGENT
    })
    expect(await store.transcriptMessageByRef(scope(), legacy.ref)).toBeUndefined()
    const fresh: MessageProvenance = {
      ...legacy,
      ref: messageReference({ platform: 'slack', channel: CHANNEL, messageId: '10.3' })
    }
    await store.appendTranscript(row('10.3', 'U0PERSON'))
    await store.appendTranscript(row('10.3', 'U0PERSON', fresh))
    expect(await store.dreamTranscriptText(scope(), 50)).toEqual([
      { sender: 'U0PERSON', text: 'message 10.1', kind: 'text' },
      { sender: 'U0PERSON', text: 'message 10.2', kind: 'text' },
      { sender: 'U0PERSON', text: 'message 10.3', kind: 'text', ...fresh }
    ])
    await store.close()
  })

  it('sets no floor on a store created at the current schema', async () => {
    const path = tempStorePath('ac-provenance-')
    const store = await LocalStore.open(path)
    await store.close()
    const check = new DatabaseSync(path)
    expect(check.prepare('SELECT COUNT(*) AS n FROM transcript_provenance_floor').get()).toEqual({ n: 0 })
    check.close()
  })
})

describe('witness verifier', () => {
  const SESSION = 'session-outward-1'
  const sessions: Record<string, CitedSession & { agentId: string }> = {
    [SESSION]: { agentId: AGENT, key: scope().sessionKey, platform: 'slack', channel: CHANNEL, thread: THREAD },
    'session-dm': {
      agentId: AGENT,
      key: scope(AGENT, 'D0DM', 'D0DM').sessionKey,
      platform: 'slack',
      channel: 'D0DM',
      thread: 'D0DM'
    },
    'session-group': {
      agentId: AGENT,
      key: scope(AGENT, 'G0GROUP', 'g1').sessionKey,
      platform: 'telegram',
      channel: 'G0GROUP',
      thread: 'g1'
    },
    'session-code-host': {
      agentId: AGENT,
      key: scope(AGENT, 'example-org/example-repo', 'pr-1').sessionKey,
      platform: 'github',
      channel: 'example-org/example-repo',
      thread: 'pr-1'
    },
    'session-hook': {
      agentId: AGENT,
      key: scope(AGENT, 'hook-1', 'delivery-1').sessionKey,
      platform: 'hook',
      channel: 'hook-1',
      thread: 'delivery-1'
    },
    'session-peer': { agentId: PEER, key: scope(PEER).sessionKey, platform: 'slack', channel: CHANNEL, thread: THREAD }
  }
  const verifierOver = (
    store: LocalStore,
    agents: string[] = [AGENT, PEER],
    external: string[] = [],
    now: Partial<Pick<WitnessVerifierDeps, 'authorNow' | 'outsidersNow'>> = {}
  ) =>
    new WitnessVerifier({
      authorNow: async () => 'member',
      outsidersNow: async () => 'none',
      ...now,
      session: async (agentId, sessionId) =>
        sessions[sessionId]?.agentId === agentId ? sessions[sessionId] : undefined,
      transcriptChannel: (session) => session.channel,
      message: async (s, ref) => await store.transcriptMessageByRef(s, ref),
      conversation: (platform) => ['slack', 'telegram', 'webchat'].includes(platform),
      placeNow: async (_agentId, session) => (external.includes(session.channel) ? 'external' : 'internal'),
      agent: (id) => agents.includes(id)
    })
  const stamped = (
    channel: string,
    ts: string,
    authorClass: MessageProvenance['authorClass'],
    audience: MessageAudience | undefined,
    platform = 'slack'
  ): MessageProvenance => ({
    ref: messageReference({ platform, channel, messageId: ts }),
    ...(authorClass ? { authorClass } : {}),
    ...(audience ? { audience } : {})
  })

  it('passes a person’s message in a confirmed members-only public channel', async () => {
    const store = await openTestStore()
    const provenance = stamped(CHANNEL, '10.1', 'person', 'members')
    await store.appendTranscript(row('10.1', 'U0PERSON', provenance))
    expect(await verifierOver(store).verify({ agentId: AGENT, sessionId: SESSION, ref: provenance.ref })).toEqual({
      witness: true,
      supports: 'witness',
      sessionId: SESSION,
      reference: provenance.ref,
      authorClass: 'person',
      audience: 'members'
    })
    await store.close()
  })

  it('refuses an agent’s message, an integration’s, and a row whose author nothing proved', async () => {
    const store = await openTestStore()
    const verify = async (ref: string) => await verifierOver(store).verify({ agentId: AGENT, sessionId: SESSION, ref })
    const agent = stamped(CHANNEL, '10.1', 'agent', 'members')
    const integration = stamped(CHANNEL, '10.2', 'integration', 'members')
    const unproven = stamped(CHANNEL, '10.3', undefined, 'members')
    // A row claiming a person under an id the daemon knows as an agent.
    const impostor = stamped(CHANNEL, '10.4', 'person', 'members')
    await store.appendTranscript(row('10.1', 'B0AGENT', agent))
    await store.appendTranscript(row('10.2', 'B0WEBHOOK', integration))
    await store.appendTranscript(row('10.3', 'U0SOMEONE', unproven))
    await store.appendTranscript(row('10.4', PEER, impostor))
    expect(await verify(agent.ref)).toMatchObject({ witness: false, refusal: 'author', authorClass: 'agent' })
    expect(await verify(integration.ref)).toMatchObject({
      witness: false,
      refusal: 'author',
      authorClass: 'integration'
    })
    expect(await verify(unproven.ref)).toMatchObject({ witness: false, refusal: 'author', authorClass: 'unknown' })
    expect(await verify(impostor.ref)).toMatchObject({ witness: false, refusal: 'author', authorClass: 'agent' })
    await store.close()
  })

  it('calls a DM and an unconfirmed group a private share, never a witness, and refuses outsiders and a row with no audience', async () => {
    const store = await openTestStore()
    const dm = stamped('D0DM', '10.1', 'person', 'private')
    const group = stamped('G0GROUP', '10.2', 'person', 'unconfirmed', 'telegram')
    const external = stamped(CHANNEL, '10.3', 'person', 'external')
    const pending = stamped(CHANNEL, '10.4', 'person', undefined)
    await store.appendTranscript(row('10.1', 'U0PERSON', dm, { channel: 'D0DM', thread: 'D0DM' }))
    await store.appendTranscript(row('10.2', 'U0PERSON', group, { channel: 'G0GROUP', thread: 'g1' }))
    await store.appendTranscript(row('10.3', 'U0PERSON', external))
    await store.appendTranscript(row('10.4', 'U0PERSON', pending))
    const verifier = verifierOver(store)
    expect(await verifier.verify({ agentId: AGENT, sessionId: 'session-dm', ref: dm.ref })).toEqual({
      witness: false,
      supports: 'private-share',
      sessionId: 'session-dm',
      reference: dm.ref,
      authorClass: 'person',
      audience: 'private'
    })
    expect(await verifier.verify({ agentId: AGENT, sessionId: 'session-group', ref: group.ref })).toEqual({
      witness: false,
      supports: 'private-share',
      sessionId: 'session-group',
      reference: group.ref,
      authorClass: 'person',
      audience: 'unconfirmed'
    })
    const outsiders = await verifier.verify({ agentId: AGENT, sessionId: SESSION, ref: external.ref })
    expect(outsiders).toMatchObject({ witness: false, refusal: 'audience', audience: 'external' })
    expect(outsiders.supports).toBeUndefined()
    const unresolved = await verifier.verify({ agentId: AGENT, sessionId: SESSION, ref: pending.ref })
    expect(unresolved).toMatchObject({ witness: false, refusal: 'audience', authorClass: 'person' })
    expect(unresolved.audience).toBeUndefined()
    expect(unresolved.supports).toBeUndefined()
    await store.close()
  })

  it('refuses a code host’s and a hook’s session even for a row stamped as a witness', async () => {
    const store = await openTestStore()
    const comment = stamped('example-org/example-repo', '10.1', 'person', 'members', 'github')
    const delivery = stamped('hook-1', '10.2', 'person', 'members', 'hook')
    await store.appendTranscript(
      row('10.1', 'outside-contributor', comment, { channel: 'example-org/example-repo', thread: 'pr-1' })
    )
    await store.appendTranscript(row('10.2', 'someone', delivery, { channel: 'hook-1', thread: 'delivery-1' }))
    const verifier = verifierOver(store)
    expect(await verifier.verify({ agentId: AGENT, sessionId: 'session-code-host', ref: comment.ref })).toEqual({
      witness: false,
      refusal: 'no-conversation',
      sessionId: 'session-code-host',
      authorClass: 'unknown'
    })
    expect(await verifier.verify({ agentId: AGENT, sessionId: 'session-hook', ref: delivery.ref })).toMatchObject({
      witness: false,
      refusal: 'no-conversation'
    })
    await store.close()
  })

  it('refuses a legacy row, a message outside the cited session, another agent’s session and a malformed citation', async () => {
    const store = await openTestStore()
    const elsewhere = stamped(CHANNEL, '10.2', 'person', 'members')
    await store.appendTranscript(row('10.1', 'U0PERSON'))
    await store.appendTranscript(row('10.2', 'U0PERSON', elsewhere, { thread: 'another-thread' }, PEER))
    const verifier = verifierOver(store)
    const legacyRef = messageReference({ platform: 'slack', channel: CHANNEL, messageId: '10.1' })
    expect(await verifier.verify({ agentId: AGENT, sessionId: SESSION, ref: legacyRef })).toEqual({
      witness: false,
      refusal: 'unknown-message',
      sessionId: SESSION,
      authorClass: 'unknown'
    })
    // Admitted by a peer in another thread: not in the session this agent cites.
    expect(await verifier.verify({ agentId: AGENT, sessionId: SESSION, ref: elsewhere.ref })).toMatchObject({
      witness: false,
      refusal: 'unknown-message'
    })
    expect(await verifier.verify({ agentId: AGENT, sessionId: 'session-peer', ref: elsewhere.ref })).toMatchObject({
      witness: false,
      refusal: 'unknown-session'
    })
    expect(await verifier.verify({ agentId: AGENT, sessionId: 'no-such-session', ref: elsewhere.ref })).toMatchObject({
      witness: false,
      refusal: 'unknown-session'
    })
    for (const ref of ['', 'U0PERSON: releases go out on Tuesdays', `${elsewhere.ref}x`])
      expect(await verifier.verify({ agentId: AGENT, sessionId: SESSION, ref })).toEqual({
        witness: false,
        refusal: 'malformed',
        authorClass: 'unknown'
      })
    await store.close()
  })

  it('refuses when a lookup fails', async () => {
    const verifier = new WitnessVerifier({
      session: async () => sessions[SESSION],
      transcriptChannel: (session) => session.channel,
      message: async () => {
        throw new Error('store unavailable')
      },
      conversation: () => true,
      placeNow: async () => 'internal',
      authorNow: async () => 'member',
      outsidersNow: async () => 'none',
      agent: () => false
    })
    const ref = messageReference({ platform: 'slack', channel: CHANNEL, messageId: '10.1' })
    expect(await verifier.verify({ agentId: AGENT, sessionId: SESSION, ref })).toMatchObject({ witness: false })
  })

  it('refuses a guest’s or an outside person’s own message, and one whose author the platform cannot vouch for', async () => {
    const store = await openTestStore()
    const witness = stamped(CHANNEL, '10.1', 'person', 'members')
    const share = stamped('D0DM', '10.2', 'person', 'private')
    await store.appendTranscript(row('10.1', 'U0GUEST', witness))
    await store.appendTranscript(row('10.2', 'U0GUEST', share, { channel: 'D0DM', thread: 'D0DM' }))
    const asked: string[] = []
    const guest = verifierOver(store, [AGENT, PEER], [], {
      authorNow: async (_agentId, session, sender) => {
        asked.push(`${session.channel}:${sender}`)
        return 'outside'
      }
    })
    expect(await guest.verify({ agentId: AGENT, sessionId: SESSION, ref: witness.ref })).toEqual({
      witness: false,
      refusal: 'author-outside',
      sessionId: SESSION,
      reference: witness.ref,
      authorClass: 'person',
      audience: 'external'
    })
    // A 1:1 DM is not a place that turns external, so its recorded audience stands beside the refusal.
    const dm = await guest.verify({ agentId: AGENT, sessionId: 'session-dm', ref: share.ref })
    expect(dm).toMatchObject({ witness: false, refusal: 'author-outside', audience: 'private' })
    expect(dm.supports).toBeUndefined()
    expect(asked).toEqual([`${CHANNEL}:U0GUEST`, 'D0DM:U0GUEST'])
    for (const authorNow of [
      async () => 'unknown' as const,
      async () => {
        throw new Error('platform lookup failed')
      }
    ]) {
      const unsure = verifierOver(store, [AGENT, PEER], [], { authorNow })
      expect(await unsure.verify({ agentId: AGENT, sessionId: SESSION, ref: witness.ref })).toMatchObject({
        witness: false,
        refusal: 'author-unconfirmed',
        audience: 'members'
      })
    }
    await store.close()
  })

  it('refuses a witness once a guest is found among the place’s members, and when its members cannot be told', async () => {
    const store = await openTestStore()
    const witness = stamped(CHANNEL, '10.1', 'person', 'members')
    const share = stamped('D0DM', '10.2', 'person', 'private')
    await store.appendTranscript(row('10.1', 'U0PERSON', witness))
    await store.appendTranscript(row('10.2', 'U0PERSON', share, { channel: 'D0DM', thread: 'D0DM' }))
    let asked = 0
    const found = verifierOver(store, [AGENT, PEER], [], {
      outsidersNow: async () => {
        asked += 1
        return 'present'
      }
    })
    expect(await found.verify({ agentId: AGENT, sessionId: SESSION, ref: witness.ref })).toEqual({
      witness: false,
      refusal: 'audience',
      sessionId: SESSION,
      reference: witness.ref,
      authorClass: 'person',
      audience: 'external'
    })
    // Only a witness speaks for a members-only channel, so a private share never asks about its place's members.
    expect(await found.verify({ agentId: AGENT, sessionId: 'session-dm', ref: share.ref })).toMatchObject({
      witness: false,
      supports: 'private-share'
    })
    expect(asked).toBe(1)
    const unsure = verifierOver(store, [AGENT, PEER], [], { outsidersNow: async () => 'unknown' })
    expect(await unsure.verify({ agentId: AGENT, sessionId: SESSION, ref: witness.ref })).toMatchObject({
      witness: false,
      refusal: 'audience-unconfirmed',
      audience: 'members'
    })
    await store.close()
  })

  it('refuses a row recorded as members-only once its place is known to hold people from outside', async () => {
    const store = await openTestStore()
    const witness = stamped(CHANNEL, '10.1', 'person', 'members')
    const share = stamped('D0DM', '10.2', 'person', 'private')
    await store.appendTranscript(row('10.1', 'U0PERSON', witness))
    await store.appendTranscript(row('10.2', 'U0PERSON', share, { channel: 'D0DM', thread: 'D0DM' }))
    const citation = { agentId: AGENT, sessionId: SESSION, ref: witness.ref }
    expect(await verifierOver(store).verify(citation)).toMatchObject({ witness: true, supports: 'witness' })
    // The stored audience is what was known at ingestion; what is known now wins.
    const now = verifierOver(store, [AGENT, PEER], [CHANNEL, 'D0DM'])
    expect(await now.verify(citation)).toEqual({
      witness: false,
      refusal: 'audience',
      sessionId: SESSION,
      reference: witness.ref,
      authorClass: 'person',
      audience: 'external'
    })
    expect(await now.verify({ agentId: AGENT, sessionId: 'session-dm', ref: share.ref })).toMatchObject({
      witness: false,
      refusal: 'audience',
      audience: 'external'
    })
    await store.close()
  })

  it('refuses when the place’s audience cannot be confirmed now: a lookup that throws, cannot say, or never answers', async () => {
    const store = await openTestStore()
    const witness = stamped(CHANNEL, '10.1', 'person', 'members')
    const share = stamped('D0DM', '10.2', 'person', 'private')
    const agent = stamped(CHANNEL, '10.3', 'agent', 'members')
    await store.appendTranscript(row('10.1', 'U0PERSON', witness))
    await store.appendTranscript(row('10.2', 'U0PERSON', share, { channel: 'D0DM', thread: 'D0DM' }))
    await store.appendTranscript(row('10.3', 'B0AGENT', agent))
    let asked = 0
    const failing: Record<string, () => Promise<PlaceStandingNow>> = {
      throws: async () => {
        throw new Error('platform lookup failed')
      },
      unknown: async () => 'unknown',
      hangs: async () => await new Promise<PlaceStandingNow>(() => {})
    }
    for (const placeNow of Object.values(failing)) {
      const verifier = new WitnessVerifier({
        session: async (_agentId, sessionId) => sessions[sessionId],
        transcriptChannel: (session) => session.channel,
        message: async (s, ref) => await store.transcriptMessageByRef(s, ref),
        conversation: () => true,
        placeNow: async () => {
          asked += 1
          return await placeNow()
        },
        placeNowTimeoutMs: 20,
        authorNow: async () => 'member',
        outsidersNow: async () => 'none',
        agent: () => false
      })
      expect(await verifier.verify({ agentId: AGENT, sessionId: SESSION, ref: witness.ref })).toEqual({
        witness: false,
        refusal: 'audience-unconfirmed',
        sessionId: SESSION,
        reference: witness.ref,
        authorClass: 'person',
        audience: 'members'
      })
      // A private share rests on the same check, so it is refused the same way.
      const dm = await verifier.verify({ agentId: AGENT, sessionId: 'session-dm', ref: share.ref })
      expect(dm).toMatchObject({ witness: false, refusal: 'audience-unconfirmed', audience: 'private' })
      expect(dm.supports).toBeUndefined()
      // A message that supports nothing on its own record is refused before anything is asked.
      expect(await verifier.verify({ agentId: AGENT, sessionId: SESSION, ref: agent.ref })).toMatchObject({
        refusal: 'author'
      })
    }
    expect(asked).toBe(6)
    await store.close()
  })

  it('names the class a message supports by one rule, and cites only what a person posted', () => {
    const ref = messageReference({ platform: 'slack', channel: CHANNEL, messageId: '10.1' })
    const person = { ref, authorClass: 'person' as const }
    expect(evidenceSupport({ ...person, audience: 'members' })).toBe('witness')
    expect(evidenceSupport({ ...person, audience: 'private' })).toBe('private-share')
    expect(evidenceSupport({ ...person, audience: 'unconfirmed' })).toBe('private-share')
    expect(evidenceSupport({ ...person, audience: 'external' })).toBeUndefined()
    expect(evidenceSupport(person)).toBeUndefined()
    expect(evidenceSupport({ authorClass: 'person', audience: 'members' })).toBeUndefined()
    for (const authorClass of ['agent', 'integration', 'unknown'] as const) {
      expect(evidenceSupport({ ref, authorClass, audience: 'members' })).toBeUndefined()
      expect(isCitable({ ref, authorClass, audience: 'members' })).toBe(false)
    }
    // Citable in any place, with outsiders and before an audience is known too: the check, not the citation, decides.
    for (const audience of ['members', 'private', 'unconfirmed', 'external', undefined] as const)
      expect(isCitable({ ...person, audience })).toBe(true)
    expect(isCitable({ authorClass: 'person', audience: 'members' })).toBe(false)
  })
})

describe('dream session file', () => {
  const ref = (messageId: string) => messageReference({ platform: 'slack', channel: CHANNEL, messageId })
  const plain = [
    { sender: 'U0PERSON', text: 'releases go out on Tuesdays', kind: 'text' },
    { sender: 'U0PERSON', text: 'releases go out on Tuesdays', kind: 'text' },
    { sender: 'U0PERSON', text: 'unless it is a holiday', kind: 'text' },
    { sender: AGENT, text: 'noted', kind: 'text' },
    { sender: 'B0WEBHOOK', text: 'deploy finished', kind: 'text' },
    { sender: 'U0SOMEONE', text: 'thanks', kind: 'text' },
    { sender: AGENT, text: 'Bash', kind: 'tool', input: 'npm run deploy' }
  ]
  const carried = [
    { ...plain[0]!, ref: ref('10.1'), authorClass: 'person' as const, audience: 'members' as const },
    { ...plain[1]!, ref: ref('10.2'), authorClass: 'person' as const, audience: 'private' as const },
    // A person's message whose audience was never recorded is still that person's.
    { ...plain[2]!, ref: ref('10.3'), authorClass: 'person' as const },
    { ...plain[3]!, ref: ref('10.4'), authorClass: 'agent' as const, audience: 'members' as const },
    { ...plain[4]!, ref: ref('10.5'), authorClass: 'integration' as const, audience: 'members' as const },
    { ...plain[5]!, ref: ref('10.6'), audience: 'members' as const },
    plain[6]!
  ]
  const expected = [
    'session: sess-1',
    '',
    'U0PERSON: releases go out on Tuesdays',
    'U0PERSON: releases go out on Tuesdays',
    'U0PERSON: unless it is a holiday',
    `${AGENT}: noted`,
    'B0WEBHOOK: deploy finished',
    'U0SOMEONE: thanks',
    '[tool] Bash npm run deploy'
  ].join('\n')

  it('is byte-identical by default, whatever provenance its rows carry', () => {
    expect(renderDreamSessionFile({ sessionId: 'sess-1', rows: plain })).toBe(expected)
    expect(renderDreamSessionFile({ sessionId: 'sess-1', rows: carried })).toBe(expected)
    expect(renderDreamSessionFile({ sessionId: 'sess-1', rows: carried }, {})).toBe(expected)
    expect(renderDreamSessionFile({ sessionId: 'sess-1', rows: carried }, { citations: false })).toBe(expected)
  })

  it('cites every message a person posted when asked, in any place, and no agent’s, integration’s or unproven one', () => {
    const file = renderDreamSessionFile({ sessionId: 'sess-1', rows: carried }, { citations: true })
    expect(file).toBe(
      [
        'session: sess-1',
        '',
        `U0PERSON [${ref('10.1')}]: releases go out on Tuesdays`,
        `U0PERSON [${ref('10.2')}]: releases go out on Tuesdays`,
        `U0PERSON [${ref('10.3')}]: unless it is a holiday`,
        `${AGENT}: noted`,
        'B0WEBHOOK: deploy finished',
        'U0SOMEONE: thanks',
        '[tool] Bash npm run deploy'
      ].join('\n')
    )
    // Rows with nothing recorded render as they always have, also with citations on.
    expect(renderDreamSessionFile({ sessionId: 'sess-1', rows: plain }, { citations: true })).toBe(expected)
  })
})
