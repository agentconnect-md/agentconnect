// Who may open a session for push (mobile-push.md §2.2): anything this cannot decide is no.
import { describe, expect, it } from 'vitest'
import { mayAnswer, mayView, type PushAgent } from './recipients.js'
import type { PushMemberRow, PushSessionRow } from '../persistence/repositories/push.repo.js'

const agent: PushAgent = {
  visibility: 'org',
  sharedWith: [],
  chatOnly: [],
  orgAccess: 'edit',
  createdByUserId: null,
  chatActions: 'talk'
}
const member = (userId: string, role: PushMemberRow['role'] = 'collaborator'): PushMemberRow => ({
  userId,
  role,
  joinedAt: new Date(0)
})
const session = (overrides: Partial<PushSessionRow>): PushSessionRow => ({
  id: 's',
  orgId: 'o',
  agentId: 'a',
  platform: 'webchat',
  ownerIdentity: 'user:u1',
  taskParentSessionId: null,
  activityState: 'awaiting_permission',
  title: 't',
  visibility: 'org',
  externalProvider: null,
  ...overrides
})

describe('mayView', () => {
  it('admits an org session to every member, a private one to its owner only, an editors one to editors', () => {
    expect(mayView(session({}), agent, member('u2'))).toBe(true)
    expect(mayView(session({ visibility: 'private' }), agent, member('u1'))).toBe(true)
    expect(mayView(session({ visibility: 'private' }), agent, member('u2', 'owner'))).toBe(false)
    expect(mayView(session({ visibility: 'editors' }), agent, member('u2', 'viewer'))).toBe(false)
  })

  it('refuses what it cannot decide: an external provider, external and schedule rows', () => {
    expect(mayView(session({ externalProvider: 'slack' }), agent, member('u2', 'owner'))).toBe(false)
    expect(mayView(session({ visibility: 'external' }), agent, member('u2', 'owner'))).toBe(false)
    expect(mayView(session({ visibility: 'schedule' }), agent, member('u2', 'owner'))).toBe(false)
  })
})

describe('mayAnswer', () => {
  it('treats a person who can only chat as no editor (§14.12)', () => {
    const chatOnly: PushAgent = { ...agent, visibility: 'restricted', sharedWith: ['u2'], chatOnly: ['u2'] }
    expect(mayView(session({ visibility: 'editors' }), chatOnly, member('u2'))).toBe(false)
    expect(mayAnswer(session({}), chatOnly, member('u2'))).toBe(false)
    expect(mayAnswer(session({}), { ...agent, orgAccess: 'chat' }, member('u2'))).toBe(false)
    expect(mayAnswer(session({}), agent, member('u2'))).toBe(true)
  })

  it('needs view and edit, or the chat owner where people in chat may approve', () => {
    expect(mayAnswer(session({ visibility: 'private' }), agent, member('u1', 'viewer'))).toBe(false)
    expect(
      mayAnswer(session({ visibility: 'private' }), { ...agent, chatActions: 'approve' }, member('u1', 'viewer'))
    ).toBe(true)
  })
})
