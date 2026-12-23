import { describe, expect, it } from 'vitest'
import { chatLength, chatRefusal, signedChat, unsignedChat } from './chat.js'

const limits = { maxChars: 500, minIntervalSec: 10, maxPerMeeting: 30 }
const now = new Date('2026-12-17T10:00:00Z')
const inCall = { state: 'in_call', chatSentCount: 0, lastChatAt: null }

describe("sendChat's rules (§8.2)", () => {
  it('sends only in the call', () => {
    expect(chatRefusal(inCall, 'hi', now, limits)).toBeNull()
    for (const state of ['joining', 'waiting', 'rejoining', 'ended', 'failed'])
      expect(chatRefusal({ ...inCall, state }, 'hi', now, limits)).toBe('not_in_call')
  })

  it('refuses a text over the limit instead of cutting it, counting characters as a reader does', () => {
    expect(chatRefusal(inCall, 'x'.repeat(500), now, limits)).toBeNull()
    expect(chatRefusal(inCall, 'x'.repeat(501), now, limits)).toBe('too_long')
    expect(chatLength('👋'.repeat(500))).toBe(500)
    expect(chatRefusal(inCall, '👋'.repeat(500), now, limits)).toBeNull()
  })

  it('allows one message per 10 seconds and 30 per meeting', () => {
    const recent = { ...inCall, chatSentCount: 1, lastChatAt: new Date(now.getTime() - 9_999) }
    expect(chatRefusal(recent, 'hi', now, limits)).toBe('rate_limited')
    expect(chatRefusal({ ...recent, lastChatAt: new Date(now.getTime() - 10_000) }, 'hi', now, limits)).toBeNull()
    expect(chatRefusal({ ...inCall, chatSentCount: 30, lastChatAt: new Date(0) }, 'hi', now, limits)).toBe(
      'rate_limited'
    )
  })

  it("prefixes the agent's name", () => {
    expect(signedChat('Helper', 'Noted.')).toBe('[Helper] Noted.')
    expect(unsignedChat('Helper', '[Helper] [Helper] Noted.')).toBe('[Helper] Noted.')
  })

  it('puts the message on one line, so the transcript holds what the chat shows', () => {
    const signed = signedChat('Nova  Helper', ' first\n\nsecond\tthird ')
    expect(signed).toBe('[Nova Helper] first second third')
    expect(unsignedChat('Nova  Helper', signed)).toBe('first second third')
  })
})
