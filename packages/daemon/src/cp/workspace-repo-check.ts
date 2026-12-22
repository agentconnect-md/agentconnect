import type {
  WorkspaceRepoCheckCredential,
  WorkspaceRepoCheckReason,
  WorkspaceRepoCheckReq,
  WorkspaceRepoCheckResult
} from '@agentconnect.md/protocol'
import type { Agent } from '../agents/agent-schema.js'
import { formatErr } from '../daemon/text.js'
import { GitTransportError } from '../workspace/git-runner.js'
import { WorkspaceViolationError } from '../workspace/workspace-files.js'
import { RemoteTimeoutError, type WorkspaceManager, type WorkspaceRoot } from '../workspace/workspace-manager.js'
import { GitCredUnavailableError } from './git-credential.js'

/** The seam answering `workspace/repocheck`; it reads the remote and touches no checkout. */
export interface WorkspaceRepoCheck {
  checkRepo(req: WorkspaceRepoCheckReq): Promise<WorkspaceRepoCheckResult>
}

/** Order matters: a host that hides a private repository says "not found", which is more useful than the generic refusal after it. */
const REMOTE_FAILURES: ReadonlyArray<readonly [RegExp, WorkspaceRepoCheckReason]> = [
  [
    /repository\b.{0,300}\bnot found|returned error: 404|does not appear to be a git repository|project you were looking for could not be found/i,
    'not-found'
  ],
  [
    /could not read (?:Username|Password)|Authentication failed|terminal prompts disabled|returned error: 40[13]|Permission denied|Access denied|denied to /i,
    'access-denied'
  ],
  [
    /Could not resolve (?:host|proxy)|Failed to connect|Couldn't connect|Connection (?:refused|timed out|reset|closed)|Operation timed out|Network is unreachable|No route to host|returned error: 5\d\d|certificate problem|certificate verif|\bSSL_/i,
    'unreachable'
  ]
]

/** The closed reason for a failed remote read; git's own text never leaves the daemon. */
export function repoCheckReason(err: unknown): WorkspaceRepoCheckReason {
  if (err instanceof RemoteTimeoutError) return 'timeout'
  if (err instanceof GitCredUnavailableError) {
    return err.denied || err.leaseRefused ? 'credential-refused' : 'credential-unavailable'
  }
  const text = err instanceof Error ? err.message : String(err)
  return REMOTE_FAILURES.find(([pattern]) => pattern.test(text))?.[1] ?? 'failed'
}

function credentialOf(root: WorkspaceRoot): WorkspaceRepoCheckCredential {
  if (root.githubApp) return 'managed'
  return /^https:\/\//i.test(root.cloneUrl) ? 'anonymous' : 'host-ssh'
}

export function createWorkspaceRepoCheck(deps: {
  workspaces: Pick<WorkspaceManager, 'primaryRoot' | 'consoleRootNamed' | 'readRemoteHead'>
  agentOf: (agentId: string) => Agent | undefined
  /** Forget remembered credential refusals, so a check made after the grant was fixed asks again. */
  forgetDenials: (agentId: string) => void
  log: { warn: (msg: string) => void }
}): WorkspaceRepoCheck {
  /** The repository's root, or undefined when it has none or its address is not allowed here. */
  const rootOf = (agent: Agent, repo: string | undefined): WorkspaceRoot | undefined => {
    if (repo !== undefined) return deps.workspaces.consoleRootNamed(agent, repo)
    if (agent.workspace.mode !== 'git-repo') return undefined
    try {
      return deps.workspaces.primaryRoot(agent)
    } catch (err) {
      deps.log.warn(`workspace: agent "${agent.id}" has no usable repository address (${formatErr(err)})`)
      return undefined
    }
  }

  return {
    async checkRepo({ agentId, repo }) {
      const agent = deps.agentOf(agentId)
      if (!agent) throw new WorkspaceViolationError(`unknown agent "${agentId}"`, 'unknown-agent')
      const root = rootOf(agent, repo)
      if (!root) return { agentId, ok: false, reason: 'not-configured' }
      const credential = credentialOf(root)
      deps.forgetDenials(agentId)
      try {
        await deps.workspaces.readRemoteHead(agentId, root)
        return { agentId, ok: true, credential }
      } catch (err) {
        // A sandbox that is not running says nothing about the repository, so it is no check result.
        if (err instanceof WorkspaceViolationError) throw err
        if (err instanceof GitTransportError) {
          throw new WorkspaceViolationError(`agent "${agentId}" lost its sandbox channel`, 'sandbox-unavailable')
        }
        deps.log.warn(`workspace: agent "${agentId}" could not read ${repo ?? 'its repository'} (${formatErr(err)})`)
        return { agentId, ok: false, credential, reason: repoCheckReason(err) }
      }
    }
  }
}
