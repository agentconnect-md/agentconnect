import { describe, expect, it } from 'vitest'
import { mentionDue, mentions } from './mention.js'

describe('a mention of the agent (§8.3)', () => {
  it('matches the name as a whole word, whatever its case or accents', () => {
    expect(mentions('OK helper, what did we decide?', 'Helper')).toBe(true)
    expect(mentions('Thanks, HÉLPER.', 'Helper')).toBe(true)
    expect(mentions('Ask Review Bot about it', 'review  bot')).toBe(true)
    expect(mentions('that was helpful', 'Helper')).toBe(false)
    expect(mentions('the helpers are here', 'Helper')).toBe(false)
    expect(mentions('anything', '  ')).toBe(false)
  })

  it('matches a name in an unspaced script anywhere in the text', () => {
    expect(mentions('小助手你记一下', '小助手')).toBe(true)
    expect(mentions('我们下周再说', '小助手')).toBe(false)
  })

  it('takes a name with pattern characters literally', () => {
    expect(mentions('ask c++ bot now', 'C++ Bot')).toBe(true)
    expect(mentions('ask cxx bot now', 'C.. Bot')).toBe(false)
  })

  it('lets one mention through per interval', () => {
    const at = (s: number) => new Date(1_000_000 + s * 1000)
    expect(mentionDue(null, at(0), 60)).toBe(true)
    expect(mentionDue(at(0), at(59), 60)).toBe(false)
    expect(mentionDue(at(0), at(60), 60)).toBe(true)
    expect(mentionDue(at(0), at(0), 0)).toBe(true)
  })
})
