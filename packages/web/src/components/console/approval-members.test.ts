import { describe, expect, it } from 'vitest'
import { approvalMembersOf, isMultiAgent, type MemberAgent } from './approval-members'

const agents = new Map<string, MemberAgent>([
  ['agent-a', { id: 'agent-a', name: 'builder', canEdit: true }],
  ['agent-b', { id: 'agent-b', name: 'reviewer', displayName: 'Reviewer', canEdit: true }],
  ['agent-c', { id: 'agent-c', name: 'deployer', canEdit: false }],
  ['agent-m', { id: 'agent-m', name: 'mocked-demo', canEdit: true }]
])
const roster = [
  { sessionId: 's-a', agentId: 'agent-a' },
  { sessionId: 's-b', agentId: 'agent-b' },
  { sessionId: 's-c', agentId: 'agent-c' },
  { sessionId: 's-m', agentId: 'agent-m' },
  { sessionId: 's-x', agentId: 'agent-unknown' }
]

describe('approvalMembersOf', () => {
  it('reads an edited agent through its queue and, for the owner, the rest through their sessions', () => {
    expect(
      approvalMembersOf(roster, { representativeSessionId: 's-a', agentById: agents, ownerApprovals: true })
    ).toEqual([
      { agentId: 'agent-b', sessionId: 's-b', name: 'Reviewer', conversation: false },
      { agentId: 'agent-c', sessionId: 's-c', name: 'deployer', conversation: true }
    ])
  })

  it('skips an agent the viewer neither edits nor answers as the owner', () => {
    expect(
      approvalMembersOf(roster, { representativeSessionId: 's-a', agentById: agents, ownerApprovals: false })
    ).toEqual([{ agentId: 'agent-b', sessionId: 's-b', name: 'Reviewer', conversation: false }])
  })

  it('reads nothing extra for a single-agent conversation', () => {
    const single = [
      { sessionId: 's-a', agentId: 'agent-a' },
      { sessionId: 's-a2', agentId: 'agent-a' }
    ]
    expect(isMultiAgent(single)).toBe(false)
    expect(
      approvalMembersOf(single, { representativeSessionId: 's-a', agentById: agents, ownerApprovals: true })
    ).toEqual([])
  })
})
