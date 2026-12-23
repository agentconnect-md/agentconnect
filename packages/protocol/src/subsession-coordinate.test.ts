import { describe, expect, it } from 'vitest'
import { continuableSession } from './frames/route.js'
import { isCallCoordinate, isDelegatedTaskCoordinate } from './subsession-coordinate.js'

describe('a delegated task coordinate (auto-session-mode.md §10)', () => {
  it("is a background coordinate other than a check, an approved proposal, research or a meeting's questions", () => {
    expect(isDelegatedTaskCoordinate('subsession:42')).toBe(true)
    for (const thread of [
      'subsession:check-1',
      'subsession:check-look-1',
      'subsession:task-1',
      'subsession:research-1',
      'subsession:call-0b9f6c4e'
    ])
      expect(isDelegatedTaskCoordinate(thread)).toBe(false)
    for (const thread of ['100.1', 'append:1', null, undefined]) expect(isDelegatedTaskCoordinate(thread)).toBe(false)
  })

  it("tells a meeting's questions from every other background work", () => {
    expect(isCallCoordinate('subsession:call-0b9f6c4e')).toBe(true)
    for (const thread of ['subsession:42', 'subsession:check-1', 'call-1', null, undefined])
      expect(isCallCoordinate(thread)).toBe(false)
  })

  it('lets the console continue a delegated task on any surface, and no other background work', () => {
    expect(continuableSession({ platform: 'webchat', thread: 'subsession:42' })).toBe(true)
    expect(continuableSession({ platform: 'slack', thread: 'subsession:42' })).toBe(true)
    expect(continuableSession({ platform: 'slack', thread: 'subsession:check-1' })).toBe(false)
    expect(continuableSession({ platform: 'slack', thread: 'subsession:call-0b9f6c4e' })).toBe(false)
    expect(continuableSession({ platform: 'slack', thread: '100.1' })).toBe(true)
    expect(continuableSession({ platform: 'webchat', thread: 'webchat:c1' })).toBe(false)
    expect(continuableSession({ platform: 'dream', thread: null })).toBe(false)
  })

  it("lets the console continue a webchat coordinator's task keyed on its thread, and no other webchat session", () => {
    const root = '55555555-5555-4555-8555-555555555555'
    expect(continuableSession({ platform: 'webchat', thread: root, taskParentSessionId: 'coordinator-1' })).toBe(true)
    expect(continuableSession({ platform: 'webchat', thread: root, taskParentSessionId: null })).toBe(false)
    expect(continuableSession({ platform: 'webchat', thread: 'subsession:check-1', taskParentSessionId: 'c' })).toBe(
      false
    )
  })
})
