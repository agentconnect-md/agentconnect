import { describe, expect, it } from 'vitest'
import { slackToMarkdown } from './slack-mrkdwn'

describe('slackToMarkdown', () => {
  it('renders standard Slack emoji shortcodes for transcript display', () => {
    expect(slackToMarkdown(':alarm_clock: say hello')).toBe('⏰ say hello')
    expect(slackToMarkdown(':white_check_mark: done')).toBe('✅ done')
    expect(slackToMarkdown(':rocket: :+1:')).toBe('🚀 👍')
  })

  it('leaves custom emoji and code spans untouched', () => {
    expect(slackToMarkdown(':agentconnect: `:alarm_clock:`')).toBe(':agentconnect: `:alarm_clock:`')
  })

  it.each([
    ['~gone~', '~~gone~~'],
    ['done: ~old plan~, new plan', 'done: ~~old plan~~, new plan'],
    ['已完成：~旧方案~，新方案', '已完成：~~旧方案~~，新方案'],
    ['*~both~* _~both~_', '*~~both~~* _~~both~~_'],
    ['~<https://example.test/a|docs>~', '~~[docs](https://example.test/a)~~'],
    ['[docs](https://example.test/a) ~gone~', '[docs](https://example.test/a) ~~gone~~']
  ])('doubles the tildes of Slack strikethrough in %s', (input, output) => {
    expect(slackToMarkdown(input)).toBe(output)
  })

  it.each([
    '200MHz~1000MHz; 500mV~1200mV',
    '电压 200~300，频率 5~6',
    '一月~三月，五月~六月',
    '5%~-3%; 1%~-2%',
    '5℃~-3℃; 1℃~-2℃',
    'about ~100, at most ~200',
    '~~gone~~',
    '`~code~`',
    'cd ~/a && ls ~/b',
    'https://example.test/~ada/~',
    'https://example.test/a-~v~.html',
    '[docs](https://example.test/a-~v~.html)',
    '~~~sh\necho ~ada~ <@U012ABC>\n~~~',
    '~one\ntwo~'
  ])('leaves the tildes of %j alone', (input) => {
    expect(slackToMarkdown(input)).toBe(input)
  })
})
