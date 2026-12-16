// Who may complete a capability request (capability-requests.md §4.2), shared by the request page and its push audience.
import type { CapabilityAsk } from '@agentconnect.md/protocol'
import { canEdit, canView, type ViewCtx } from '../authorization/policy.js'
import { CronId } from '../domain/ids.js'
import type { AgentRecord, CronRepo, McpProviderRecord, McpProviderRepo } from '../persistence/ports.js'

export interface CompleterDeps {
  mcpProviders: Pick<McpProviderRepo, 'listForOrg'>
  crons: Pick<CronRepo, 'get'>
}

export interface Completer {
  may(who: ViewCtx): boolean
  missing: string
}

/** The MCP server whose OAuth or header a request asks for, if any. */
export function providerNameOf(ask: CapabilityAsk | null): string | undefined {
  if (ask?.kind === 'connection' && ask.want.type === 'mcp-oauth') return ask.want.server
  if (ask?.kind === 'secret' && ask.want.use.route === 'mcp-header') return ask.want.use.server
  return undefined
}

/** An MCP server's editors for its OAuth or headers, any non-viewer for a code host, else the agent's editors (a schedule change also the cron's). */
export async function capabilityCompleter(
  deps: CompleterDeps,
  ask: CapabilityAsk | null,
  agent: AgentRecord
): Promise<Completer> {
  const server = providerNameOf(ask)
  if (server !== undefined) {
    const provider: McpProviderRecord | undefined = (await deps.mcpProviders.listForOrg(agent.orgId)).find(
      (p) => p.name === server
    )
    return {
      may: (who) => provider !== undefined && canEdit(provider, who),
      missing: `Only someone who can edit the MCP server ${JSON.stringify(server)} can complete this request.`
    }
  }
  // As the cron route judges it: edit access to the agent (resource-visibility.md §14.12), and for a change to that cron too.
  if (ask?.kind === 'cron') {
    const cronId = ask.want.cronId
    const cron = cronId ? await deps.crons.get(agent.orgId, CronId(cronId)) : null
    return cronId
      ? {
          may: (who) => canEdit(agent, who) && cron !== null && canView(cron, who) && canEdit(cron, who),
          missing: 'Only someone who can edit this agent and this scheduled task can complete this request.'
        }
      : {
          may: (who) => canEdit(agent, who),
          missing: 'Only an editor of this agent can schedule a task for it.'
        }
  }
  if (ask?.kind === 'connection' && ask.want.type === 'code-host')
    return {
      may: (who) => who.role !== 'viewer',
      missing: 'Only an organization member who can change connections can complete this request.'
    }
  return { may: (who) => canEdit(agent, who), missing: 'Only an editor of this agent can complete this request.' }
}
