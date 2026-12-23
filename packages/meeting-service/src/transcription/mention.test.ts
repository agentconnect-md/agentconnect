import { describe, expect, it } from 'vitest'
import { mentionDue, mentions, saysSpokenName } from './mention.js'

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

  it('finds a spoken name right beside a script written without spaces, and never inside a longer word (§8.5)', () => {
    for (const text of ['那个Nova你查一下', '请问ＮＯＶＡ，合并了吗', 'nová, is it merged?', 'novaさん', 'Hey Nova.'])
      expect(saysSpokenName(text, 'Nova')).toBe(true)
    for (const text of ['that is innovation', 'novations', 'Nova2 is out', 'Супернова', 'новаNova'])
      expect(saysSpokenName(text, 'Nova')).toBe(false)
    expect(saysSpokenName('小诺你记一下', '小诺')).toBe(true)
    expect(saysSpokenName('问一下小诺2号', '小诺2号')).toBe(true)
    // Without a spoken name nothing is matched better than before.
    expect(mentions('那个Nova你查一下', 'Nova')).toBe(false)
  })

  it('lets one mention through per interval', () => {
    const at = (s: number) => new Date(1_000_000 + s * 1000)
    expect(mentionDue(null, at(0), 60)).toBe(true)
    expect(mentionDue(at(0), at(59), 60)).toBe(false)
    expect(mentionDue(at(0), at(60), 60)).toBe(true)
    expect(mentionDue(at(0), at(0), 0)).toBe(true)
  })
})
