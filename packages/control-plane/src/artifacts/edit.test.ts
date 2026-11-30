import { describe, expect, it } from 'vitest'
import { artifactEditAction, editReopensSession, type EditSessionFacts } from './edit.js'

const PRODUCER = 'agent-1'
const ME = new Set(['user:me', 'slack:T1:U1'])
const own: EditSessionFacts = {
  agentId: PRODUCER,
  platform: 'webchat',
  channel: 'conversation-1',
  thread: null,
  parentSessionId: null,
  taskParentSessionId: null,
  ownerIdentity: 'user:me',
  contentPurgedAt: null
}

describe('artifactEditAction (artifacts.md §11.7)', () => {
  it('offers nothing without a view, even to someone D28 lets change it', () => {
    expect(artifactEditAction({ canView: false, mayChange: true, agent: 'usable' })).toEqual({
      action: 'none',
      reason: null
    })
  })

  it('offers Edit to a viewer who may change it and use its agent', () => {
    expect(artifactEditAction({ canView: true, mayChange: true, agent: 'usable' })).toEqual({
      action: 'edit',
      reason: null
    })
  })

  it('offers Fork when the producing agent is deleted or not the viewer’s to use', () => {
    expect(artifactEditAction({ canView: true, mayChange: true, agent: 'deleted' })).toEqual({
      action: 'fork',
      reason: 'agent-deleted'
    })
    expect(artifactEditAction({ canView: true, mayChange: true, agent: 'unavailable' })).toEqual({
      action: 'fork',
      reason: 'agent-unavailable'
    })
    expect(artifactEditAction({ canView: true, mayChange: false, agent: 'usable' })).toEqual({
      action: 'fork',
      reason: null
    })
  })
})

describe('editReopensSession (P12)', () => {
  it('reopens the caller’s own web conversation with the producing agent', () => {
    expect(editReopensSession(own, PRODUCER, ME)).toBe(true)
  })

  it('opens a new web session for anything else', () => {
    expect(editReopensSession({ ...own, ownerIdentity: 'user:someone-else' }, PRODUCER, ME)).toBe(false)
    expect(editReopensSession({ ...own, ownerIdentity: null }, PRODUCER, ME)).toBe(false)
    // A chat-platform conversation the caller started is still never posted into through the bot.
    expect(editReopensSession({ ...own, platform: 'slack', ownerIdentity: 'slack:T1:U1' }, PRODUCER, ME)).toBe(false)
    expect(editReopensSession({ ...own, platform: 'hook' }, PRODUCER, ME)).toBe(false)
    expect(editReopensSession({ ...own, contentPurgedAt: new Date() }, PRODUCER, ME)).toBe(false)
    expect(editReopensSession({ ...own, taskParentSessionId: 's-0' }, PRODUCER, ME)).toBe(false)
    expect(editReopensSession({ ...own, parentSessionId: 's-0' }, PRODUCER, ME)).toBe(false)
    expect(editReopensSession({ ...own, thread: 'subsession:task-1' }, PRODUCER, ME)).toBe(false)
    expect(editReopensSession({ ...own, agentId: 'agent-2' }, PRODUCER, ME)).toBe(false)
    expect(editReopensSession({ ...own, channel: null }, PRODUCER, ME)).toBe(false)
  })
})
