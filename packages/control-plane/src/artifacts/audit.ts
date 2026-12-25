// What the audit log keeps of artifacts and folders (artifacts.md §6.7): who changed what, never content, a signed URL or a link's token.
import { principalKey } from '../authorization/artifact-roles.js'
import type { AgentId, OrgId } from '../domain/ids.js'
import type {
  ArtifactFolderRecord,
  ArtifactRecord,
  ArtifactRepo,
  AuditInput,
  AuditKind,
  AuditRepo,
  SharingObserver
} from '../persistence/ports.js'

/** Who acted: the member, and what they acted through. */
export interface ArtifactAuditActor {
  userId?: string | null
  /** A person's own sign-in, a key or token of theirs, or an agent acting for them. */
  source: 'interactive' | 'api_key' | 'oauth_token' | 'delegated' | 'agent'
  apiKeyId?: string
  agentId?: string
  sessionId?: string
}

type Audited = ArtifactRecord | ArtifactFolderRecord
type Details = Record<string, string | number>
type Changes = NonNullable<AuditInput['changes']>
type Event = { kind: AuditKind; details: Details; changes?: Changes }

const isFolder = (object: Audited): object is ArtifactFolderRecord => 'parentId' in object

/** Whether the object has a public address of its own, rather than one a folder above gives it. */
const ownPublicLink = (object: Audited) =>
  object.generalAccess === 'link' && object.generalAccessOverride !== false && !object.generalAccessSourceId

/** The events that tell `before` from `after`: general access, the public link, the owner, and each entry on the list. */
export function sharingEvents(before: Audited, after: Audited): Event[] {
  const events: Event[] = []
  const changes: Changes = {}
  if (before.generalAccess !== after.generalAccess) {
    changes.generalAccess = { before: before.generalAccess, after: after.generalAccess }
  }
  // Restricted has no role, so one left behind by an earlier tier says nothing.
  const roleOf = (object: Audited) => (object.generalAccess === 'restricted' ? null : object.generalAccessRole)
  if (roleOf(before) !== roleOf(after)) changes.generalAccessRole = { before: roleOf(before), after: roleOf(after) }
  if (Object.keys(changes).length > 0) {
    events.push({ kind: 'artifact_access_change', details: { action: 'general_access' }, changes })
  }
  if (ownPublicLink(before) !== ownPublicLink(after)) {
    events.push({
      kind: 'artifact_link_change',
      details: { action: ownPublicLink(after) ? 'turned_on' : 'turned_off' }
    })
  }
  if (before.ownerIdentity !== after.ownerIdentity) {
    // The list moves with the owner, so its entries are part of the same change.
    const owner = { before: before.ownerIdentity, after: after.ownerIdentity }
    return [...events, { kind: 'artifact_access_change', details: { action: 'transferred' }, changes: { owner } }]
  }
  const old = new Map(before.accessEntries.map((entry) => [principalKey(entry.principal), entry]))
  for (const entry of after.accessEntries) {
    const key = principalKey(entry.principal)
    const previous = old.get(key)
    old.delete(key)
    if (previous?.role === entry.role) continue
    events.push({
      kind: 'artifact_access_change',
      details: {
        action: previous ? 'share_role_changed' : 'share_added',
        targetId: key,
        role: entry.role,
        ...(previous ? { previousRole: previous.role } : {})
      }
    })
  }
  for (const [key, entry] of old) {
    events.push({
      kind: 'artifact_access_change',
      details: { action: 'share_removed', targetId: key, previousRole: entry.role }
    })
  }
  return events
}

export interface ArtifactAudit {
  /** The object as an event names it, read before a deletion takes it away. */
  describe(object: Audited): Promise<Details>
  uploaded(actor: ArtifactAuditActor, artifact: ArtifactRecord): Promise<void>
  /** Pass `observe` to a sharing change and `record` once it is done, so an event holds only what that change did under its lock. */
  watchSharing(actor: ArtifactAuditActor): { observe: SharingObserver<Audited>; record(): Promise<void> }
  linkReset(actor: ArtifactAuditActor, object: Audited): Promise<void>
  deleted(actor: ArtifactAuditActor, object: Audited, described: Details): Promise<void>
}

/** Appends after the change is made; a failure is logged and never fails the change, as elsewhere in the log. */
export function createArtifactAudit(deps: {
  audit: Pick<AuditRepo, 'append'>
  artifacts: Pick<ArtifactRepo, 'getRevision'>
  log?: { warn(obj: unknown, msg: string): void }
}): ArtifactAudit {
  const guarded = async (run: () => Promise<void>) => {
    try {
      await run()
    } catch (err) {
      deps.log?.warn({ err }, 'artifacts: audit append failed')
    }
  }

  const describe = async (object: Audited): Promise<Details> => {
    if (isFolder(object)) return { objectType: 'folder', folderId: object.id, name: object.name }
    const revision = object.latestRevision
      ? await deps.artifacts.getRevision(object.orgId, object.id, object.latestRevision)
      : null
    const files = revision?.manifest.files ?? []
    const entry = files.find((file) => file.path === revision?.manifest.entry)
    return {
      objectType: 'artifact',
      artifactId: object.id,
      name: object.title,
      ...(revision ? { bytes: files.reduce((sum, file) => sum + file.bytes, 0) } : {}),
      ...(entry ? { mediaType: entry.mediaType } : {})
    }
  }

  const append = async (actor: ArtifactAuditActor, object: Audited, described: Details, events: Event[]) => {
    for (const { kind, details, changes } of events) {
      await deps.audit.append({
        kind,
        orgId: object.orgId as OrgId,
        ...(actor.userId ? { actorUserId: actor.userId } : {}),
        ...(actor.agentId ? { agentId: actor.agentId as AgentId } : {}),
        details: {
          ...described,
          source: actor.source,
          ...(actor.apiKeyId ? { apiKeyId: actor.apiKeyId } : {}),
          ...(actor.sessionId ? { sessionId: actor.sessionId } : {}),
          ...details
        },
        ...(changes ? { changes } : {})
      })
    }
  }

  return {
    describe: async (object) => {
      let described: Details = {}
      await guarded(async () => {
        described = await describe(object)
      })
      return described
    },
    uploaded: (actor, artifact) =>
      guarded(async () =>
        append(actor, artifact, await describe(artifact), [
          { kind: 'artifact_upload', details: { access: artifact.generalAccess } }
        ])
      ),
    watchSharing: (actor) => {
      const seen: Array<{ after: Audited; events: Event[] }> = []
      return {
        observe: (before, after) => void seen.push({ after, events: sharingEvents(before, after) }),
        record: () =>
          guarded(async () => {
            for (const { after, events } of seen.splice(0)) {
              if (events.length > 0) await append(actor, after, await describe(after), events)
            }
          })
      }
    },
    linkReset: (actor, object) =>
      guarded(async () =>
        append(actor, object, await describe(object), [{ kind: 'artifact_link_change', details: { action: 'reset' } }])
      ),
    deleted: (actor, object, described) =>
      guarded(() =>
        append(actor, object, described, [{ kind: 'artifact_delete', details: { access: object.generalAccess } }])
      )
  }
}
