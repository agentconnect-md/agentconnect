import { describe, expect, it } from 'vitest'
import { meetJoinUrl, meetUrl, parseMeetCode } from '../src/meet-code.js'

describe('parseMeetCode', () => {
  it.each([
    ['abc-defg-hij', 'abc-defg-hij'],
    ['  ABC-DEFG-HIJ ', 'abc-defg-hij'],
    ['https://meet.google.com/abc-defg-hij', 'abc-defg-hij'],
    ['https://meet.google.com/abc-defg-hij/', 'abc-defg-hij'],
    ['https://MEET.google.com/abc-defg-hij?authuser=1&hl=de#x', 'abc-defg-hij'],
    ['https://meet.google.com/ABC-DEFG-HIJ', 'abc-defg-hij']
  ])('reads %s', (input, code) => {
    expect(parseMeetCode(input)).toBe(code)
  })

  it.each([
    'http://meet.google.com/abc-defg-hij',
    'https://meet.google.com.example.test/abc-defg-hij',
    'https://example.test/abc-defg-hij',
    'https://meet.google.com/abc-defg-hij/extra',
    'https://meet.google.com/lookup/abc-defg-hij',
    'https://user@meet.google.com/abc-defg-hij',
    'https://meet.google.com:8443/abc-defg-hij',
    'https://meet.google.com/abcd-efg-hij',
    'abc-defg-hi1',
    'javascript:alert(1)',
    ''
  ])('refuses %s', (input) => {
    expect(parseMeetCode(input)).toBeNull()
  })

  it('rebuilds the only URL the browser opens', () => {
    expect(meetUrl('abc-defg-hij')).toBe('https://meet.google.com/abc-defg-hij')
    expect(meetJoinUrl('abc-defg-hij')).toBe('https://meet.google.com/abc-defg-hij?hl=en')
  })
})
