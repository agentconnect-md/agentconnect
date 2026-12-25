import { describe, expect, it } from 'vitest'
import { mentionDue, mentions, callsAgent, isTypedCommand } from './mention.js'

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

  it('finds the name right beside a script written without spaces, and never inside a longer word (§8.5)', () => {
    for (const text of ['那个Nova你查一下', '请问ＮＯＶＡ，合并了吗', 'nová, is it merged?', 'novaさん', 'Hey Nova.'])
      expect(callsAgent(text, 'Nova')).toBe(true)
    for (const text of ['that is innovation', 'novations', 'Nova2 is out', 'Супернова', 'новаNova'])
      expect(callsAgent(text, 'Nova')).toBe(false)
    expect(callsAgent('小诺你记一下', '小诺')).toBe(true)
    expect(callsAgent('问一下小诺2号', '小诺2号')).toBe(true)
    // Where no question can be answered nothing is matched better than before.
    expect(mentions('那个Nova你查一下', 'Nova')).toBe(false)
  })

  it('hears a name as people say it, with hyphens, underscores and spaces alike (§8.5)', () => {
    for (const name of ['test-cloud-4', 'test_cloud 4', 'Test Cloud 4'])
      for (const text of [
        'Test cloud 4, is it merged?',
        '请问test-cloud-4合并了吗',
        'hey test_cloud‑4',
        'ask TEST – CLOUD 4.'
      ])
        expect(callsAgent(text, name)).toBe(true)
    for (const text of ['test cloud 42', 'latest cloud 4', 'test cloud', 'test cloud four'])
      expect(callsAgent(text, 'test-cloud-4')).toBe(false)
    expect(callsAgent('anything - at all', '--')).toBe(false)
    expect(callsAgent('test cloud 4, is it merged?', null)).toBe(false)
    expect(mentions('test cloud 4, is it merged?', 'test-cloud-4')).toBe(false)
  })

  it('hears the names every agent answers to beside its own, where questions can be answered (§8.5)', () => {
    for (const text of [
      'Notetaker, what did we decide?',
      'ask the note taker',
      'Hey Note-Taker!',
      '请问notetaker谁负责',
      '会议纪要员，总结一下',
      '那个纪要员你说呢'
    ]) {
      expect(callsAgent(text, 'Nova')).toBe(true)
      expect(callsAgent(text, null)).toBe(false)
    }
    for (const text of ['two notetakers joined', 'take a note, Kerry', '会议纪要发一下'])
      expect(callsAgent(text, 'Nova')).toBe(false)
  })

  it('knows a message that is a typed command as a whole (§7.6)', () => {
    for (const text of ['stop video', ' Stop  Video. ', 'ＳＴＡＲＴ video!', '开始录像。'])
      expect([isTypedCommand(text, true), isTypedCommand(text, false)]).toEqual([true, false])
    for (const text of ['Start audio', '关闭录音。', 'stop recording']) expect(isTypedCommand(text, false)).toBe(true)
    for (const text of ['please stop video', 'stop video now', '', 'video'])
      expect(isTypedCommand(text, true)).toBe(false)
  })

  it('lets one mention through per interval', () => {
    const at = (s: number) => new Date(1_000_000 + s * 1000)
    expect(mentionDue(null, at(0), 60)).toBe(true)
    expect(mentionDue(at(0), at(59), 60)).toBe(false)
    expect(mentionDue(at(0), at(60), 60)).toBe(true)
    expect(mentionDue(at(0), at(0), 0)).toBe(true)
  })
})
