// The relay's waiting voice calls (webchat-voice-input.md §4.2): an answer reaches the connection that asked, and nothing else.
import { describe, expect, it, vi } from 'vitest'
import { FakeClock } from '@agentconnect.md/connection'
import type { RdChat, WebchatVoiceOutcome } from '@agentconnect.md/protocol'
import { WebchatRouter } from './webchat-router.js'
import { VOICE_ANSWER_TIMEOUT_MS, WebchatVoiceCalls } from './webchat-voice.js'

const CHAT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CHAT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CALL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const sink = () => ({ onVoiceResult: vi.fn<(callId: string, outcome: WebchatVoiceOutcome) => void>() })
const TEXT: WebchatVoiceOutcome = { ok: true, text: 'hello' }

/** The daemon's answer as it arrives: under the id the relay sent the op with. */
function answer(id: string, chatId = CHAT_A, outcome: WebchatVoiceOutcome = TEXT): RdChat {
  return {
    chatId,
    seq: 1,
    event: {
      kind: 'output',
      output: {
        conversationId: chatId,
        turnId: id,
        index: 0,
        event: { kind: 'transcribe_result', callId: id, outcome }
      }
    }
  }
}

function setup() {
  const clock = new FakeClock()
  return { clock, calls: new WebchatVoiceCalls(clock), link: {}, otherLink: {} }
}

describe('WebchatVoiceCalls', () => {
  it("hands the answer to the connection that asked, with the browser's callId put back", () => {
    const { calls, link } = setup()
    const browser = sink()
    const id = calls.open(browser, CALL, CHAT_A, link)!
    expect(id).not.toBe(CALL)
    calls.answer(answer(id), link)
    expect(browser.onVoiceResult).toHaveBeenCalledExactlyOnceWith(CALL, TEXT)
    expect(calls.size()).toBe(0)
  })

  it('gives two connections that use one callId each their own answer', () => {
    const { calls, link } = setup()
    const [first, second] = [sink(), sink()]
    const firstId = calls.open(first, CALL, CHAT_A, link)!
    const secondId = calls.open(second, CALL, CHAT_A, link)!
    expect(firstId).not.toBe(secondId)
    calls.answer(answer(secondId, CHAT_A, { ok: true, text: 'second' }), link)
    expect(first.onVoiceResult).not.toHaveBeenCalled()
    expect(second.onVoiceResult).toHaveBeenCalledExactlyOnceWith(CALL, { ok: true, text: 'second' })
    calls.answer(answer(firstId, CHAT_A, { ok: true, text: 'first' }), link)
    expect(first.onVoiceResult).toHaveBeenCalledExactlyOnceWith(CALL, { ok: true, text: 'first' })
  })

  it('drops an answer that arrives on another daemon link or another conversation, and keeps the call waiting', () => {
    const { calls, link, otherLink } = setup()
    const browser = sink()
    const id = calls.open(browser, CALL, CHAT_A, link)!
    calls.answer(answer(id), otherLink)
    calls.answer(answer(id), undefined)
    calls.answer(answer(id, CHAT_B), link)
    expect(browser.onVoiceResult).not.toHaveBeenCalled()
    calls.answer(answer(id), link)
    expect(browser.onVoiceResult).toHaveBeenCalledTimes(1)
  })

  it('follows the op to the duty holder: the answer then comes from that link alone', () => {
    const { calls, link, otherLink } = setup()
    const browser = sink()
    const id = calls.open(browser, CALL, CHAT_A, link)!
    calls.moveTo(id, otherLink)
    calls.answer(answer(id), link)
    expect(browser.onVoiceResult).not.toHaveBeenCalled()
    calls.answer(answer(id), otherLink)
    expect(browser.onVoiceResult).toHaveBeenCalledTimes(1)
  })

  it('holds one waiting call for a connection', () => {
    const { calls, link } = setup()
    const browser = sink()
    const id = calls.open(browser, CALL, CHAT_A, link)!
    expect(calls.open(browser, CALL, CHAT_A, link)).toBeUndefined()
    calls.answer(answer(id), link)
    expect(calls.open(browser, CALL, CHAT_A, link)).toBeDefined()
  })

  it('answers failed 30 seconds after the ack and not before, however long the ack took', () => {
    const { calls, clock, link } = setup()
    const browser = sink()
    const id = calls.open(browser, CALL, CHAT_A, link)!
    // A slow admission: nothing counts down until the daemon has acked.
    clock.advance(60_000)
    expect(browser.onVoiceResult).not.toHaveBeenCalled()
    calls.acked(id)
    clock.advance(VOICE_ANSWER_TIMEOUT_MS - 1)
    expect(browser.onVoiceResult).not.toHaveBeenCalled()
    clock.advance(1)
    expect(browser.onVoiceResult).toHaveBeenCalledExactlyOnceWith(CALL, { ok: false, reason: 'failed' })
    expect(calls.open(browser, CALL, CHAT_A, link)).toBeDefined()
  })

  it('drops an answer that comes after its entry is gone, though the browser has used the callId again', () => {
    const { calls, clock, link } = setup()
    const browser = sink()
    const stale = calls.open(browser, CALL, CHAT_A, link)!
    calls.acked(stale)
    clock.advance(VOICE_ANSWER_TIMEOUT_MS)
    const fresh = calls.open(browser, CALL, CHAT_A, link)!
    browser.onVoiceResult.mockClear()
    calls.answer(answer(stale, CHAT_A, { ok: true, text: 'late' }), link)
    expect(browser.onVoiceResult).not.toHaveBeenCalled()
    calls.answer(answer(fresh, CHAT_A, { ok: true, text: 'new' }), link)
    expect(browser.onVoiceResult).toHaveBeenCalledExactlyOnceWith(CALL, { ok: true, text: 'new' })
  })

  it('answers failed for every call waiting on a daemon link that closes, and no other', () => {
    const { calls, link, otherLink } = setup()
    const [onLink, elsewhere] = [sink(), sink()]
    calls.open(onLink, CALL, CHAT_A, link)
    const kept = calls.open(elsewhere, CALL, CHAT_B, otherLink)!
    calls.closeLink(link)
    expect(onLink.onVoiceResult).toHaveBeenCalledExactlyOnceWith(CALL, { ok: false, reason: 'failed' })
    expect(elsewhere.onVoiceResult).not.toHaveBeenCalled()
    calls.answer(answer(kept, CHAT_B), otherLink)
    expect(elsewhere.onVoiceResult).toHaveBeenCalledTimes(1)
  })

  it('forgets the call of a browser connection that closes, and stops its clock', () => {
    const { calls, clock, link } = setup()
    const browser = sink()
    const id = calls.open(browser, CALL, CHAT_A, link)!
    calls.acked(id)
    calls.closeSink(browser)
    expect(clock.pending).toBe(0)
    calls.answer(answer(id), link)
    clock.advance(VOICE_ANSWER_TIMEOUT_MS)
    expect(browser.onVoiceResult).not.toHaveBeenCalled()
  })

  it('answers a call once: a relay answer after the daemon’s is not a second one', () => {
    const { calls, link } = setup()
    const browser = sink()
    const id = calls.open(browser, CALL, CHAT_A, link)!
    calls.answer(answer(id), link)
    calls.fail(id, 'failed')
    calls.acked(id)
    expect(browser.onVoiceResult).toHaveBeenCalledTimes(1)
  })
})

describe('WebchatRouter — a transcribe_result is never the conversation’s', () => {
  it('reaches the asking connection only, and no subscriber of the conversation', () => {
    const router = new WebchatRouter(new FakeClock())
    const link = {}
    const asker = { onChat: vi.fn(), ...sink() }
    const otherTab = { onChat: vi.fn() }
    router.register(CHAT_A, asker)
    router.register(CHAT_A, otherTab)
    const id = router.voice.open(asker, CALL, CHAT_A, link)!
    router.deliver(answer(id), link)
    expect(asker.onVoiceResult).toHaveBeenCalledExactlyOnceWith(CALL, TEXT)
    expect(asker.onChat).not.toHaveBeenCalled()
    expect(otherTab.onChat).not.toHaveBeenCalled()
  })

  it('drops one that names no waiting call rather than fan it out', () => {
    const router = new WebchatRouter(new FakeClock())
    const tab = { onChat: vi.fn() }
    router.register(CHAT_A, tab)
    router.deliver(answer(CALL), {})
    expect(tab.onChat).not.toHaveBeenCalled()
  })
})
