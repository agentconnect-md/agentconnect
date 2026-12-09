import { describe, expect, it } from 'vitest'
import {
  isDefaultSessionKinds,
  isFlatSessionView,
  sessionListKinds,
  sessionListSearchParams,
  withSessionListKinds
} from './session-list-view'

describe('session list view query', () => {
  it('recognizes only the explicit flat view', () => {
    expect(isFlatSessionView(new URLSearchParams('view=flat'))).toBe(true)
    expect(isFlatSessionView(new URLSearchParams('view=grouped'))).toBe(false)
  })

  it('carries flat view and active filters between list and detail routes', () => {
    const params = new URLSearchParams('view=flat&agent=agent-1&integration=all&ignored=value')
    expect(sessionListSearchParams(params).toString()).toBe('view=flat&agent=agent-1')
  })

  it('lists conversations alone unless the Type filter names other kinds, in a fixed order', () => {
    expect(sessionListKinds(new URLSearchParams(''))).toEqual(['conversation'])
    expect(sessionListKinds(new URLSearchParams('type=nonsense'))).toEqual(['conversation'])
    expect(sessionListKinds(new URLSearchParams('type=task'))).toEqual(['task'])
    expect(sessionListKinds(new URLSearchParams('type=dream&type=task&type=conversation'))).toEqual([
      'conversation',
      'task',
      'dream'
    ])
    expect(isDefaultSessionKinds(['conversation'])).toBe(true)
    expect(isDefaultSessionKinds(['conversation', 'task'])).toBe(false)
    expect(isDefaultSessionKinds(['task'])).toBe(false)
  })

  it('writes the Type filter into the address, drops it at rest, and carries it to a session', () => {
    expect(withSessionListKinds(new URLSearchParams('agent=agent-1'), ['task', 'conversation']).toString()).toBe(
      'agent=agent-1&type=conversation&type=task'
    )
    expect(withSessionListKinds(new URLSearchParams('agent=agent-1&type=task'), ['conversation']).toString()).toBe(
      'agent=agent-1'
    )
    expect(sessionListSearchParams(new URLSearchParams('agent=agent-1&type=dream')).toString()).toBe(
      'agent=agent-1&type=dream'
    )
    expect(sessionListSearchParams(new URLSearchParams('type=conversation')).toString()).toBe('')
  })
})
