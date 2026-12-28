import { describe, it, expect } from 'vitest'
import { continuableOrigin, originKindOf } from './frames/route.js'
import {
  DEFAULT_MANIFEST,
  DINGTALK_PLATFORM,
  EMAIL_PLATFORM,
  GOOGLE_CHAT_PLATFORM,
  MATTERMOST_PLATFORM,
  MSTEAMS_PLATFORM,
  WECHAT_PLATFORM,
  WECOM_PLATFORM,
  manifestFor
} from './platform-manifest.js'

/**
 * The §5 manifest's load-bearing claim is not its field values — those are
 * checked by the behavior tests of the branches they replaced. It is that lookup
 * is TOTAL and its miss arm is FAIL-CLOSED, because the branches being retired
 * were all written as "Slack does X, everyone else does Y". If an unregistered id
 * ever resolved to a Slack-shaped answer, an unknown platform would take a path
 * it cannot serve.
 */
describe('platform manifest', () => {
  it('is total — an unregistered id resolves rather than throwing', () => {
    const m = manifestFor('some-future-platform')
    expect(m.platform).toBe('some-future-platform')
    expect(m.membershipEnumeration).toBe(DEFAULT_MANIFEST.membershipEnumeration)
  })

  it('stays total for Object.prototype keys', () => {
    // A plain-record table would return inherited members here — `constructor`
    // would spread a function and advertise an undefined axis, which is fail-OPEN
    // in exactly the guarantee above. Hence the Map.
    for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      const m = manifestFor(key)
      expect(m.platform).toBe(key)
      expect(m.membershipEnumeration).toBe(DEFAULT_MANIFEST.membershipEnumeration)
    }
  })

  it('defaults to the conservative arm of every axis', () => {
    // No authoritative enumeration API is assumed to exist. That is the "everyone
    // else" arm of the branches this replaces.
    expect(DEFAULT_MANIFEST.membershipEnumeration).toBe('observed')
  })

  it('lists conversations on every platform but Email, and on an unknown id', () => {
    expect(DEFAULT_MANIFEST.listsConversations).toBe(true)
    for (const p of ['slack', 'telegram', 'discord', 'feishu', 'linear', MATTERMOST_PLATFORM, 'some-future-platform'])
      expect(manifestFor(p).listsConversations, p).toBe(true)
    expect(manifestFor(EMAIL_PLATFORM).listsConversations).toBe(false)
  })

  it('keeps Slack and Mattermost as the authoritative-enumeration platforms', () => {
    for (const p of ['slack', 'telegram', 'discord', 'feishu', MATTERMOST_PLATFORM]) {
      expect(manifestFor(p).membershipEnumeration === 'authoritative', p).toBe(
        p === 'slack' || p === MATTERMOST_PLATFORM
      )
    }
  })

  it('admits bot senders on Slack and Mattermost — and never on an unknown id', () => {
    // Relay arbitration reads this BEFORE any target resolves (§8): a `true`
    // platform admits a third-party bot via explicit mention; everyone else and
    // every unknown id stays on the drop arm the retired `!== 'slack'` encoded.
    for (const p of ['slack', MATTERMOST_PLATFORM]) {
      expect(manifestFor(p).botSenderRouting, p).toBe(true)
    }
    for (const p of ['telegram', 'discord', 'feishu']) {
      expect(manifestFor(p).botSenderRouting, p).toBe(false)
    }
    expect(manifestFor('some-future-platform').botSenderRouting).toBe(false)
    expect(DEFAULT_MANIFEST.botSenderRouting).toBe(false)
  })

  it('declares multi-agent bots on Slack and Linear, and nowhere else', () => {
    // The CP's two install-time gates read this before a bot is reused or a
    // daemon is reached; it retired a core `platform === 'slack'` predicate, so
    // the Slack arm is an equivalence and Linear is the whole new behavior.
    for (const p of ['slack', 'linear']) expect(manifestFor(p).multiAgentShareable, p).toBe(true)
    for (const p of ['telegram', 'discord', 'feishu', MATTERMOST_PLATFORM])
      expect(manifestFor(p).multiAgentShareable, p).toBe(false)
    expect(manifestFor('some-future-platform').multiAgentShareable).toBe(false)
    expect(DEFAULT_MANIFEST.multiAgentShareable).toBe(false)
  })

  it('declares owner-as-default on Linear, and nowhere else', () => {
    // One CP read hangs off this before any route or owner exists: the compile projects a row's
    // owner into `conversationDefaults` and emits no channel-scoped route for it.
    expect(manifestFor('linear').ownerAsDefault).toBe(true)
    for (const p of ['slack', 'telegram', 'discord', 'feishu', MATTERMOST_PLATFORM])
      expect(manifestFor(p).ownerAsDefault, p).toBe(false)
    expect(manifestFor('some-future-platform').ownerAsDefault).toBe(false)
    expect(DEFAULT_MANIFEST.ownerAsDefault).toBe(false)
  })

  it('declares addressing by construction on Linear, Google Chat, DingTalk and WeCom, and nowhere else', () => {
    // The decision gate reads it: a follow-up in a session the agent holds is a continuation on a
    // platform whose every delivery already addresses the app — Linear's events, the others' mentions.
    expect(manifestFor('linear').addressedByConstruction).toBe(true)
    expect(manifestFor(GOOGLE_CHAT_PLATFORM).addressedByConstruction).toBe(true)
    expect(manifestFor(DINGTALK_PLATFORM).addressedByConstruction).toBe(true)
    expect(manifestFor(WECOM_PLATFORM).addressedByConstruction).toBe(true)
    // Teams delivers every message its resource-specific consent covers, so a mention there is a fresh address, as on Slack.
    for (const p of ['slack', 'telegram', 'discord', 'feishu', 'qq', MSTEAMS_PLATFORM, MATTERMOST_PLATFORM])
      expect(manifestFor(p).addressedByConstruction, p).toBe(false)
    expect(manifestFor('some-future-platform').addressedByConstruction).toBe(false)
  })

  it('lets rooms append everywhere but Linear, DMs only on Slack, and group DMs on Slack and Mattermost', () => {
    // The spec projection reads it to give an assistant-mode agent one session per place; an unknown id forces nothing.
    for (const p of [
      'slack',
      'telegram',
      'discord',
      'feishu',
      'qq',
      GOOGLE_CHAT_PLATFORM,
      DINGTALK_PLATFORM,
      MSTEAMS_PLATFORM,
      WECOM_PLATFORM,
      MATTERMOST_PLATFORM
    ])
      expect(manifestFor(p).appendKinds, p).toContain('channel')
    expect(manifestFor('linear').appendKinds).toEqual([])
    for (const p of [
      'telegram',
      'discord',
      'feishu',
      'qq',
      GOOGLE_CHAT_PLATFORM,
      DINGTALK_PLATFORM,
      MSTEAMS_PLATFORM,
      WECOM_PLATFORM,
      MATTERMOST_PLATFORM,
      'linear'
    ])
      expect(manifestFor(p).appendKinds, p).not.toContain('im')
    expect(manifestFor('slack').appendKinds).toContain('im')
    // Slack and Mattermost group DMs (`mpim` / `G`) are small rooms that key one session too (auto-session-mode.md §3.2).
    expect(manifestFor('slack').appendKinds).toContain('mpim')
    expect(manifestFor(MATTERMOST_PLATFORM).appendKinds).toContain('mpim')
    for (const p of [
      'telegram',
      'discord',
      'feishu',
      'qq',
      GOOGLE_CHAT_PLATFORM,
      MSTEAMS_PLATFORM,
      WECOM_PLATFORM,
      'linear'
    ])
      expect(manifestFor(p).appendKinds, p).not.toContain('mpim')
    expect(manifestFor('some-future-platform').appendKinds).toEqual([])
    expect(DEFAULT_MANIFEST.appendKinds).toEqual([])
  })

  it('declares the root key of a room without threads on QQ and WeCom, and nowhere else', () => {
    // Session keying reads it before any target resolves: a message carrying it sits at the room's root.
    expect(manifestFor('qq').threadlessRoomRoot).toBe('group')
    expect(manifestFor(WECOM_PLATFORM).threadlessRoomRoot).toBe('group')
    for (const p of [
      'slack',
      'telegram',
      'discord',
      'feishu',
      'linear',
      GOOGLE_CHAT_PLATFORM,
      DINGTALK_PLATFORM,
      MSTEAMS_PLATFORM,
      WECHAT_PLATFORM,
      MATTERMOST_PLATFORM
    ])
      expect(manifestFor(p).threadlessRoomRoot, p).toBeUndefined()
    expect(manifestFor('some-future-platform').threadlessRoomRoot).toBeUndefined()
    expect(DEFAULT_MANIFEST.threadlessRoomRoot).toBeUndefined()
  })

  it('keeps Linear on the fail-closed arm of every axis it did not earn', () => {
    // Linear's row exists for `multiAgentShareable`, `ownerAsDefault` and `addressedByConstruction` alone: no
    // membership snapshot API, no bot-sender admission, nothing but a conversation to leave.
    // Pin it so the row cannot pick up a Slack-shaped path in passing.
    const m = manifestFor('linear')
    expect(m.membershipEnumeration).toBe(DEFAULT_MANIFEST.membershipEnumeration)
    expect(m.botSenderRouting).toBe(DEFAULT_MANIFEST.botSenderRouting)
    expect(m.leaveGranularity).toBe(DEFAULT_MANIFEST.leaveGranularity)
    expect(m.dmChannelPattern).toBeUndefined()
  })

  it('keeps Google Chat on the conservative arm of every axis it did not earn, with DM-ness left to the normalized message', () => {
    // An explicit row, so a later change to the defaults cannot move Google Chat onto a path it has not earned.
    const { platform, ...axes } = manifestFor(GOOGLE_CHAT_PLATFORM)
    expect(platform).toBe('googlechat')
    // Google delivers only addressed Space traffic, so a mention is no fresh address; a Space may append like any room.
    expect(axes).toEqual({ ...DEFAULT_MANIFEST, addressedByConstruction: true, appendKinds: ['channel'] })
    expect(axes.consoleContinuation).toBe(false)
    expect(axes.dmChannelPattern).toBeUndefined()
    // A chat origin the console composer may not continue.
    expect(originKindOf(GOOGLE_CHAT_PLATFORM)).toBe('chat')
    expect(continuableOrigin(GOOGLE_CHAT_PLATFORM)).toBe(false)
  })

  it('keeps DingTalk on the conservative arm of every axis it did not earn, with DMs recognizable by key', () => {
    // DingTalk delivers only mentions in a group, a group may append, and a DM key names its member.
    const { platform, ...axes } = manifestFor(DINGTALK_PLATFORM)
    expect(platform).toBe('dingtalk')
    expect(axes).toEqual({
      ...DEFAULT_MANIFEST,
      dmChannelPattern: /^dm:/,
      addressedByConstruction: true,
      appendKinds: ['channel']
    })
    expect(axes.dmChannelPattern?.test('dm:user-0001')).toBe(true)
    expect(axes.dmChannelPattern?.test('cid-example-group')).toBe(false)
    // A chat origin the console composer may not continue.
    expect(originKindOf(DINGTALK_PLATFORM)).toBe('chat')
    expect(continuableOrigin(DINGTALK_PLATFORM)).toBe(false)
  })

  it('keeps Microsoft Teams on the conservative arm of every axis it did not earn, with 1:1 chats recognizable by id', () => {
    // Teams delivers every consented message, so a mention is a fresh address; group chats and channels may append.
    const { platform, ...axes } = manifestFor(MSTEAMS_PLATFORM)
    expect(platform).toBe('msteams')
    expect(axes).toEqual({ ...DEFAULT_MANIFEST, dmChannelPattern: /^a:/, appendKinds: ['channel'] })
    expect(axes.dmChannelPattern?.test('a:1example-personal')).toBe(true)
    expect(axes.dmChannelPattern?.test('19:example-group@thread.v2')).toBe(false)
    expect(axes.dmChannelPattern?.test('19:example-channel@thread.tacv2')).toBe(false)
    // A chat origin the console composer may not continue.
    expect(originKindOf(MSTEAMS_PLATFORM)).toBe('chat')
    expect(continuableOrigin(MSTEAMS_PLATFORM)).toBe(false)
  })

  it('keeps WeChat on the conservative arm of every axis but a DM key it can recognize', () => {
    // An iLink bot has one counterpart, so its one chat is a DM that is already one continuous session.
    const { platform, ...axes } = manifestFor(WECHAT_PLATFORM)
    expect(platform).toBe('wechat')
    expect(axes).toEqual({ ...DEFAULT_MANIFEST, dmChannelPattern: /^dm:/ })
    expect(axes.dmChannelPattern?.test('dm:o9cq800000example@im.wechat')).toBe(true)
    expect(axes.appendKinds).toEqual([])
    expect(axes.multiAgentShareable).toBe(false)
    expect(axes.botSenderRouting).toBe(false)
    // A chat origin the console composer may not continue.
    expect(originKindOf(WECHAT_PLATFORM)).toBe('chat')
    expect(continuableOrigin(WECHAT_PLATFORM)).toBe(false)
  })

  it('keeps WeCom on the conservative arm of every axis it did not earn, with direct chats recognizable by key', () => {
    // A WeCom group delivers only mentions of the bot, a group may append, and a direct chat key names its member.
    const { platform, ...axes } = manifestFor(WECOM_PLATFORM)
    expect(platform).toBe('wecom')
    expect(axes).toEqual({
      ...DEFAULT_MANIFEST,
      dmChannelPattern: /^dm:/,
      addressedByConstruction: true,
      appendKinds: ['channel'],
      threadlessRoomRoot: 'group'
    })
    expect(axes.dmChannelPattern?.test('dm:user-alice')).toBe(true)
    expect(axes.dmChannelPattern?.test('chat-example-group')).toBe(false)
    // A chat origin the console composer may not continue.
    expect(originKindOf(WECOM_PLATFORM)).toBe('chat')
    expect(continuableOrigin(WECOM_PLATFORM)).toBe(false)
  })

  it('keeps Email on the conservative arm of every axis, with a member’s own threads recognizable by key and no conversation listed', () => {
    // No kind appends, so no row is put on one long session and mail never runs a coordinator (email-integration.md §5.2).
    const { platform, ...axes } = manifestFor(EMAIL_PLATFORM)
    expect(platform).toBe('email')
    expect(axes).toEqual({
      ...DEFAULT_MANIFEST,
      dmChannelPattern: /^dm:/,
      listsConversations: false,
      calendarInvites: true
    })
    expect(axes.appendKinds).toEqual([])
    expect(axes.dmChannelPattern?.test('dm:alice@corp.example.test')).toBe(true)
    expect(axes.dmChannelPattern?.test('group:m1@corp.example.test')).toBe(false)
    // A chat origin the console composer may not continue.
    expect(originKindOf(EMAIL_PLATFORM)).toBe('chat')
    expect(continuableOrigin(EMAIL_PLATFORM)).toBe(false)
  })

  it('admits authoritative enumeration, console continuation, group DM append, and bot-sender routing on Mattermost without sharing bots or inferring DMs', () => {
    const { platform, ...axes } = manifestFor(MATTERMOST_PLATFORM)
    expect(platform).toBe('mattermost')
    expect(axes).toEqual({
      ...DEFAULT_MANIFEST,
      consoleContinuation: true,
      membershipEnumeration: 'authoritative',
      botSenderRouting: true,
      appendKinds: ['channel', 'mpim']
    })
    expect(axes.multiAgentShareable).toBe(false)
    expect(axes.dmChannelPattern).toBeUndefined()
    expect(axes.leaveGranularity).toBe('conversation')
    expect(originKindOf(MATTERMOST_PLATFORM)).toBe('chat')
    expect(continuableOrigin(MATTERMOST_PLATFORM)).toBe(true)
  })

  it('composes with origin kind for arms whose fall-through serves non-chat origins', () => {
    // backfillChannelNames and the first-seen-chat refresh both gate on BOTH axes:
    // hook / dream / webchat have no manifest and must keep the core path, so a
    // bare manifest read would have changed their behavior.
    for (const nonChat of ['hook', 'dream', 'webchat']) {
      expect(originKindOf(nonChat)).not.toBe('chat')
      // The default manifest alone would have sent them down the observed arm.
      expect(manifestFor(nonChat).membershipEnumeration).toBe('observed')
    }
    for (const chat of ['slack', 'telegram', 'discord', 'feishu']) {
      expect(originKindOf(chat)).toBe('chat')
    }
  })

  it('leaves an unknown chat-shaped id on the pre-existing default path', () => {
    // originKindOf returns undefined for an id this build does not know, so every
    // rewritten conjunction evaluates exactly as the old platform-literal OR did.
    expect(originKindOf('some-future-platform')).toBeUndefined()
    // Linear too: a manifest row is not a wire-vocabulary entry, and an
    // unclassified id is read as `chat` — the kind Linear wants (§3).
    expect(originKindOf('linear')).toBeUndefined()
  })
})
