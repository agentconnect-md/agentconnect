/** Maps a Control Plane `AgentSpec` onto an agent, and keeps the durable move and removal markers beside the agents. */
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import type { Dirent, Stats } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, dirname } from 'node:path'
import {
  normalizeGitCloneUrl,
  normalizeGithubRepoUrl,
  normalizeRepoSubdir,
  redactGitUrlSecrets,
  type AgentSpec
} from '@agentconnect.md/protocol'
import { ensurePrivateAgentDirectory, protectAgentJson } from './agent-json-file.js'
import { findAgentFiles } from './load-agents.js'

export interface WriteAgentDeps {
  /** Known runtime ids; the first is the fallback runtime when creating an agent
   *  and the spec carries no `runtime`. */
  knownRuntimes: string[]
  /** Optional warn sink (e.g. for the runtime fallback). */
  warn?: (msg: string) => void
}

const STAGED_DIR = '.staged'
const REMOVED_DIR = '.removed'
const MOVE_META_FILE = 'metadata.json'
const REMOVED_META_FILE = 'metadata.json'

function assertSafeAgentStorageId(agentId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(agentId) || agentId === '.' || agentId === '..') {
    throw new Error('agent id is unsafe for daemon-local lifecycle storage')
  }
}

export interface AgentMoveStageMetadata {
  moveId: string
  state: 'staging' | 'committed'
  /** Durable marker for the first half of scratch→GitHub conversion. */
  requireEmptyWorkspace?: boolean
}

export function stagedAgentDir(agentsDir: string, agentId: string): string {
  assertSafeAgentStorageId(agentId)
  return join(agentsDir, STAGED_DIR, agentId)
}

function writeMoveStage(agentsDir: string, agentId: string, metadata: AgentMoveStageMetadata): void {
  const root = stagedAgentDir(agentsDir, agentId)
  const file = join(root, MOVE_META_FILE)
  const temp = join(root, `${MOVE_META_FILE}.tmp`)
  ensurePrivateAgentDirectory(root)
  try {
    writeFileSync(temp, JSON.stringify(metadata, null, 2) + '\n')
    renameSync(temp, file)
  } catch (err) {
    rmSync(temp, { force: true })
    throw err
  }
}

/** Durable fail-closed tombstone: a new move atomically supersedes the old id/state. */
export function stageAgentMove(
  agentsDir: string,
  agentId: string,
  moveId: string,
  requireEmptyWorkspace = false
): void {
  writeMoveStage(agentsDir, agentId, {
    moveId,
    state: 'staging',
    ...(requireEmptyWorkspace ? { requireEmptyWorkspace: true } : {})
  })
}

export function readAgentMoveStage(agentsDir: string, agentId: string): AgentMoveStageMetadata | undefined {
  const root = stagedAgentDir(agentsDir, agentId)
  if (!existsSync(root)) return undefined
  ensurePrivateAgentDirectory(root)
  try {
    const raw = JSON.parse(readFileSync(join(root, MOVE_META_FILE), 'utf8')) as Partial<AgentMoveStageMetadata>
    if (typeof raw.moveId === 'string' && (raw.state === 'staging' || raw.state === 'committed')) {
      return {
        moveId: raw.moveId,
        state: raw.state,
        ...(raw.requireEmptyWorkspace === true ? { requireEmptyWorkspace: true } : {})
      }
    }
  } catch {
    // A corrupt/incomplete tombstone must fail closed, never revive the agent.
  }
  return { moveId: '', state: 'staging' }
}

export function commitAgentMove(agentsDir: string, agentId: string, moveId: string): void {
  const current = readAgentMoveStage(agentsDir, agentId)
  if (!current || current.moveId !== moveId) {
    throw new Error(`cannot commit move "${moveId}" for agent "${agentId}": staging fence changed`)
  }
  if (current.state === 'committed') return
  writeMoveStage(agentsDir, agentId, { moveId, state: 'committed' })
}

export function clearAgentMoveStage(agentsDir: string, agentId: string): void {
  rmSync(stagedAgentDir(agentsDir, agentId), { recursive: true, force: true })
}

export function agentMoveStages(agentsDir: string): Map<string, AgentMoveStageMetadata> {
  const root = join(agentsDir, STAGED_DIR)
  const out = new Map<string, AgentMoveStageMetadata>()
  if (!existsSync(root)) return out
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const metadata = readAgentMoveStage(agentsDir, entry.name)
      if (metadata) out.set(entry.name, metadata)
    }
  } catch {
    // Return every entry collected so far; individual invalid dirs are fail-closed above.
  }
  return out
}

function removalMarkerDir(storeDir: string, agentId: string): string {
  // RegisterOk drop ids are rolling-compatible strings rather than UUID-only.
  // Never use CP-controlled bytes as a path segment; the exact id lives only in
  // private metadata and a fixed-width digest names the containment directory.
  const key = createHash('sha256').update(agentId).digest('hex')
  return join(storeDir, key)
}

function localRemovalStore(agentsDir: string): string {
  return join(agentsDir, REMOVED_DIR)
}

function syncPath(path: string): void {
  // Windows does not expose the POSIX directory-fsync durability primitive.
  // The daemon's production sandbox target is Linux; macOS also supports this
  // for the local development/test path.
  if (process.platform === 'win32') return
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function syncPathIfExists(path: string): void {
  if (existsSync(path)) syncPath(path)
}

function publishRemovalMarker(storeDir: string, agentId: string): void {
  const root = removalMarkerDir(storeDir, agentId)
  const file = join(root, REMOVED_META_FILE)
  const temp = join(root, `${REMOVED_META_FILE}.tmp`)
  ensurePrivateAgentDirectory(root)
  try {
    writeFileSync(temp, JSON.stringify({ agentId }, null, 2) + '\n', { mode: 0o600 })
    syncPath(temp)
    renameSync(temp, file)
    syncPath(root)
    syncPath(storeDir)
    syncPath(dirname(storeDir))
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

/** Persist removal admission before asynchronous quiesce begins. If the daemon
 * crashes after that point but before deleting the active root, startup keeps
 * the replica outside the effective roster until CP removes or re-adds it. */
export interface AgentRemovalMarkResult {
  /** A mirror failed, but at least one independently durable marker landed. */
  degraded: Error[]
}

export function markAgentRemoval(agentsDir: string, agentId: string, obligationDir?: string): AgentRemovalMarkResult {
  // The two stores are independent failure domains. Try both even when the
  // first fails; one successfully-fsynced marker is sufficient to keep restart
  // fail-closed. A later retry repairs the missing mirror.
  const stores = obligationDir ? [obligationDir, localRemovalStore(agentsDir)] : [localRemovalStore(agentsDir)]
  const degraded: Error[] = []
  let published = 0
  for (const store of stores) {
    try {
      publishRemovalMarker(store, agentId)
      published += 1
    } catch (error) {
      degraded.push(error instanceof Error ? error : new Error('agent removal tombstone publication failed'))
    }
  }
  if (published === 0) {
    throw new AggregateError(degraded, `cannot durably publish agent removal for "${agentId}"`)
  }
  return { degraded }
}

function clearRemovalMarker(storeDir: string, agentId: string): void {
  if (!existsSync(storeDir)) return
  rmSync(removalMarkerDir(storeDir, agentId), { recursive: true, force: true })
  // Persist marker deletion. Callers clear only after the active-root delete,
  // archive rename, or authoritative re-add bytes have themselves been fsynced.
  syncPath(storeDir)
  syncPathIfExists(dirname(storeDir))
}

export interface AgentRemovalClearResult {
  /** A mirror could not clear. Its retained/ambiguous marker remains fail-closed. */
  degraded: Error[]
}

export function clearAgentRemoval(agentsDir: string, agentId: string, obligationDir?: string): AgentRemovalClearResult {
  // Attempt both mirrors independently. After a durable delete/archive, a
  // retained marker is availability-only and must not invalidate the stronger
  // destructive fence. Re-add callers instead reject any degraded result before
  // reopening authority.
  const stores = [localRemovalStore(agentsDir), ...(obligationDir ? [obligationDir] : [])]
  const degraded: Error[] = []
  for (const store of stores) {
    try {
      clearRemovalMarker(store, agentId)
    } catch (error) {
      degraded.push(error instanceof Error ? error : new Error('agent removal tombstone clear failed'))
    }
  }
  return { degraded }
}

function nodeErrorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

function removalStoreRoots(agentsDir: string, obligationDir?: string): string[] {
  return [localRemovalStore(agentsDir), ...(obligationDir ? [obligationDir] : [])]
}

interface RemovalStoreRead {
  valid: Map<string, string>
  corrupt: Map<string, Error>
  /** A regular file/symlink cannot hide marker children, but this mirror is not healthy. */
  knownEmptyDegraded?: Error
  /** Enumeration failed, so this mirror may hide marker identities we cannot recover. */
  unknown?: Error
}

/** Read one mirror without letting its failure suppress a healthy peer. Corrupt
 * marker identities are resolved only after both mirrors have been inspected. */
function readRemovalStore(root: string): RemovalStoreRead {
  const result: RemovalStoreRead = { valid: new Map(), corrupt: new Map() }
  let rootStat: Stats
  try {
    rootStat = lstatSync(root)
  } catch (error) {
    if (nodeErrorCode(error) === 'ENOENT') return result
    result.unknown = new Error('cannot inspect durable agent removal tombstone store', { cause: error })
    return result
  }
  if (rootStat.isSymbolicLink()) {
    result.unknown = new Error('durable agent removal tombstone store must not be a symbolic link')
    return result
  }
  if (!rootStat.isDirectory()) {
    result.knownEmptyDegraded = new Error('durable agent removal tombstone store is not a directory')
    return result
  }

  let entries: Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    result.unknown = new Error('cannot enumerate durable agent removal tombstones', { cause: error })
    return result
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      // A hash-shaped file/symlink occupies a real marker identity. It is not
      // safe to skip unless the peer supplies valid metadata for that digest.
      if (/^[0-9a-f]{64}$/.test(entry.name)) {
        result.corrupt.set(entry.name, new Error(`corrupt agent removal tombstone "${entry.name}"`))
      }
      continue
    }
    try {
      const metadata = JSON.parse(readFileSync(join(root, entry.name, REMOVED_META_FILE), 'utf8')) as {
        agentId?: unknown
      }
      if (typeof metadata.agentId !== 'string') throw new Error('agent id is missing')
      const expected = createHash('sha256').update(metadata.agentId).digest('hex')
      if (expected !== entry.name) throw new Error('metadata digest mismatch')
      result.valid.set(expected, metadata.agentId)
    } catch (error) {
      result.corrupt.set(entry.name, new Error(`corrupt agent removal tombstone "${entry.name}"`, { cause: error }))
    }
  }
  return result
}

export function agentRemovalTombstones(agentsDir: string, obligationDir?: string): Set<string> {
  const reads = removalStoreRoots(agentsDir, obligationDir).map(readRemovalStore)
  const unknown = reads.flatMap((read) => (read.unknown ? [read.unknown] : []))
  if (unknown.length > 0) {
    throw new AggregateError(unknown, 'cannot enumerate durable agent removal tombstones')
  }
  if (reads.every((read) => read.knownEmptyDegraded)) {
    throw new AggregateError(
      reads.flatMap((read) => (read.knownEmptyDegraded ? [read.knownEmptyDegraded] : [])),
      'all durable agent removal tombstone stores are unavailable'
    )
  }

  const valid = new Map<string, string>()
  for (const read of reads) {
    for (const [digest, agentId] of read.valid) {
      const previous = valid.get(digest)
      if (previous !== undefined && previous !== agentId) {
        throw new Error(`conflicting agent removal tombstone "${digest}"`)
      }
      valid.set(digest, agentId)
    }
  }
  for (const read of reads) {
    for (const [digest, error] of read.corrupt) {
      // A valid peer with the same digest recovers the exact fenced identity.
      // Otherwise startup cannot know which authority this marker excluded.
      if (!valid.has(digest)) throw error
    }
  }
  return new Set(valid.values())
}

/** Re-add must not remove the last restart fence and then report failure. Check
 * every store first, clear one redundant marker at a time, and keep an anchor
 * until the final operation. If a delete/fsync races with a new failure, re-arm
 * at least one durable mirror before returning the degradation. */
export function clearAgentRemovalForReadd(
  agentsDir: string,
  agentId: string,
  obligationDir?: string
): AgentRemovalClearResult {
  const stores = removalStoreRoots(agentsDir, obligationDir)
  const marker = createHash('sha256').update(agentId).digest('hex')
  const present: string[] = []
  const degraded: Error[] = []
  for (const store of stores) {
    try {
      const storeStat = lstatSync(store)
      if (!storeStat.isDirectory()) {
        degraded.push(new Error(`durable agent removal tombstone store is not a directory: ${store}`))
        continue
      }
      try {
        lstatSync(join(store, marker))
        present.push(store)
      } catch (error) {
        if (nodeErrorCode(error) !== 'ENOENT') throw error
      }
    } catch (error) {
      if (nodeErrorCode(error) !== 'ENOENT') {
        degraded.push(error instanceof Error ? error : new Error('agent removal tombstone preflight failed'))
      }
    }
  }
  if (degraded.length > 0) return { degraded }

  for (const store of present) {
    try {
      // obligationDir is last, so when both mirrors exist it remains the anchor
      // until the local mirror has been durably cleared.
      clearRemovalMarker(store, agentId)
    } catch (error) {
      degraded.push(error instanceof Error ? error : new Error('agent removal tombstone clear failed'))
      try {
        const rearmed = markAgentRemoval(agentsDir, agentId, obligationDir)
        degraded.push(...rearmed.degraded)
      } catch (rearmError) {
        degraded.push(rearmError instanceof Error ? rearmError : new Error('agent removal tombstone re-arm failed'))
      }
      return { degraded }
    }
  }
  return { degraded }
}

/** Map a CP workspace mode onto the daemon's AgentSchema workspace mode. */
function mapWorkspaceMode(mode: 'scratch' | 'git' | 'github' | 'gitlab'): 'from-scratch' | 'git-repo' {
  return mode === 'scratch' ? 'from-scratch' : 'git-repo'
}

/**
 * Locate the on-disk `agent.json` whose INTERNAL `id` equals `agentId`.
 * Agents live under arbitrary directory layouts (discoverAgents walks recursively
 * and the dir name need NOT equal the id), so we must match by parsed id — never
 * assume the file sits at `<agentsDir>/<id>/agent.json`. Returns the file path, or
 * undefined if no agent with that id exists. Unparseable files are skipped.
 */
export function findAgentFileById(agentsDir: string, agentId: string): string | undefined {
  for (const file of findAgentFiles(agentsDir)) {
    protectAgentJson(file)
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as { id?: unknown }
      if (raw.id === agentId) return file
    } catch {
      // skip a malformed agent.json — it can't be the merge target
    }
  }
  return undefined
}

/**
 * Apply the CP-owned spec fields onto an agent-shaped raw object IN PLACE.
 * The in-memory registry applies every Control Plane spec through it.
 * `creating` controls whether workspace.path may be set (only on create — an
 * update never overwrites a path).
 */
export function applySpecFields(
  raw: Record<string, unknown>,
  spec: AgentSpec,
  opts: { agentId: string; agentDir: string; creating: boolean }
): void {
  // Mark replica ownership separately from the wire spec. The reconnect
  // handshake reports this field from the in-memory effective representation.
  raw.origin = 'cp'
  raw.name = spec.name
  // displayName follows PATCH semantics: value ⇒ set, null ⇒ clear, absent ⇒
  // preserve a hand-authored or previously replicated value.
  if (spec.displayName !== undefined) {
    if (spec.displayName === null) delete raw.displayName
    else raw.displayName = spec.displayName
  }
  // iconUrl (Slack per-message icon_url) follows the same PATCH semantics as
  // displayName: value ⇒ set, null ⇒ clear, absent ⇒ preserve.
  if (spec.iconUrl !== undefined) {
    if (spec.iconUrl === null) delete raw.iconUrl
    else raw.iconUrl = spec.iconUrl
  }
  // description follows PATCH semantics: a non-empty value ⇒ set, an empty string ⇒
  // clear (the CP replicates a cleared description as ""), absent ⇒ preserve a
  // hand-authored or previously replicated value.
  if (spec.description !== undefined) {
    if (spec.description) raw.description = spec.description
    else delete raw.description
  }
  // runtime is CP-owned — a PATCH may switch it (e.g. claude → codex). Apply it on
  // merge too, not only on create; absent ⇒ leave the stored runtime as-is.
  if (spec.runtime !== undefined) raw.runtime = spec.runtime
  // model/reasoningEffort/permissionMode are per-runtime override vocabularies:
  // null ⇒ clear (revert to runtime default), a value ⇒ set, absent ⇒ leave alone.
  // Clearing must delete the key so a runtime switch drops the old runtime's override
  // instead of leaving it stale (model handled below, inside runtimeOverrides).
  if (spec.modelProvider !== undefined) {
    if (spec.modelProvider === null) delete raw.modelProvider
    else raw.modelProvider = spec.modelProvider
  }
  if (spec.reasoningEffort !== undefined) {
    if (spec.reasoningEffort === null) delete raw.reasoningEffort
    else raw.reasoningEffort = spec.reasoningEffort
  }
  if (spec.executionMode !== undefined) raw.executionMode = spec.executionMode
  if (spec.fastMode !== undefined) raw.fastMode = spec.fastMode
  if (spec.permissionMode !== undefined) {
    if (spec.permissionMode === null) delete raw.permissionMode
    else raw.permissionMode = spec.permissionMode
  }
  if (spec.chatActions !== undefined) raw.chatActions = spec.chatActions
  if (spec.chatAccess !== undefined) raw.chatAccess = spec.chatAccess
  if (spec.pause !== undefined) raw.pause = spec.pause
  if (spec.mcpServers !== undefined) raw.mcpServers = spec.mcpServers
  // Skill sources are CP-owned and self-contained (design: shared-skills.md); mirror
  // the mcpServers contract — always shipped, so an emptied list clears.
  if (spec.skills !== undefined) raw.skills = spec.skills
  if (spec.decisionIds !== undefined) raw.decisionIds = spec.decisionIds
  // Absent (an older CP) leaves the hosted routings as they were; [] clears them.
  if (spec.hookRoutings !== undefined) raw.hookRoutings = spec.hookRoutings
  if (spec.modelSelection === null) delete raw.modelSelection
  else if (spec.modelSelection !== undefined) raw.modelSelection = spec.modelSelection
  if (spec.coordinatorModel === null) delete raw.coordinatorModel
  else if (spec.coordinatorModel !== undefined) raw.coordinatorModel = spec.coordinatorModel
  if (spec.coordinatorDisabled === true) raw.coordinatorDisabled = true
  else if (spec.coordinatorDisabled === false) delete raw.coordinatorDisabled
  if (spec.coordinatorFilter === null) delete raw.coordinatorFilter
  else if (spec.coordinatorFilter !== undefined) raw.coordinatorFilter = spec.coordinatorFilter
  // Always shipped by a current CP, so {} clears the last gate.
  if (spec.apiGates !== undefined) {
    if (Object.keys(spec.apiGates).length === 0) delete raw.apiGates
    else raw.apiGates = spec.apiGates
  }
  if (spec.repositorySelector === null) delete raw.repositorySelector
  else if (spec.repositorySelector !== undefined) raw.repositorySelector = spec.repositorySelector
  // Managed skill metadata is also a complete CP-owned set. The archive bytes
  // are fetched separately and never enter the agent.
  if (spec.managedSkills !== undefined) raw.managedSkills = spec.managedSkills
  // Agent→agent call policy (§2.5). callPolicy absent ⇒ leave alone (like pause);
  // allowedCallerAgentIds always ships from the CP so removing the last caller replicates.
  if (spec.callPolicy !== undefined) raw.callPolicy = spec.callPolicy
  if (spec.allowedCallerAgentIds !== undefined) raw.allowedCallerAgentIds = spec.allowedCallerAgentIds
  // Outbound authorization mirrors the inbound policy above. The policy is
  // optional for mixed-version CPs; the allow-list is definite when present.
  if (spec.outboundPolicy !== undefined) raw.outboundPolicy = spec.outboundPolicy
  if (spec.allowedTargetAgentIds !== undefined) raw.allowedTargetAgentIds = spec.allowedTargetAgentIds
  // Self-introduce-on-join (#536): absent ⇒ leave the stored value alone (like pause/fastMode).
  if (spec.introduceOnJoin !== undefined) raw.introduceOnJoin = spec.introduceOnJoin
  // Strategy (session-executors.md §5): the CP always ships it; absent ⇒ leave the stored value alone.
  if (spec.execution !== undefined) raw.execution = spec.execution
  // Preset marker (preset-agents.md §3.1): the CP always ships it (definite record
  // field), so a flip replicates; absent (older CP) ⇒ leave the stored value alone.
  if (spec.builtin !== undefined) raw.builtin = spec.builtin
  if (spec.memory !== undefined) raw.memory = spec.memory
  // Assistant mode (assistant-mode.md §5.1): null ⇒ clear, a value ⇒ set, absent (an older CP) ⇒ leave alone.
  if (spec.assistantMode === null) delete raw.assistantMode
  else if (spec.assistantMode !== undefined) raw.assistantMode = spec.assistantMode
  // Computer use (computer-use.md §4.1): null ⇒ clear, a value ⇒ set, absent (an older CP) ⇒ leave alone.
  if (spec.computerUse === null) delete raw.computerUse
  else if (spec.computerUse !== undefined) raw.computerUse = spec.computerUse
  // Meetings (meeting-notetaker.md §8.1): null ⇒ clear, a value ⇒ set, absent (an older CP) ⇒ leave alone.
  if (spec.meetings === null) delete raw.meetings
  else if (spec.meetings !== undefined) raw.meetings = spec.meetings
  // The onboarding record (§5.15) is write-once at the CP: a value sets it, absent leaves it alone.
  if (spec.assistantOnboarding !== undefined) raw.assistantOnboarding = spec.assistantOnboarding
  // §24.4: absent means GitLab.com, so an absent value CLEARS a stale one rather than preserving it.
  if (spec.gitlabHost !== undefined) raw.gitlabHost = spec.gitlabHost
  else delete raw.gitlabHost
  // The Gitea axis follows the same rule: absent means gitea.com (gitea-integration.md §11).
  if (spec.giteaHost !== undefined) raw.giteaHost = spec.giteaHost
  else delete raw.giteaHost
  // Absent means the daemon's registered identity, so an absent value clears an App the agent left.
  if (spec.gitCommitIdentity !== undefined) raw.gitCommitIdentity = spec.gitCommitIdentity
  else delete raw.gitCommitIdentity

  // Output settings preserve sibling/future keys while applying CP-owned values.
  if (spec.outputMode !== undefined || spec.showFooter !== undefined || spec.showStatusBar !== undefined) {
    const out = (
      typeof raw.output === 'object' && raw.output !== null ? (raw.output as Record<string, unknown>) : {}
    ) as Record<string, unknown>
    if (spec.outputMode !== undefined) out.mode = spec.outputMode
    if (spec.showFooter !== undefined) out.showFooter = spec.showFooter
    if (spec.showStatusBar !== undefined) out.showStatusBar = spec.showStatusBar
    raw.output = out
  }

  // model → runtimeOverrides.model; env/secrets (Record) → runtimeOverrides.{env,secrets}
  // (array). model null ⇒ clear the override: a runtime switch resets the model to
  // default, so the previous runtime's model must be DELETED, not left stale.
  if (spec.model !== undefined || spec.env !== undefined || spec.secrets !== undefined) {
    const ro = (
      typeof raw.runtimeOverrides === 'object' && raw.runtimeOverrides !== null
        ? (raw.runtimeOverrides as Record<string, unknown>)
        : {}
    ) as Record<string, unknown>
    if (spec.model !== undefined) {
      if (spec.model === null) delete ro.model
      else ro.model = spec.model
    }
    if (spec.env !== undefined) {
      ro.env = Object.entries(spec.env).map(([name, value]) => ({ name, value }))
    }
    if (spec.secrets !== undefined) {
      ro.secrets = Object.entries(spec.secrets).map(([name, value]) => ({ name, value }))
    }
    raw.runtimeOverrides = ro
  }

  // Live secrets ride beside runtimeOverrides, never in it: they are not spawn-time env (capability-requests.md §4.9.2).
  if (spec.liveSecrets !== undefined) {
    raw.liveSecrets = spec.liveSecrets.map(({ name, value, description }) => ({
      name,
      value,
      ...(description !== undefined ? { description } : {})
    }))
  }

  // workspace: translate mode + git fields. On update, PRESERVE the existing
  // workspace.path (never overwrite a path); on create, generate a default path.
  if (spec.workspace !== undefined) {
    const ws = spec.workspace
    const existing = (
      typeof raw.workspace === 'object' && raw.workspace !== null ? (raw.workspace as Record<string, unknown>) : {}
    ) as Record<string, unknown>
    existing.mode = mapWorkspaceMode(ws.mode)
    existing.isolation = ws.isolation
    // AgentSpec carries the complete workspace state. Root/scratch therefore
    // clears a previously replicated cwd rather than preserving a stale local value.
    delete existing.agentDir
    if (ws.mode === 'gitlab') {
      // The managed-GitLab workspace (gitlab-com-integration.md §13): the local
      // credential marker routes clone/pull/session git through the daemon
      // helper with provider 'gitlab'. The CP only sends this arm to a daemon
      // that advertised gitlab-com-v1 (§17.3).
      existing.gitRepo = normalizeGitCloneUrl(redactGitUrlSecrets(ws.gitRepo))
      existing.gitBranch = ws.branch
      if (ws.agentDir !== undefined) existing.agentDir = ws.agentDir
    }
    if (ws.mode === 'github' || ws.mode === 'git') {
      // Keep old CPs safe too: strip historical URL secrets, then reject any
      // transport a current daemon would refuse. Origin authorization remains
      // daemon-local and happens at the clone/pull boundary: one incompatible
      // roster entry must not prevent the daemon from completing CP register.
      const githubBacked =
        ws.mode === 'github' ? ws.gitCredential === 'github-app' : ws.credential?.provider === 'github'
      existing.gitRepo = githubBacked
        ? normalizeGithubRepoUrl(ws.gitRepo)
        : normalizeGitCloneUrl(redactGitUrlSecrets(ws.gitRepo))
      existing.gitBranch = ws.branch
      if (ws.agentDir !== undefined) {
        try {
          const normalized = normalizeRepoSubdir(ws.agentDir)
          if (normalized !== undefined) existing.agentDir = normalized
        } catch {
          // Wire schemas intentionally remain lenient for historical CP rows.
          // Persist that value so daemon registration/reconcile still succeeds;
          // prepareWorkspace rejects it authoritatively before clone/session start.
          existing.agentDir = ws.agentDir
        }
      }
    }
    // Credential mode is CP-derived config and also applies to scratch
    // workspaces with explicit repo grants. Mirror it exactly, including clear.
    if (ws.mode === 'gitlab') {
      existing.gitCredential = 'gitlab'
      // The rename-stable identity rides the spec (§17.1); the grant consumer
      // verifies every echo against it.
      existing.gitlabProjectId = ws.projectId
      delete existing.giteaRepoId
      delete existing.azureDevOpsRepoId
      delete existing.azureDevOps
    } else if (ws.mode === 'git') {
      // The host-neutral arm (git-workspace-model.md §3): the credential union
      // is a near-identity map onto the internal marker pair, absent ⇒ anonymous.
      const credential = ws.credential
      if (credential?.provider === 'gitlab') {
        existing.gitCredential = 'gitlab'
        existing.gitlabProjectId = credential.projectId
      } else if (credential?.provider === 'gitea') {
        existing.gitCredential = 'gitea'
        existing.giteaRepoId = credential.repoId
      } else if (credential?.provider === 'azure-devops') {
        // The surrogate id is the grant identity; the routing is what the credential proxy resolves requests by.
        existing.gitCredential = 'azure-devops'
        existing.azureDevOpsRepoId = credential.repoId
        existing.azureDevOps = credential.azureDevOps
      } else if (credential?.provider === 'github') existing.gitCredential = 'github-app'
      else delete existing.gitCredential
      if (credential?.provider !== 'gitlab') delete existing.gitlabProjectId
      if (credential?.provider !== 'gitea') delete existing.giteaRepoId
      if (credential?.provider !== 'azure-devops') {
        delete existing.azureDevOpsRepoId
        delete existing.azureDevOps
      }
    } else {
      if (ws.gitCredential !== undefined) existing.gitCredential = ws.gitCredential
      else delete existing.gitCredential
      delete existing.gitlabProjectId
      delete existing.giteaRepoId
      delete existing.azureDevOpsRepoId
      delete existing.azureDevOps
    }
    // The CP is the authority on the additional-repository allowlist and always ships
    // the full set, so mirror it exactly — [] must replicate as a cleared list.
    existing.additionalRepos = ws.additionalRepos
    // Installation grants replicate the same way; an older CP's absent list decodes as [].
    existing.additionalInstallations = ws.additionalInstallations
    if (opts.creating && existing.path === undefined) {
      existing.path = join(opts.agentDir, 'workspace')
    }
    raw.workspace = existing
  }
}
