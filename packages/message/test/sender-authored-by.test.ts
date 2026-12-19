// What each platform's normalizer can say about who posted a message (organization-handbook.md §6.2).
import { describe, expect, it } from 'vitest'
import { NormalizedPlatformMessageSchema } from '@agentconnect.md/protocol'
import { normalizeDingTalkMessage } from '../src/dingtalk-message.js'
import { normalizeDiscordMessage, type DiscordMessageLike } from '../src/discord-message.js'
import { normalizeEmailMessage } from '../src/email-message.js'
import { feishuEventToMessageLike, normalizeFeishuMessage } from '../src/feishu-message.js'
import { normalizeGoogleChatEvent } from '../src/google-chat-message.js'
import { normalizeMattermostMessage } from '../src/mattermost-message.js'
import { normalizeMsTeamsActivity } from '../src/msteams-message.js'
import { normalizeQQMessage } from '../src/qq-message.js'
import { normalizeSlackMessage, slackAuthoredBy } from '../src/slack-message.js'
import { normalizeTelegramMessage, type TelegramMessage } from '../src/telegram-message.js'
import { normalizeWeChatMessage } from '../src/wechat-message.js'
import { normalizeWeComMessage } from '../src/wecom-message.js'
import { ROBOT, groupMention as dingTalkGroupMention } from './fixtures/dingtalk-messages.js'
import { AGENT, groupNew } from './fixtures/email-messages.js'
import { APP, spaceMention } from './fixtures/google-chat-events.js'
import {
  BOT_USER_ID,
  BOT_USERNAME,
  SERVER_URL,
  postWithRichAttachments,
  publicChannelMention
} from './fixtures/mattermost-messages.js'
import { APP_ID, TENANT, channelPost } from './fixtures/msteams-activities.js'
import { BOT as WECHAT_BOT, USER as WECHAT_USER, text as weChatText } from './fixtures/wechat-messages.js'
import { BOT as WECOM_BOT, groupMention as weComGroupMention } from './fixtures/wecom-messages.js'

const slack = { type: 'message', channel: 'C0EXAMPLE', ts: '1760000000.000100', text: 'ship it' }

describe('a sender the platform says is a person', () => {
  it('Slack: a member’s own post, also with a file or broadcast to the channel', () => {
    expect(normalizeSlackMessage({ ...slack, user: 'U0EXAMPLE' })?.sender.authoredBy).toBe('person')
    expect(slackAuthoredBy({ user: 'U0EXAMPLE', subtype: 'file_share' })).toBe('person')
    expect(slackAuthoredBy({ user: 'U0EXAMPLE', subtype: 'thread_broadcast' })).toBe('person')
  })

  it('Slack: a bot identity is an integration, and nothing else is said to be a person', () => {
    expect(normalizeSlackMessage({ ...slack, user: 'U0BOT', bot_id: 'B0EXAMPLE' })?.sender.authoredBy).toBe(
      'integration'
    )
    expect(slackAuthoredBy({ subtype: 'bot_message' })).toBe('integration')
    // An app posting with the member's own token, a system notice, Slackbot, and an event naming no user.
    expect(normalizeSlackMessage({ ...slack, user: 'U0EXAMPLE', app_id: 'A0EXAMPLE' })?.sender.authoredBy).toBe(
      undefined
    )
    expect(slackAuthoredBy({ user: 'U0EXAMPLE', subtype: 'channel_join' })).toBeUndefined()
    expect(slackAuthoredBy({ user: 'USLACKBOT' })).toBeUndefined()
    expect(slackAuthoredBy({})).toBeUndefined()
  })

  it('Discord: an author it does not mark as a bot or webhook', () => {
    const message: DiscordMessageLike = {
      id: '100000000000000010',
      channelId: '100000000000000001',
      content: 'ship it',
      authorId: '100000000000000002',
      authorIsBot: false,
      inGuild: true,
      isThread: false,
      mentionUserIds: [],
      attachments: []
    }
    expect(normalizeDiscordMessage(message, { traceId: 't' }).sender.authoredBy).toBe('person')
    expect(normalizeDiscordMessage({ ...message, authorIsBot: true }, { traceId: 't' }).sender.authoredBy).toBe(
      'integration'
    )
  })

  it('Telegram: a user account posting as itself, never on behalf of a chat', () => {
    const message: TelegramMessage = {
      message_id: 7,
      chat: { id: -1001, type: 'supergroup' },
      from: { id: 42, is_bot: false, first_name: 'Example' },
      text: 'ship it'
    }
    const authoredBy = (m: TelegramMessage) => normalizeTelegramMessage(m, { traceId: 't' }).sender.authoredBy
    expect(authoredBy(message)).toBe('person')
    expect(authoredBy({ ...message, from: { id: 43, is_bot: true } })).toBe('integration')
    // A channel's automatic forward names the service account as a non-bot `from`.
    expect(authoredBy({ ...message, sender_chat: { id: -1002 } })).toBeUndefined()
    expect(authoredBy({ ...message, from: { id: 42 } })).toBeUndefined()
    const { from: _from, ...anonymous } = message
    expect(authoredBy(anonymous)).toBeUndefined()
  })

  it('Feishu: an event whose sender type is user', () => {
    const event = (senderType?: string) =>
      normalizeFeishuMessage(
        feishuEventToMessageLike({
          sender: { sender_id: { open_id: 'ou_example', union_id: 'on_example' }, sender_type: senderType },
          message: { message_id: 'om_1', chat_id: 'oc_1', chat_type: 'group', content: '{"text":"ship it"}' }
        }),
        { traceId: 't' }
      ).sender.authoredBy
    expect(event('user')).toBe('person')
    expect(event('app')).toBe('integration')
    expect(event()).toBeUndefined()
  })

  it('Mattermost: only an account the server’s own profile says is not a bot', () => {
    const context = { botUserId: BOT_USER_ID, botUsername: BOT_USERNAME, serverUrl: SERVER_URL, traceId: 't' }
    const person = normalizeMattermostMessage(publicChannelMention, { ...context, senderIsPerson: true })
    expect(person?.sender.authoredBy).toBe('person')
    // Props are the author's to set, so their silence about a bot is not the server's word.
    expect(normalizeMattermostMessage(publicChannelMention, context)?.sender.authoredBy).toBeUndefined()
    const bot = normalizeMattermostMessage(postWithRichAttachments, { ...context, senderIsPerson: true })
    expect(bot?.sender.authoredBy).toBe('integration')
  })

  it('Microsoft Teams: an activity from a directory user', () => {
    const result = normalizeMsTeamsActivity(channelPost, { appId: APP_ID, tenantId: TENANT, traceId: 't' })
    expect(result.kind === 'message' && result.message.sender.authoredBy).toBe('person')
    const { aadObjectId: _aad, ...from } = channelPost.from as Record<string, unknown>
    const unnamed = normalizeMsTeamsActivity(
      { ...channelPost, from },
      { appId: APP_ID, tenantId: TENANT, traceId: 't' }
    )
    expect(unnamed.kind === 'message' && unnamed.message.sender.authoredBy).toBe(undefined)
  })

  it('Google Chat: a sender it types HUMAN, the only kind that is normalized', () => {
    const result = normalizeGoogleChatEvent(spaceMention, { appUserName: APP, traceId: 't' })
    expect(result.kind === 'message' && result.message.sender.authoredBy).toBe('person')
  })
})

describe('a platform whose events carry no author type', () => {
  it('DingTalk, WeCom, WeChat, QQ and email say nothing, so their senders stay unproven', () => {
    const dingTalk = normalizeDingTalkMessage(dingTalkGroupMention, { robotCode: ROBOT, traceId: 't' })
    const weCom = normalizeWeComMessage(weComGroupMention, { botId: WECOM_BOT, traceId: 't' })?.message
    const weChat = normalizeWeChatMessage(weChatText, {
      botId: WECHAT_BOT,
      boundUserId: WECHAT_USER,
      traceId: 't'
    })?.message
    const qq = normalizeQQMessage(
      '100',
      { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE', senderId: 'user', messageId: 'm1', content: 'hello' },
      't'
    )
    const email = normalizeEmailMessage(groupNew, { agentAddress: AGENT, traceId: 't', receivedAtMs: 1 })
    const messages = [dingTalk, weCom, weChat, qq, email.kind === 'message' ? email.message : undefined]
    for (const message of messages) {
      expect(message).toBeTruthy()
      expect(message!.sender.authoredBy).toBeUndefined()
    }
  })
})

describe('the wire contract', () => {
  it('carries the author field and still reads a message from a sender that omits it', () => {
    const message = normalizeSlackMessage({ ...slack, user: 'U0EXAMPLE' }, { traceId: 't' })!
    expect(NormalizedPlatformMessageSchema.parse(message).sender.authoredBy).toBe('person')
    const { authoredBy: _dropped, ...older } = message.sender
    expect(NormalizedPlatformMessageSchema.parse({ ...message, sender: older }).sender.authoredBy).toBeUndefined()
    expect(
      NormalizedPlatformMessageSchema.safeParse({ ...message, sender: { ...older, authoredBy: 'agent' } }).success
    ).toBe(false)
  })
})
