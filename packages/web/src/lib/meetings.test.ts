import { describe, expect, it } from 'vitest'
import { meetingLink } from './meetings'

describe('meetingLink', () => {
  it('takes only Google Meet links and rebuilds them', () => {
    expect(meetingLink('https://meet.google.com/ABC-defg-hij?authuser=1')).toBe('https://meet.google.com/abc-defg-hij')
    expect(meetingLink('abc-defg-hij')).toBe('https://meet.google.com/abc-defg-hij')
    expect(meetingLink('https://meet.example.test/abc-defg-hij')).toBeNull()
    expect(meetingLink('http://meet.google.com/abc-defg-hij')).toBeNull()
    expect(meetingLink('https://zoom.example.test/j/123')).toBeNull()
  })
})
