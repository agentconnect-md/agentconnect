// One control-plane answer per chat member yields both the editor verdict and the access verdict, each cached on its own TTL.
import { describe, expect, it, vi } from 'vitest'
import {
  CHAT_ACTOR_ALLOW_TTL_MS,
  CHAT_ACTOR_DENY_TTL_MS,
  ChatActors,
  type ChatActorAnswer
} from '../src/agents/chat-actor.js'

function actors(answers: Record<string, ChatActorAnswer | undefined>) {
  let now = 1_000
  const ask = vi.fn(async (_agent: string, _integration: string, userId: string) => answers[userId])
  const chatActors = new ChatActors({ ask, now: () => now })
  return { chatActors, ask, advance: (ms: number) => (now += ms) }
}

describe('the two verdicts of a chat member', () => {
  it('takes an editor at both levels, and a chat-only person at the access level alone, from one answer', async () => {
    const w = actors({
      'U-ED': { allowed: true, access: true },
      'U-CHAT': { allowed: false, linked: true, access: true }
    })
    expect(await w.chatActors.judge('a', 'i', 'U-ED')).toBe('allowed')
    expect(await w.chatActors.judgeAccess('a', 'i', 'U-ED')).toBe('allowed')
    expect(await w.chatActors.judgeAccess('a', 'i', 'U-CHAT')).toBe('allowed')
    expect(await w.chatActors.judge('a', 'i', 'U-CHAT')).toBe('not-editor')
    expect(w.ask).toHaveBeenCalledTimes(2)
  })

  it('refuses at both levels as the editor verdict does for someone with neither', async () => {
    const w = actors({
      'U-MEM': { allowed: false, linked: true, access: false },
      'U-NEW': { allowed: false, linked: false, access: false }
    })
    expect(await w.chatActors.judgeAccess('a', 'i', 'U-MEM')).toBe('not-editor')
    expect(await w.chatActors.judgeAccess('a', 'i', 'U-NEW')).toBe('unlinked')
    expect(await w.chatActors.judgeAccess('a', 'i', 'U-GONE')).toBe('unavailable')
  })

  it('reads an answer without `access` as editors only', async () => {
    const w = actors({ 'U-CHAT': { allowed: false, linked: true }, 'U-ED': { allowed: true } })
    expect(await w.chatActors.judgeAccess('a', 'i', 'U-CHAT')).toBe('not-editor')
    expect(await w.chatActors.judgeAccess('a', 'i', 'U-ED')).toBe('allowed')
  })

  it('keeps each level for its own TTL, and asks again once the level needed has lapsed', async () => {
    const w = actors({ 'U-CHAT': { allowed: false, linked: true, access: true } })
    await w.chatActors.judgeAccess('a', 'i', 'U-CHAT')
    w.advance(CHAT_ACTOR_DENY_TTL_MS)
    // The access verdict is an allow and still held; the editor refusal has lapsed.
    expect(await w.chatActors.judgeAccess('a', 'i', 'U-CHAT')).toBe('allowed')
    expect(w.ask).toHaveBeenCalledTimes(1)
    expect(await w.chatActors.judge('a', 'i', 'U-CHAT')).toBe('not-editor')
    expect(w.ask).toHaveBeenCalledTimes(2)
    w.advance(CHAT_ACTOR_ALLOW_TTL_MS)
    await w.chatActors.judgeAccess('a', 'i', 'U-CHAT')
    expect(w.ask).toHaveBeenCalledTimes(3)
    w.chatActors.forgetAgent('a')
    await w.chatActors.judgeAccess('a', 'i', 'U-CHAT')
    expect(w.ask).toHaveBeenCalledTimes(4)
  })

  it('never keeps an unanswered question', async () => {
    const w = actors({})
    expect(await w.chatActors.judgeAccess('a', 'i', 'U-X')).toBe('unavailable')
    expect(await w.chatActors.judge('a', 'i', 'U-X')).toBe('unavailable')
    expect(w.ask).toHaveBeenCalledTimes(2)
  })
})
