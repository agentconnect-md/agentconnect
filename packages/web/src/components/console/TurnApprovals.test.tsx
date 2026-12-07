// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  /** The agent queue each agent's editors read, by agent id. */
  queues: {} as Record<string, unknown[]>,
  /** What a conversation's owner reads through each member session, by session id. */
  sessions: {} as Record<string, unknown[]>,
  decideAgent: vi.fn(async () => undefined),
  decideSession: vi.fn(async () => undefined)
}))
vi.mock('@/lib/api', () => ({
  fetchAgentPermissionRequests: async (agentId: string) => mocks.queues[agentId] ?? [],
  fetchSessionPermissionRequests: async (sessionId: string) => mocks.sessions[sessionId] ?? [],
  decideAgentPermissionRequest: mocks.decideAgent,
  decideSessionPermissionRequest: mocks.decideSession,
  fetchAssistantConversationProposals: async () => ({ proposals: [] }),
  decideAssistantConversationProposal: async () => ({})
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'example-org' }, orgPath: (path: string) => `/example${path}` })
}))

import { TranscriptApprovalsProvider, TurnApprovals, type ApprovalMember } from './TurnApprovals'
import { ApprovalRequestsCard } from './ApprovalRequestsCard'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root | undefined
let host: HTMLDivElement | undefined
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  mocks.queues = {}
  mocks.sessions = {}
  mocks.decideAgent.mockClear()
  mocks.decideSession.mockClear()
})

const swrConfig = { provider: () => new Map(), dedupingInterval: 0 }

const request = (id: string, agentId: string, sessionId: string, command: string) => ({
  id,
  agentId,
  sessionId,
  createdAt: '2026-01-01T00:00:01.000Z',
  requesterId: null,
  requesterName: 'Example User',
  command,
  status: 'pending',
  resolvedAt: null
})

// A merged transcript: the primary's turn, then a member's running turn.
const turns = [
  { key: 'turn-primary', agentId: 'agent-primary', startMs: Date.parse('2026-01-01T00:00:00.000Z') },
  { key: 'turn-member', agentId: 'agent-member', startMs: Date.parse('2026-01-01T00:00:00.000Z') }
]

async function render(node: React.ReactNode) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(<SWRConfig value={swrConfig}>{node}</SWRConfig>)
  })
  // Let every SWR read settle and the member reads publish.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const click = async (label: string, within: Element) => {
  await act(async () => {
    ;[...within.querySelectorAll('button')].find((button) => button.textContent === label)!.click()
  })
}

describe('a multi-agent conversation’s approvals', () => {
  it('places each member’s request at that agent’s turn, named, and answers it through its own route', async () => {
    mocks.queues['agent-primary'] = [request('primary-1', 'agent-primary', 'session-primary', 'Bash: ls')]
    mocks.sessions['session-member'] = [request('member-1', 'agent-member', 'session-member', 'Bash: git push')]
    const members: ApprovalMember[] = [
      { agentId: 'agent-member', sessionId: 'session-member', name: 'Reviewer', conversation: true }
    ]
    await render(
      <TranscriptApprovalsProvider
        agentId="agent-primary"
        sessionId="session-primary"
        enabled
        conversationPermissions={false}
        turns={turns}
        agentName="Builder"
        members={members}
      >
        <div data-turn="primary">
          <TurnApprovals turnKey="turn-primary" />
        </div>
        <div data-turn="member">
          <TurnApprovals turnKey="turn-member" />
        </div>
      </TranscriptApprovalsProvider>
    )
    const primary = host!.querySelector('[data-turn="primary"]')!
    const member = host!.querySelector('[data-turn="member"]')!
    expect(primary.textContent).toContain('Builder needs approval:')
    expect(primary.textContent).toContain('Bash: ls')
    expect(primary.textContent).not.toContain('git push')
    expect(member.textContent).toContain('Reviewer needs approval:')
    expect(member.textContent).toContain('Bash: git push')

    await click('Allow', member)
    expect(mocks.decideSession).toHaveBeenCalledWith('session-member', 'member-1', 'allow', undefined)
    expect(mocks.decideAgent).not.toHaveBeenCalled()
  })

  it('keeps a single-agent conversation’s cards unnamed', async () => {
    mocks.queues['agent-primary'] = [request('primary-1', 'agent-primary', 'session-primary', 'Bash: ls')]
    await render(
      <TranscriptApprovalsProvider
        agentId="agent-primary"
        sessionId="session-primary"
        enabled
        conversationPermissions={false}
        turns={turns}
      >
        <TurnApprovals turnKey="turn-primary" />
      </TranscriptApprovalsProvider>
    )
    expect(host!.textContent).toContain('Approval needed:')
  })

  it('names the agent on a member’s pending strip', async () => {
    mocks.queues['agent-member'] = [request('member-1', 'agent-member', 'session-member', 'Bash: git push')]
    await render(
      <ApprovalRequestsCard agentId="agent-member" sessionId="session-member" pendingOnly agentName="Reviewer" />
    )
    expect(host!.querySelector('[data-approval-agent]')?.textContent).toBe('· Reviewer')
    expect(host!.textContent).toContain('Bash: git push')
  })
})
