import { isDeepStrictEqual } from 'node:util'
import type { Agent, Prisma } from '../../generated/prisma/client.js'

type Tx = Prisma.TransactionClient
type Snapshot = Record<string, Prisma.InputJsonValue | null | undefined>

export function permissionChanges(before: Snapshot, after: Snapshot): Prisma.InputJsonObject {
  const changes: Record<string, Prisma.InputJsonObject> = {}
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[field] ?? null
    const b = after[field] ?? null
    if (!isDeepStrictEqual(a, b)) changes[field] = { before: a, after: b }
  }
  return changes
}

// Read the same revision we will replace, including when another editor saved while this request was waiting.
export async function lockAgentForEdit(tx: Tx, orgId: string, agentId: string) {
  const [row] = await tx.$queryRaw<Agent[]>`
    SELECT * FROM agent WHERE id=${agentId}::uuid AND "orgId"=${orgId} FOR UPDATE`
  return row
}

function permissions(agent: Agent) {
  const runtime = (agent.runtimeOverrides ?? {}) as Prisma.JsonObject
  return {
    visibility: agent.visibility,
    sharedWith: [...agent.sharedWith].sort(),
    chatOnly: [...agent.chatOnly].sort(),
    orgAccess: agent.orgAccess,
    chatAccess: agent.chatAccess,
    chatActions: runtime.chatActions ?? 'talk',
    callPolicy: agent.callPolicy,
    allowedCallerAgentIds: [...agent.allowedCallerAgentIds].sort(),
    outboundPolicy: agent.outboundPolicy,
    allowedTargetAgentIds: [...agent.allowedTargetAgentIds].sort(),
    permissionMode: runtime.permissionMode,
    capabilities: [...agent.capabilities].sort(),
    knowledgeScope: agent.knowledgeScope,
    knowledgeEntryIds: [...agent.knowledgeEntryIds].sort(),
    gitAccess: agent.workspaceMode === 'git' ? agent.gitAccess : null,
    mcpServers: runtime.mcpServers ?? [],
    apiGates: runtime.apiGates,
    computerUse: runtime.computerUse,
    skills: runtime.skills ?? [],
    managedSkills: [...agent.managedSkills].sort()
  }
}

export async function auditAgentEdit(tx: Tx, old: Agent, agent: Agent, actorUserId?: string, secretsChanged = false) {
  const event = { orgId: agent.orgId, agentId: agent.id, actorUserId }
  const changes = permissionChanges(permissions(old), permissions(agent))
  if (Object.keys(changes).length)
    await tx.auditEvent.create({
      data: {
        ...event,
        kind: 'agent_permission_change',
        changes,
        details: { agentName: agent.name }
      }
    })
  // Never store configuration values, prompts, environment keys or credential material.
  const fields: string[] = []
  for (const key of [
    'name',
    'displayName',
    'icon',
    'description',
    'runtime',
    'workspaceMode',
    'workspaceIsolation',
    'gitRepo',
    'gitBranch',
    'agentDir',
    'gitCredentialProvider',
    'assistantMode',
    'execution',
    'introduceOnJoin',
    'newConversationMode',
    'repositorySelectorProviderId',
    'repositorySelectorModel',
    'daemonId',
    'setId'
  ] as const) {
    if (!isDeepStrictEqual(old[key], agent[key])) fields.push(key)
  }
  const before = (old.runtimeOverrides ?? {}) as Prisma.JsonObject
  const after = (agent.runtimeOverrides ?? {}) as Prisma.JsonObject
  for (const key of [
    'model',
    'modelProvider',
    'reasoningEffort',
    'outputMode',
    'showFooter',
    'showStatusBar',
    'fastMode',
    'pause',
    'env',
    'decisionIds',
    'modelSelection',
    'coordinatorModel',
    'coordinatorDisabled',
    'coordinatorFilter',
    'memory',
    'meetings'
  ]) {
    if (!isDeepStrictEqual(before[key], after[key])) fields.push(key)
  }
  if (secretsChanged) fields.push('secrets')
  if (fields.length)
    await tx.auditEvent.create({
      data: { ...event, kind: 'agent_update', details: { agentName: agent.name, fields: fields.join(',') } }
    })
}

export async function auditAgentLifecycle(
  tx: Tx,
  agent: Agent,
  kind: 'agent_create' | 'agent_delete',
  actorUserId?: string
) {
  await tx.auditEvent.create({
    data: {
      kind,
      orgId: agent.orgId,
      agentId: agent.id,
      actorUserId,
      details: { agentName: agent.name, runtime: agent.runtime }
    }
  })
}
