// Who a capability request's push goes to (mobile-push.md §2.1 `request`): its forward targets, and its responsible member when nobody saw it.
import { assistantResponsibleUser } from '../agents/assistant-mode.js'
import type { AgentRecord, CapabilityRequestRepo, OrgMemberRecord } from '../persistence/ports.js'
import type { RequestPushAudience } from '../push/worker.js'
import { askOf } from './capability-request.service.js'
import { capabilityCompleter, type CompleterDeps } from './completer.js'

export interface RequestPushAudienceDeps extends CompleterDeps {
  requests: Pick<CapabilityRequestRepo, 'byId' | 'forwardedTo'>
  agents: { getUnscoped(id: never): Promise<AgentRecord | null> }
  members: { listMembers(orgId: string): Promise<OrgMemberRecord[]> }
}

/** Forward targets who may still complete it, plus the responsible (else first able) member when an origin had nobody present or was external; null once not open. */
export async function requestPushAudience(
  deps: RequestPushAudienceDeps,
  requestId: string,
  now: Date
): Promise<RequestPushAudience | null> {
  const row = await deps.requests.byId(requestId)
  if (!row || row.status !== 'open' || row.expiresAt.getTime() <= now.getTime()) return null
  const agent = await deps.agents.getUnscoped(row.agentId as never)
  if (!agent) return null
  const [members, forwarded, completer] = await Promise.all([
    deps.members.listMembers(row.orgId),
    deps.requests.forwardedTo(row.id, row.generation),
    capabilityCompleter(deps, askOf(row), agent)
  ])
  const able = members.filter((m) => completer.may(m))
  const recipients = new Set(forwarded.filter((userId) => able.some((m) => m.userId === userId)))
  if (row.origins.some((origin) => origin.external || origin.askers.nobody)) {
    const responsible = assistantResponsibleUser(agent, members)
    const target = responsible && completer.may(responsible) ? responsible : able[0]
    if (target) recipients.add(target.userId)
  }
  return { orgId: row.orgId, agentId: row.agentId, recipients: [...recipients] }
}
