// Artifact audience and authority (docs/designs/artifacts.md §6, §7.2, §7.3); pure, the caller reads identities and provider decisions.
import type { NotesArchiveSource } from '@agentconnect.md/protocol'
import type { SessionExternalAccessSnapshot, SessionVisibility, ViewCtx } from '../persistence/ports.js'
import { externalScopeIsAllowed } from './policy.js'

/** An artifact's tier: a `schedule` session's live audience cannot be copied at creation, so no artifact carries it. */
export type ArtifactVisibility = Exclude<SessionVisibility, 'schedule'>

/** A notes run's source as its session records it: an archived conversation, or a meeting with the members it admits (meeting-notetaker.md §6). */
export type SessionNotesSource = NotesArchiveSource | { kind: 'meeting'; meetingId: string; memberUserIds: string[] }

/** A notes artifact's source (notes.md §5): the agent that writes it and the conversation or meeting it covers. */
export type ArtifactNotesSource =
  (NotesArchiveSource & { agentId: string }) | { agentId: string; kind: 'meeting'; meetingId: string }

/** The artifact source a notes run of `agentId` writes, without the session's member list. */
export function artifactNotesSourceOf(agentId: string, source: SessionNotesSource): ArtifactNotesSource {
  return source.kind === 'meeting'
    ? { agentId, kind: 'meeting', meetingId: source.meetingId }
    : { agentId, integrationId: source.integrationId, conversationId: source.conversationId, kind: source.kind }
}

/** The folders the product keeps, one of each per organization, which notes are filed into and which can only be viewed (notes.md D12). */
export const NOTES_FOLDER_KINDS = ['notes', 'meeting-notes'] as const
export type NotesFolderKind = (typeof NOTES_FOLDER_KINDS)[number]

/** Each notes folder's name, made with its first notes (meeting-notetaker.md §6). */
export const NOTES_FOLDER_NAMES: Record<NotesFolderKind, string> = { notes: 'Notes', 'meeting-notes': 'Meeting Notes' }

/** Whether a folder's `kind` marks a folder the product keeps. */
export const isNotesFolderKind = (kind: string | null | undefined): kind is NotesFolderKind =>
  (NOTES_FOLDER_KINDS as readonly (string | null | undefined)[]).includes(kind)

/** The folder notes from `source` are filed into: meeting notes in Meeting Notes, archive notes in Notes. */
export const notesFolderKindOf = (source: ArtifactNotesSource): NotesFolderKind =>
  source.kind === 'meeting' ? 'meeting-notes' : 'notes'

/** Whether two notes sources name the same agent and conversation or meeting. */
export function sameNotesSource(a: ArtifactNotesSource, b: ArtifactNotesSource): boolean {
  if (a.agentId !== b.agentId) return false
  if (a.kind === 'meeting' || b.kind === 'meeting') {
    return a.kind === 'meeting' && b.kind === 'meeting' && a.meetingId === b.meetingId
  }
  return a.integrationId === b.integrationId && a.conversationId === b.conversationId
}

/** The audience-bearing fields of an artifact; `private` with no owner is organization owners only. */
export interface ArtifactAudience {
  orgId: string
  visibility: ArtifactVisibility
  ownerIdentity: string | null
  externalProvider: string | null
  externalScopeId: string | null
  editorsAgentId: string | null
  /** Set on notes only; absent or null on every other artifact. */
  notesSource?: ArtifactNotesSource | null
  /** Meeting notes only: the members who read them beside organization owners, by user id (meeting-notetaker.md §6). */
  notesMembers?: readonly string[]
}

/** A signed-in member of `orgId` asking about an artifact, with the inputs that need I/O already read. */
export interface ArtifactViewer {
  orgId: string
  principal: ViewCtx
  /** `user:<id>` plus the member's verified platform identities (session-visibility.md §2). */
  identitySet: ReadonlySet<string>
  /** The provider decision covering the artifact's scope; absent denies every `external` artifact. */
  externalAccess?: SessionExternalAccessSnapshot
  /** The agents the member can edit now (`editableAgentIdsOf`); absent leaves `editors` artifacts to organization owners. */
  editableAgentIds?: ReadonlySet<string>
}

export const ArtifactAction = {
  View: 'artifact.view',
  ShareOrg: 'artifact.share.org',
  SharePublic: 'artifact.share.public',
  Rename: 'artifact.rename',
  /** Between `private` and `org` only (artifacts.md §6.3). */
  ChangeAudience: 'artifact.audience.change',
  RevokeShare: 'artifact.share.revoke',
  /** A new address for a link (P7). */
  ResetShare: 'artifact.share.reset',
  Delete: 'artifact.delete',
  /** Append a revision through the agent (artifacts.md §7.4, D28). */
  Update: 'artifact.update'
} as const

export type ArtifactAction = (typeof ArtifactAction)[keyof typeof ArtifactAction]

/** Whether the viewer is one of the members a meeting's notes list, who read them and do nothing else (meeting-notetaker.md §6). */
export function isNotesMember(artifact: Pick<ArtifactAudience, 'notesMembers'>, viewer: ArtifactViewer): boolean {
  return artifact.notesMembers?.some((userId) => viewer.identitySet.has(`user:${userId}`)) === true
}

/** Organization members in the audience (§6.3); no role widens `private`, `external` or a live `editors` audience. */
export function canViewArtifact(artifact: ArtifactAudience, viewer: ArtifactViewer): boolean {
  if (artifact.orgId !== viewer.orgId) return false
  return audienceIncludes(artifact, viewer) || isNotesMember(artifact, viewer)
}

/** The audience the artifact was given, without a notes member list, which grants reading alone. */
function audienceIncludes(artifact: ArtifactAudience, viewer: ArtifactViewer): boolean {
  switch (artifact.visibility) {
    case 'private':
      return artifact.ownerIdentity === null
        ? viewer.principal.role === 'owner'
        : viewer.identitySet.has(artifact.ownerIdentity)
    case 'org':
      return true
    case 'external':
      return externalScopeIsAllowed(artifact.externalProvider, artifact.externalScopeId, viewer.externalAccess)
    case 'editors':
      // An organization owner edits every agent, and is the whole audience once the recorded agent is gone (§6.2).
      return (
        viewer.principal.role === 'owner' ||
        (artifact.editorsAgentId !== null && viewer.editableAgentIds?.has(artifact.editorsAgentId) === true)
      )
  }
}

/** The owner is a member whose identity set holds `ownerIdentity`, whatever their role (§6.1). */
export function isArtifactOwner(artifact: Pick<ArtifactAudience, 'ownerIdentity'>, identitySet: ReadonlySet<string>) {
  return artifact.ownerIdentity !== null && identitySet.has(artifact.ownerIdentity)
}

/** §6.3: organization owners widen, share publicly and rename only what they can view, and revoke, reset, delete or update anything (§7.4). */
export function canActOnArtifact(action: ArtifactAction, artifact: ArtifactAudience, viewer: ArtifactViewer): boolean {
  if (artifact.orgId !== viewer.orgId) return false
  const owner = isArtifactOwner(artifact, viewer.identitySet)
  const orgOwner = viewer.principal.role === 'owner'
  // A notes member reads and does nothing else, so every other action asks the audience alone.
  const inAudience = audienceIncludes(artifact, viewer)
  switch (action) {
    case ArtifactAction.View:
      return canViewArtifact(artifact, viewer)
    case ArtifactAction.ShareOrg:
      return inAudience
    case ArtifactAction.SharePublic:
    case ArtifactAction.Rename:
      return owner || (orgOwner && inAudience)
    case ArtifactAction.ChangeAudience:
      return (artifact.visibility === 'private' || artifact.visibility === 'org') && (owner || (orgOwner && inAudience))
    case ArtifactAction.RevokeShare:
    case ArtifactAction.ResetShare:
    case ArtifactAction.Delete:
      return owner || orgOwner
    case ArtifactAction.Update:
      // Appending gives an organization owner no view of the content (Rule 5), so they may update without one.
      return orgOwner || inAudience
  }
}

/** §6.3: whoever may turn off any of the artifact's links, or the member who last turned this one on, since turning off only narrows access. */
export function canRevokeArtifactShare(
  artifact: ArtifactAudience,
  share: { enabledByIdentity: string },
  viewer: ArtifactViewer
): boolean {
  if (artifact.orgId !== viewer.orgId) return false
  return (
    canActOnArtifact(ArtifactAction.RevokeShare, artifact, viewer) || viewer.identitySet.has(share.enabledByIdentity)
  )
}

/** The session an agent is acting in, as far as its reach is concerned. */
export interface ArtifactReachSession {
  orgId: string
  agentId: string
  visibility: SessionVisibility
  externalProvider: string | null
  externalScopeId: string | null
  externalResolution: 'pending' | 'settled' | 'invalid' | null
  /** Set when the session is a notes run (notes.md §5). */
  notesSource?: SessionNotesSource | null
}

/** Whether `artifact` is the notes of the notes run `session`: the same agent and conversation or meeting. */
export function isNotesOfRun(artifact: Pick<ArtifactAudience, 'notesSource'>, session: ArtifactReachSession): boolean {
  const notes = artifact.notesSource
  const run = session.notesSource
  return !!notes && !!run && sameNotesSource(notes, artifactNotesSourceOf(session.agentId, run))
}

/** §7.2: an agent sees only what the session's whole audience may see; `sessionOwner` is a private session's owner as a member. */
export function agentCanReachArtifact(
  artifact: ArtifactAudience,
  session: ArtifactReachSession,
  sessionOwner?: ArtifactViewer
): boolean {
  if (artifact.orgId !== session.orgId) return false
  // A notes run reaches its own notes and nothing else (notes.md §5).
  if (session.notesSource) return isNotesOfRun(artifact, session)
  switch (session.visibility) {
    case 'private':
      return (
        sessionOwner !== undefined && sessionOwner.orgId === session.orgId && canViewArtifact(artifact, sessionOwner)
      )
    // A schedule's audience is never wider than the organization's, so its run reaches what every member may see.
    case 'org':
    case 'schedule':
      return artifact.visibility === 'org'
    case 'editors':
      return (
        artifact.visibility === 'org' ||
        (artifact.visibility === 'editors' && artifact.editorsAgentId === session.agentId)
      )
    case 'external':
      return (
        session.externalResolution === 'settled' &&
        session.externalProvider !== null &&
        session.externalScopeId !== null &&
        artifact.visibility === 'external' &&
        artifact.externalProvider === session.externalProvider &&
        artifact.externalScopeId === session.externalScopeId
      )
  }
}

/** The session row an artifact is created from. */
export interface ArtifactOriginSession extends ArtifactReachSession {
  ownerIdentity: string | null
  /** A `schedule` session whose schedule is set to Everyone now; unread counts as Selected. */
  scheduleEveryone?: boolean
}

/** Who started the publishing turn, resolved by the caller (§6.1, §7.3). */
export type ArtifactInitiator =
  /** A signed-in console user or a linked platform identity that resolves to this organization member. */
  | { kind: 'member'; userId: string }
  /** A guest, an unlinked sender, another agent, or no identity at all: provenance only. */
  | { kind: 'nonMember' }
  /** A cron or hook run; `headless` when it has no target conversation. */
  | { kind: 'trigger'; createdByUserId: string | null; headless: boolean }
  /** A notes run, which no person starts (notes.md §5). */
  | { kind: 'notes' }

/** §6.1: the owner and the audience copied from the session at creation; it never follows the session afterwards (§6.2). */
export function artifactAudienceFromSession(
  session: ArtifactOriginSession,
  initiator: ArtifactInitiator
): ArtifactAudience {
  const base = { orgId: session.orgId, externalProvider: null, externalScopeId: null, editorsAgentId: null }
  // Notes have no owner and are organization owners' only, recording their source (notes.md §5); a meeting's add its members (meeting-notetaker.md §6).
  if (initiator.kind === 'notes' && session.notesSource) {
    const notesSource = artifactNotesSourceOf(session.agentId, session.notesSource)
    const members = session.notesSource.kind === 'meeting' ? { notesMembers: session.notesSource.memberUserIds } : {}
    return { ...base, visibility: 'private', ownerIdentity: null, notesSource, ...members }
  }
  if (initiator.kind === 'trigger' && initiator.headless) {
    // No conversation to copy: private to the creator, or organization owners only when the creator is unknown.
    const ownerIdentity = initiator.createdByUserId === null ? null : `user:${initiator.createdByUserId}`
    return { ...base, visibility: 'private', ownerIdentity }
  }
  if (session.visibility === 'private') return { ...base, visibility: 'private', ownerIdentity: session.ownerIdentity }
  // An `editors` session's owner identity is someone outside the organization, so it is provenance only.
  if (session.visibility === 'editors') {
    return { ...base, visibility: 'editors', ownerIdentity: null, editorsAgentId: session.agentId }
  }
  const ownerIdentity =
    initiator.kind === 'member'
      ? `user:${initiator.userId}`
      : initiator.kind === 'trigger' && initiator.createdByUserId !== null
        ? `user:${initiator.createdByUserId}`
        : null
  // A schedule's live audience cannot be copied: Everyone's run publishes as an `org` session does, Selected's to its owner only (session-visibility.md §4.6).
  if (session.visibility === 'schedule') {
    return session.scheduleEveryone
      ? { ...base, visibility: 'org', ownerIdentity }
      : { ...base, visibility: 'private', ownerIdentity }
  }
  if (session.visibility === 'org') return { ...base, visibility: 'org', ownerIdentity }
  if (session.externalResolution === 'settled' && session.externalProvider && session.externalScopeId) {
    return {
      ...base,
      visibility: 'external',
      ownerIdentity,
      externalProvider: session.externalProvider,
      externalScopeId: session.externalScopeId
    }
  }
  // An unresolved external session has no audience to copy: private to the owner, else organization owners only.
  return { ...base, visibility: 'private', ownerIdentity }
}
