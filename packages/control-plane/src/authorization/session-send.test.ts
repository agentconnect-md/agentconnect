import { describe, expect, it } from 'vitest'
import { continuationAudience, continuationParentId } from '../domain/continuation-audience.js'
import type { OrgMemberRole, SessionExternalAccessSnapshot } from '../persistence/ports.js'
import { canContinueSession, canView, identitySetOf, type Shareable, type ViewCtx } from './policy.js'
import { continuableAudience, maySendToSessionAgent, type SendAccess, type SendSubject } from './session-send.js'

type Row = SendSubject & { id: string }
type Agent = Shareable & { id: string }

const ME = 'user_me'
const OTHER = 'user_other'
const AGENT = 'agent_a'
const OTHER_AGENT = 'agent_b'

const row = (id: string, fields: Partial<Row> = {}): Row => ({
  id,
  agentId: AGENT,
  platform: 'slack',
  thread: null,
  parentSessionId: null,
  taskParentSessionId: null,
  visibility: 'org',
  ownerIdentity: null,
  ...fields
})

// Owning sessions a task can be judged by, keyed by id.
const parents: Record<string, Row> = {
  p_mine: row('p_mine', { visibility: 'private', ownerIdentity: `user:${ME}` }),
  p_theirs: row('p_theirs', { visibility: 'private', ownerIdentity: `user:${OTHER}` }),
  p_org: row('p_org'),
  p_editors: row('p_editors', { visibility: 'editors' }),
  p_other_agent: row('p_other_agent', { agentId: OTHER_AGENT })
}

const sessions: Row[] = [
  row('s_org'),
  row('s_private_mine', { visibility: 'private', ownerIdentity: `user:${ME}` }),
  row('s_private_theirs', { visibility: 'private', ownerIdentity: `user:${OTHER}` }),
  row('s_private_unowned', { visibility: 'private' }),
  row('s_editors', { visibility: 'editors' }),
  row('s_schedule', { visibility: 'schedule', cronId: 'cron_1' }),
  row('s_hook', { platform: 'github' }),
  row('s_webchat', { platform: 'webchat', visibility: 'private', ownerIdentity: `user:${ME}` }),
  ...Object.keys(parents).flatMap((parentId) => [
    row(`task_${parentId}`, { thread: 'subsession:task-1', parentSessionId: parentId }),
    row(`coordinator_task_${parentId}`, { platform: 'webchat', thread: 'thread-1', taskParentSessionId: parentId })
  ]),
  row('task_orphan', { thread: 'subsession:task-1', parentSessionId: 'p_missing' }),
  row('task_no_parent', { thread: 'subsession:task-1' })
]

const roles: OrgMemberRole[] = ['owner', 'admin', 'member', 'collaborator', 'viewer']

const agents: Array<Agent | null> = [
  { id: AGENT, visibility: 'org', sharedWith: [] },
  { id: AGENT, visibility: 'restricted', sharedWith: [] },
  { id: AGENT, visibility: 'restricted', sharedWith: [ME] },
  { id: OTHER_AGENT, visibility: 'org', sharedWith: [] },
  null
]

const externalAccess: SessionExternalAccessSnapshot = { policies: [], allowedScopes: [], decisionAt: new Date(0) }

// The caller's access as each site resolved it: the HTTP resolver's live grants, or the AHP paths' bare identity set.
const accessShapes: Array<(viewer: ViewCtx) => SendAccess> = [
  (viewer) => ({
    identitySet: identitySetOf(viewer),
    externalAccess,
    editableAgentIds: new Set([AGENT]),
    viewableCronIds: new Set(['cron_1'])
  }),
  (viewer) => ({ identitySet: identitySetOf(viewer), editableAgentIds: new Set(), viewableCronIds: new Set() }),
  (viewer) => ({ identitySet: identitySetOf(viewer) })
]

/** The rule as the webchat mint and `maySendInSession` each spelled it inline before sharing it. */
function inlineRule(session: Row, viewer: ViewCtx, access: (audience: Row) => SendAccess, agent: Agent | null) {
  const parentId = continuationParentId(session)
  const audience = continuationAudience(session, parentId ? (parents[parentId] ?? null) : null)
  const a = access(audience ?? session)
  const continues = !!audience && canContinueSession(audience, viewer, a.identitySet, a.externalAccess, a)
  return {
    continues,
    audienceId: continues ? audience.id : null,
    sends: continues && agent !== null && agent.id === session.agentId && canView(agent, viewer)
  }
}

describe('the shared send rule', () => {
  it('matches the inline continuation and agent checks for every session, role, access shape and agent', async () => {
    let cases = 0
    const outcomes = new Set<string>()
    for (const session of sessions)
      for (const role of roles)
        for (const userId of [ME, OTHER])
          for (const shape of accessShapes)
            for (const agent of agents) {
              const viewer = { userId, role }
              const access = () => shape(viewer)
              const shared = await continuableAudience(session, viewer, {
                parent: async (id) => parents[id] ?? null,
                access: async () => access()
              })
              const sends = shared !== null && maySendToSessionAgent(agent, session, viewer)
              const expected = inlineRule(session, viewer, access, agent)
              const label = `${session.id} ${role} ${userId} shape${accessShapes.indexOf(shape)} ${agent?.id}/${agent?.visibility}`
              expect({ continues: shared !== null, audienceId: shared?.audience.id ?? null, sends }, label).toEqual(
                expected
              )
              outcomes.add(`${expected.continues}/${expected.sends}`)
              cases++
            }
    expect([...outcomes].sort()).toEqual(['false/false', 'true/false', 'true/true'])
    expect(cases).toBe(sessions.length * roles.length * 2 * accessShapes.length * agents.length)
  })

  it('judges a task by its owning session of the same agent, and nobody continues a task without one', async () => {
    const viewer = { userId: ME, role: 'member' as const }
    const ports = {
      parent: async (id: string) => parents[id] ?? null,
      access: async () => ({ identitySet: identitySetOf(viewer) })
    }
    const byId = (id: string) => sessions.find((s) => s.id === id)!
    expect((await continuableAudience(byId('task_p_mine'), viewer, ports))?.audience.id).toBe('p_mine')
    expect(await continuableAudience(byId('task_p_theirs'), viewer, ports)).toBeNull()
    expect(await continuableAudience(byId('task_p_other_agent'), viewer, ports)).toBeNull()
    expect(await continuableAudience(byId('task_orphan'), viewer, ports)).toBeNull()
    expect((await continuableAudience(byId('coordinator_task_p_org'), viewer, ports))?.audience.id).toBe('p_org')
  })

  it('never lets a viewer send', async () => {
    const viewer = { userId: ME, role: 'viewer' as const }
    const ports = { parent: async () => null, access: async () => ({ identitySet: identitySetOf(viewer) }) }
    expect(await continuableAudience(row('s'), viewer, ports)).toBeNull()
  })
})
