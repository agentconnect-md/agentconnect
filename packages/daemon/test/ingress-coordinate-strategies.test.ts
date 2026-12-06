import { describe, it, expect } from 'vitest'
import { offersThreadUpdates, threadKeyForPost, threadKeyForUpdate } from '../src/platforms/thread-keys.js'
import { isMalformedPlatformTurn } from '../src/platforms/malformed-turn.js'
import { threadPromotionFor, type ThreadPromotionHost } from '../src/platforms/thread-promotion.js'
import { discordThreadPromotion, discordThreadName } from '../src/platforms/discord/thread-promotion.js'
import { manifestFor } from '@agentconnect.md/protocol'
import { canonicalizeDingTalkThread } from '../src/platforms/dingtalk/threading.js'
import { canonicalizeWeComThread } from '../src/platforms/wecom/module.js'
import { mattermostPlatformModule } from '../src/platforms/mattermost/module.js'
import { sessionThreadUrlFor } from '../src/platforms/session-links.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'

describe('outbound thread keys (threadKeyForPost)', () => {
  it('keeps each platform aligned with its inbound canonicalization', () => {
    // Slack (and core): the post's own ts IS the thread segment.
    expect(threadKeyForPost('slack', 'C1', '1700.1')).toBe('1700.1')
    // Discord guild: the starter message id becomes the native thread id.
    expect(threadKeyForPost('discord', 'chan9', '999')).toBe('999')
    // Discord DM: one continuous conversation keyed by the channel id.
    expect(threadKeyForPost('discord', 'dm9', '999', true)).toBe('dm9')
    // Telegram: numeric ids enter the tg: reply-root namespace…
    expect(threadKeyForPost('telegram', '-100', '42')).toBe('tg:42')
    // …non-numeric anchors (already-canonical keys) pass through…
    expect(threadKeyForPost('telegram', '-100', 'tg:42')).toBe('tg:42')
    // …and a DM is one continuous conversation.
    expect(threadKeyForPost('telegram', '-100', '42', true)).toBe('dm')
    // Feishu: group chats thread off the post; a DM is keyed by the chat.
    expect(threadKeyForPost('feishu', 'oc_1', 'om_9')).toBe('om_9')
    expect(threadKeyForPost('feishu', 'oc_1', 'om_9', true)).toBe('oc_1')
    // Google Chat: a Space post keys on its thread (the gateway's threadOfPost), a DM on its Space.
    expect(threadKeyForPost('googlechat', 'spaces/S', 'spaces/S/threads/T')).toBe('spaces/S/threads/T')
    expect(threadKeyForPost('googlechat', 'spaces/D', 'spaces/D/threads/T', true)).toBe('spaces/D')
    // DingTalk: a group post keys on its process query key, a DM joins the one `dm` session.
    expect(threadKeyForPost('dingtalk', 'cid-1', 'pqk-1')).toBe('pqk-1')
    expect(threadKeyForPost('dingtalk', 'dm:user-0001', 'pqk-1', true)).toBe('dm')
    // WeCom: a group post keys on the group's root, a direct chat on its one session, whatever the post's frame id.
    expect(threadKeyForPost('wecom', 'chat-example-group', 'aibot_send_msg_1')).toBe('group')
    expect(threadKeyForPost('wecom', 'dm:user-alice', 'aibot_send_msg_1', true)).toBe('dm')
    // Mattermost: a channel post keys on its own post id, while 1:1 DMs collapse to a continuous `dm` session.
    expect(threadKeyForPost('mattermost', 'mmch0000000000000000000001', 'mmpost00000000000000000001')).toBe(
      'mmpost00000000000000000001'
    )
    expect(threadKeyForPost('mattermost', 'mmdm0000000000000000000001', 'mmpost00000000000000000003', true)).toBe('dm')
    expect(offersThreadUpdates('mattermost')).toBe(true)
    expect(threadKeyForUpdate('mattermost', 'mmch0000000000000000000001', 'mmpost00000000000000000001')).toBe(
      'mmpost00000000000000000001'
    )
  })

  it('canonicalizes Mattermost channel threads and DMs and resolves /_redirect/pl/ permalinks', async () => {
    const chMsg = {
      platform: 'mattermost',
      isDm: false,
      msgId: 'mattermost:mmch0000000000000000000001:mmpost00000000000000000001',
      channel: 'mmch0000000000000000000001'
    } as NormalizedMessage
    await mattermostPlatformModule.canonicalizeThread!(undefined as never, chMsg, chMsg.channel)
    expect(chMsg.thread).toBe('mmpost00000000000000000001')
    expect(
      sessionThreadUrlFor(
        { platform: 'mattermost', channel: chMsg.channel, thread: chMsg.thread! },
        { workspaceUrl: 'https://mm.example.test/' }
      )
    ).toBe('https://mm.example.test/_redirect/pl/mmpost00000000000000000001')

    const dmMsg = {
      platform: 'mattermost',
      isDm: true,
      msgId: 'mattermost:mmdm0000000000000000000001:mmpost00000000000000000003',
      channel: 'mmdm0000000000000000000001',
      thread: 'mmpost00000000000000000003'
    } as NormalizedMessage
    await mattermostPlatformModule.canonicalizeThread!(undefined as never, dmMsg, dmMsg.channel)
    expect(dmMsg.thread).toBe('dm')
    expect(
      sessionThreadUrlFor(
        { platform: 'mattermost', channel: dmMsg.channel, thread: dmMsg.thread! },
        { workspaceUrl: 'https://mm.example.test/' }
      )
    ).toBeUndefined()
  })

  it('builds no link for a schedule’s or an agent call’s own channel, which is no conversation on its platform', () => {
    const workspace = { workspaceUrl: 'https://workspace.example.test/' }
    expect(
      sessionThreadUrlFor({ platform: 'slack', channel: 'C0EXAMPLE', thread: '1700000000.000100' }, workspace)
    ).toBe('https://workspace.example.test/archives/C0EXAMPLE/p1700000000000100')
    for (const session of [
      { platform: 'slack', channel: 'cron:sched-1', thread: 'cron:sched-1:run-1' },
      { platform: 'slack', channel: 'a2a:agent-1', thread: '1700000000.000100' },
      { platform: 'mattermost', channel: 'cron:sched-1', thread: 'cron:sched-1:run-1' }
    ])
      expect(sessionThreadUrlFor(session, workspace)).toBeUndefined()
  })

  it('keys a WeCom group message and post on the root its manifest declares (auto-session-mode.md §6.10)', async () => {
    // A drift here puts every group message "in a thread" and hides the room's root from its coordinator.
    const root = manifestFor('wecom').threadlessRoomRoot
    const group = { platform: 'wecom', isDm: false, msgId: 'wecom:aibot-example:m1' } as NormalizedMessage
    await canonicalizeWeComThread(undefined, group)
    expect(group.thread).toBe(root)
    expect(threadKeyForPost('wecom', 'chat-example-group', 'aibot_send_msg_1')).toBe(root)
    const dm = { platform: 'wecom', isDm: true, msgId: 'wecom:aibot-example:m2' } as NormalizedMessage
    await canonicalizeWeComThread(undefined, dm)
    expect(dm.thread).not.toBe(root)
  })

  it('lands a DingTalk send and the reply to it in the same session', async () => {
    // The inbound side of the two DingTalk keys above: a DM reply resolves to `dm`, a quote of the group post to its recorded key.
    const host = { threadForMessage: async (_channel: string, id: string) => (id === 'pqk-1' ? 'pqk-1' : undefined) }
    const dm = { platform: 'dingtalk', isDm: true, msgId: 'dingtalk:cid-dm:m1' } as NormalizedMessage
    await canonicalizeDingTalkThread(host as never, dm, 'dm:user-0001')
    expect(dm.thread).toBe(threadKeyForPost('dingtalk', 'dm:user-0001', 'pqk-1', true))
    const quote = {
      platform: 'dingtalk',
      isDm: false,
      replyTo: 'pqk-1',
      msgId: 'dingtalk:cid-1:m2'
    } as NormalizedMessage
    await canonicalizeDingTalkThread(host as never, quote, 'cid-1')
    expect(quote.thread).toBe(threadKeyForPost('dingtalk', 'cid-1', 'pqk-1'))
  })

  it('defaults an unregistered platform to the core rule (own ts)', () => {
    expect(threadKeyForPost('some-future-platform', 'c', 't1')).toBe('t1')
    expect(threadKeyForPost('constructor', 'c', 't1', true)).toBe('t1')
  })
})

describe('malformed-turn detection', () => {
  const poison = {
    platform: 'slack',
    source: 'user',
    sender: { id: 'unknown', isBot: false },
    text: '  ',
    attachments: []
  }

  it('recognizes the exact Slack wrapper poison shape', () => {
    expect(isMalformedPlatformTurn(poison)).toBe(true)
  })

  it('does not trip on any nearby legitimate shape', () => {
    // Each single-field deviation is a real message; the detector gates
    // destructive handling (loop-guard latches, inbox drops), so it must be exact.
    expect(isMalformedPlatformTurn({ ...poison, text: 'hi' })).toBe(false)
    expect(isMalformedPlatformTurn({ ...poison, sender: { id: 'U1', isBot: false } })).toBe(false)
    expect(isMalformedPlatformTurn({ ...poison, attachments: [{}] })).toBe(false)
    expect(isMalformedPlatformTurn({ ...poison, source: 'hook' })).toBe(false)
  })

  it('knows no poison shape on other platforms', () => {
    for (const platform of ['telegram', 'discord', 'feishu', 'webchat', 'some-future-platform']) {
      expect(isMalformedPlatformTurn({ ...poison, platform })).toBe(false)
    }
  })
})

describe('thread promotion', () => {
  it('is registered for Discord only; everyone else replies in place', () => {
    for (const platform of ['slack', 'telegram', 'feishu', 'webchat', 'some-future-platform']) {
      expect(threadPromotionFor(platform)).toBeUndefined()
    }
  })

  it('wants promotion via the generic coordinate alone (legacy twin retired)', () => {
    const base = { platform: 'discord', channel: 'c', msgId: 'discord:c:1', text: 'hi' }
    expect(discordThreadPromotion.wants({ ...base, promoteToThread: true })).toBe(true)
    // The retired named twin no longer participates — even if a stale object
    // carries it, only the generic coordinate decides.
    expect(discordThreadPromotion.wants({ ...base, discordTopLevel: true } as never)).toBe(false)
    expect(discordThreadPromotion.wants({ ...base, promoteToThread: false, discordTopLevel: true } as never)).toBe(
      false
    )
    expect(discordThreadPromotion.wants(base)).toBe(false)
  })

  it('keeps the enclosing channel and sets the opened thread coordinate', () => {
    const host: ThreadPromotionHost = {
      info: () => {},
      debug: () => {}
    }
    const conn = { createThread: async () => 'T9' }
    const msg = { platform: 'discord', channel: 'C1', msgId: 'discord:C1:M1', text: 'do the thing' }
    return discordThreadPromotion.promote(host, conn, msg).then(() => {
      expect(msg).toMatchObject({ channel: 'C1', thread: 'T9' })
    })
  })

  it('leaves coordinates untouched when no thread opens', async () => {
    const host: ThreadPromotionHost = {
      info: () => {},
      debug: () => {}
    }
    const msg = { platform: 'discord', channel: 'C1', msgId: 'discord:C1:M1', text: 'hi' }
    await discordThreadPromotion.promote(host, { createThread: async () => undefined }, msg)
    expect(msg).toEqual({ platform: 'discord', channel: 'C1', msgId: 'discord:C1:M1', text: 'hi' })
  })

  it('clamps thread names to one line under the Discord cap', () => {
    expect(discordThreadName('first line\nsecond line')).toBe('first line second line')
    expect(discordThreadName('x'.repeat(200))).toHaveLength(90)
    expect(discordThreadName('   ')).toBe('Agent thread')
  })
})

describe('manifest dmChannelPattern', () => {
  it('recognizes Slack D-prefixed DM channels; no one else declares one', () => {
    // Slack app_mention payloads may omit channel_type — the D-prefix hedge is a
    // pre-dispatch read (gating discovery runs before routing), hence manifest.
    expect(manifestFor('slack').dmChannelPattern?.test('D0123')).toBe(true)
    expect(manifestFor('slack').dmChannelPattern?.test('C0123')).toBe(false)
    for (const p of ['telegram', 'discord', 'feishu', 'some-future-platform']) {
      expect(manifestFor(p).dmChannelPattern).toBeUndefined()
    }
  })
})
