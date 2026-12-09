import { describe, expect, it } from 'vitest'
import { artifactEditAction } from './edit.js'

describe('artifactEditAction (artifacts.md §11.7)', () => {
  it('offers nothing without a view, whatever else holds', () => {
    for (const agent of ['usable', 'deleted', 'unavailable'] as const) {
      expect(artifactEditAction({ canView: false, mayChange: true, agent })).toEqual({ action: 'none', reason: null })
    }
  })

  it('offers the owner and editors Edit, with a reason when they must pick the agent', () => {
    expect(artifactEditAction({ canView: true, mayChange: true, agent: 'usable' })).toEqual({
      action: 'edit',
      reason: null
    })
    // A deleted or unavailable producing agent no longer turns Edit into Fork; the person picks another.
    expect(artifactEditAction({ canView: true, mayChange: true, agent: 'deleted' })).toEqual({
      action: 'edit',
      reason: 'agent-deleted'
    })
    expect(artifactEditAction({ canView: true, mayChange: true, agent: 'unavailable' })).toEqual({
      action: 'edit',
      reason: 'agent-unavailable'
    })
  })

  it('offers a viewer Fork, with a reason when the fork needs a picked agent', () => {
    expect(artifactEditAction({ canView: true, mayChange: false, agent: 'usable' })).toEqual({
      action: 'fork',
      reason: null
    })
    expect(artifactEditAction({ canView: true, mayChange: false, agent: 'deleted' })).toEqual({
      action: 'fork',
      reason: 'agent-deleted'
    })
    expect(artifactEditAction({ canView: true, mayChange: false, agent: 'unavailable' })).toEqual({
      action: 'fork',
      reason: 'agent-unavailable'
    })
  })
})
