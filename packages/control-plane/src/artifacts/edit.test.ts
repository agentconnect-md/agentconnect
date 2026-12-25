import { describe, expect, it } from 'vitest'
import { artifactEditAction, sessionToReturnTo, type ReturnSessionFacts, type ReturnSessionLoaders } from './edit.js'

const ME = new Set(['user:me', 'slack:T1:U1'])
const conversation = (id: string, over: Partial<ReturnSessionFacts> = {}): ReturnSessionFacts => ({
  id,
  agentId: 'agent-1',
  platform: 'webchat',
  channel: `conversation-${id}`,
  thread: null,
  parentSessionId: null,
  taskParentSessionId: null,
  ownerIdentity: 'user:me',
  contentPurgedAt: null,
  ...over
})
const loaders = (sessions: ReturnSessionFacts[], unusable: string[] = []): ReturnSessionLoaders => ({
  session: async (id) => sessions.find((session) => session.id === id) ?? null,
  agentUsable: async (agentId) => !unusable.includes(agentId)
})
const mine = (sessionId: string | null) => ({ initiatedBy: 'user:me', producedInSessionId: sessionId })
const returnTo = (id: string) => ({ id, conversationId: `conversation-${id}` })

describe('artifactEditAction (artifacts.md §11.7)', () => {
  it('offers nothing without a view, whatever else holds', () => {
    for (const agent of ['usable', 'none', 'deleted', 'unavailable'] as const) {
      expect(artifactEditAction({ canView: false, mayChange: true, mayFork: true, agent })).toEqual({
        action: 'none',
        reason: null
      })
    }
  })

  it('offers the owner and editors Edit, with a reason when they must pick the agent', () => {
    expect(artifactEditAction({ canView: true, mayChange: true, mayFork: true, agent: 'usable' })).toEqual({
      action: 'edit',
      reason: null
    })
    // A deleted or unavailable producing agent no longer turns Edit into Fork; the person picks another.
    expect(artifactEditAction({ canView: true, mayChange: true, mayFork: true, agent: 'deleted' })).toEqual({
      action: 'edit',
      reason: 'agent-deleted'
    })
    expect(artifactEditAction({ canView: true, mayChange: true, mayFork: true, agent: 'unavailable' })).toEqual({
      action: 'edit',
      reason: 'agent-unavailable'
    })
  })

  it('offers an organization Viewer no Fork, since a fork writes a new artifact', () => {
    expect(artifactEditAction({ canView: true, mayChange: false, mayFork: false, agent: 'usable' })).toEqual({
      action: 'none',
      reason: null
    })
  })

  it('asks for an agent when a person uploaded the file and no agent made it', () => {
    for (const mayChange of [true, false]) {
      expect(artifactEditAction({ canView: true, mayChange, mayFork: true, agent: 'none' })).toEqual({
        action: mayChange ? 'edit' : 'fork',
        reason: 'no-agent'
      })
    }
  })

  it('offers a viewer Fork, with a reason when the fork needs a picked agent', () => {
    expect(artifactEditAction({ canView: true, mayChange: false, mayFork: true, agent: 'usable' })).toEqual({
      action: 'fork',
      reason: null
    })
    expect(artifactEditAction({ canView: true, mayChange: false, mayFork: true, agent: 'deleted' })).toEqual({
      action: 'fork',
      reason: 'agent-deleted'
    })
    expect(artifactEditAction({ canView: true, mayChange: false, mayFork: true, agent: 'unavailable' })).toEqual({
      action: 'fork',
      reason: 'agent-unavailable'
    })
  })
})

describe('sessionToReturnTo (D49)', () => {
  it('returns to the caller’s own web conversation', async () => {
    expect(await sessionToReturnTo([mine('s1')], ME, loaders([conversation('s1')]))).toEqual(returnTo('s1'))
  })

  it('starts a new session when the conversation’s content was purged', async () => {
    const purged = conversation('s1', { contentPurgedAt: new Date() })
    expect(await sessionToReturnTo([mine('s1')], ME, loaders([purged]))).toBeNull()
  })

  it('never returns to someone else’s session or a revision someone else started', async () => {
    const theirs = conversation('s1', { ownerIdentity: 'user:someone-else' })
    expect(await sessionToReturnTo([mine('s1')], ME, loaders([theirs]))).toBeNull()
    expect(await sessionToReturnTo([mine('s1')], ME, loaders([{ ...theirs, ownerIdentity: null }]))).toBeNull()
    const started = { initiatedBy: 'user:someone-else', producedInSessionId: 's1' }
    expect(await sessionToReturnTo([started], ME, loaders([conversation('s1')]))).toBeNull()
  })

  it('never returns to a chat-platform or other non-web session, even one the caller started', async () => {
    for (const platform of ['slack', 'hook', null]) {
      const session = conversation('s1', { platform, ownerIdentity: 'slack:T1:U1' })
      expect(await sessionToReturnTo([mine('s1')], ME, loaders([session]))).toBeNull()
    }
    expect(await sessionToReturnTo([mine('s1')], ME, loaders([conversation('s1', { channel: null })]))).toBeNull()
  })

  it('climbs from a task thread, a sub-session or background work to the conversation it belongs to', async () => {
    const parent = conversation('parent')
    const nested = [
      conversation('task', { taskParentSessionId: 'parent', ownerIdentity: null }),
      conversation('child', { parentSessionId: 'parent', platform: 'a2a', channel: null }),
      conversation('work', { parentSessionId: 'parent', thread: 'subsession:task-1' }),
      // A task of a task climbs all the way up.
      conversation('deep', { taskParentSessionId: 'task' })
    ]
    for (const { id } of nested) {
      expect(await sessionToReturnTo([mine(id)], ME, loaders([parent, ...nested]))).toEqual(returnTo('parent'))
    }
    // The conversation it climbs to must be one the caller can continue, too.
    const theirs = { ...parent, ownerIdentity: 'user:someone-else' }
    expect(await sessionToReturnTo([mine('task')], ME, loaders([theirs, ...nested]))).toBeNull()
    // A missing link, background work with no parent, or a cycle starts a new session.
    expect(await sessionToReturnTo([mine('task')], ME, loaders(nested))).toBeNull()
    const orphan = conversation('orphan', { thread: 'subsession:task-2' })
    expect(await sessionToReturnTo([mine('orphan')], ME, loaders([orphan]))).toBeNull()
    const loop = [conversation('a', { taskParentSessionId: 'b' }), conversation('b', { taskParentSessionId: 'a' })]
    expect(await sessionToReturnTo([mine('a')], ME, loaders(loop))).toBeNull()
  })

  it('takes the newest eligible revision, skipping newer ones that lead nowhere', async () => {
    const sessions = [conversation('old'), conversation('older'), conversation('slack', { platform: 'slack' })]
    const revisions = [
      // A restore or a fork made at the click has no session; someone else's turn is not the caller's.
      mine(null),
      { initiatedBy: 'user:someone-else', producedInSessionId: 'old' },
      mine('slack'),
      mine('gone'),
      mine('old'),
      mine('older')
    ]
    expect(await sessionToReturnTo(revisions, ME, loaders(sessions))).toEqual(returnTo('old'))
  })

  it('skips a conversation whose agent the caller can no longer use', async () => {
    const sessions = [conversation('new', { agentId: 'agent-2' }), conversation('old')]
    expect(await sessionToReturnTo([mine('new'), mine('old')], ME, loaders(sessions, ['agent-2']))).toEqual(
      returnTo('old')
    )
  })
})
