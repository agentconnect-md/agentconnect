import { FakeClock } from '@agentconnect.md/connection'
import { describe, expect, it } from 'vitest'
import { MeetingChatError } from '../../src/join.js'
import { AUDIO_LINES, AUDIO_ONS_MAX, AudioSwitch } from '../../src/runner/audio-switch.js'
import { flush } from './slot-fakes.js'

function harness(ons = 0) {
  const clock = new FakeClock(1_700_000_000_000)
  const lines: string[] = []
  const turned: unknown[][] = []
  const chat = { error: undefined as Error | undefined, gate: undefined as Promise<void> | undefined }
  const sw = new AudioSwitch({
    clock,
    ons,
    screens: () => false,
    post: async (line) => {
      await chat.gate
      if (chat.error) throw chat.error
      lines.push(line)
    },
    onTurned: (...turn) => turned.push(turn),
    log: () => undefined
  })
  return { clock, lines, turned, chat, sw }
}

describe('the switch for audio (§7.5)', () => {
  it('stays off when a stop comes while the line of a start is being posted', async () => {
    const h = harness()
    let open = (): void => undefined
    h.chat.gate = new Promise((resolve) => (open = resolve))
    const start = h.sw.turn(true, 'chat')
    h.clock.advance(100)
    const stop = h.sw.turn(false, 'chat')
    open()
    await Promise.all([start, stop])
    expect(h.sw.recording).toBe(false)
    expect(h.turned).toEqual([])
  })

  it('stays off when its line is not seen, and takes back what the line may say', async () => {
    const h = harness()
    const seen: boolean[] = []
    const sw = new AudioSwitch({
      clock: h.clock,
      ons: 0,
      screens: () => true,
      post: async (line, asked) => {
        seen.push(asked)
        if (asked) throw new MeetingChatError('chat_unseen', 'not there')
        h.lines.push(line)
      },
      onTurned: (...turn) => h.turned.push(turn),
      log: () => undefined
    })
    await sw.turn(true, 'console')
    expect(sw.recording).toBe(false)
    expect(seen).toEqual([true, false])
    expect(h.lines).toEqual([AUDIO_LINES.off(true)])
    expect(h.turned).toEqual([])
  })

  it('can be turned on ten times, the start of the call and a restart left out, and always off', async () => {
    const h = harness(AUDIO_ONS_MAX - 1)
    await h.sw.begin(true)
    expect(h.sw.recording).toBe(true)
    for (const recording of [true, false]) {
      h.clock.advance(1000)
      await h.sw.turn(false, 'chat')
      expect(h.sw.recording).toBe(false)
      h.clock.advance(1000)
      await h.sw.turn(true, 'chat')
      expect(h.sw.recording).toBe(recording)
    }
  })

  it('tells the service of a stop typed before the line after a restart is seen', async () => {
    const h = harness()
    let open = (): void => undefined
    h.chat.gate = new Promise((resolve) => (open = resolve))
    const begin = h.sw.begin(true)
    expect(h.sw.stands).toBeUndefined()
    h.clock.advance(100)
    const stop = h.sw.turn(false, 'chat')
    expect(h.turned).toEqual([[false, 'chat']])
    open()
    await Promise.all([begin, stop])
    await flush()
    expect(h.sw.recording).toBe(false)
    expect(h.sw.stands).toBe(false)
    expect(h.turned).toHaveLength(1)
  })
})
