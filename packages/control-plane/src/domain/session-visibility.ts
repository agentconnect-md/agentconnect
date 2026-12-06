/**
 * Session-visibility classification (docs/designs/session-visibility.md §4.2).
 *
 * Pure decision function: given what an `event/session` milestone reports plus
 * the ownership lookups the handler already resolved, decide the session's
 * visibility tier and its namespaced owner identity (§2). Zero I/O — the
 * handler performs the lookups, this module only decides, so the whole §4.2
 * table (including every fail-closed path) is unit-testable without a database.
 *
 * Two invariants the rules encode:
 *
 *  - **Fail closed.** A rule that defaults to `private` never widens to `org`
 *    because a lookup failed; an unresolvable owner yields `private` +
 *    `ownerIdentity: null` — a row visible to no one. Distinct from a
 *    stored-but-unmatched platform tuple (a §2 owner-orphan), which identity
 *    linking (§7) lights up retroactively; a null owner has nothing to match
 *    and needs a repair/backfill. A metadata inconsistency must never become
 *    a disclosure.
 *  - **`ownerIdentity` is provenance, not the gate.** It is recorded for every
 *    human-triggered session regardless of tier — for `org` rows it is what
 *    grants its initiator the §4.3 right to pull the session private later.
 */
import type { SessionConversationKind, SessionVisibility, VisibilitySource } from '../persistence/ports.js'

/** Automation `triggeredBy` prefixes (`cron:<id>` / `hook:<id>`) — already
 *  load-bearing in the session list filters. Dream sessions report neither a
 *  platform sender nor a conversation, so they fall through to the same arm. */
const AUTOMATION_TRIGGER_PREFIXES = ['cron:', 'hook:', 'dream:'] as const

/** Everything the classifier needs, with the CP-side lookups already resolved. */
export interface SessionClassificationInput {
  /** Daemon-reported platform echo (`webchat`, `slack`, `hook`, …). */
  platform?: string
  /** Daemon-reported conversation shape (§4.1); absent ⇒ channel behavior. */
  conversationKind?: SessionConversationKind
  /** Durable tenant scope for the IM identity tuple (§2); absent ⇒ no IM owner. */
  transportScope?: string
  /** Platform sender id — never used as a key here; webchat owns its own `webchatOwnerUserId`. */
  triggeredBy?: string
  /** Present ⇒ an A2A child: it inherits from its parent under a row lock (§4.5). */
  parentSessionId?: string
  /** Daemon-reported: this row's coordinates ARE its own conversation (an agent's channel-ROOT
   *  post, or a peer woken by a platform mention there), so a parent link is lineage only. */
  directDestination?: boolean
  /** Resolved `WebchatConversation.userId`, or null when the lookup missed. */
  webchatOwnerUserId?: string | null
  /** Present ⇒ a Web API launch (§4.4); the value is its resolved principal or null. */
  launchCorrelationId?: string
  /** Resolved launching-principal user id, or null when the correlation is unknown. */
  launchOwnerUserId?: string | null
  /** The resolved webchat or launch owner is a service account, whose sessions belong to the org. */
  ownerIsServiceAccount?: boolean
  /** Whether the console can tell who this platform's chat members are; only an explicit `false` opens an owned DM to the org. */
  platformNamesPeople?: boolean
  /** Present ⇒ the DM's bot binds its sender to a console member: that member, or null when no binding matched. */
  dmOwnerUserId?: string | null
  /** Present ⇒ the platform gives a group conversation to the member whose message opened it: that member, or null when the sender matched no one. */
  groupOwnerUserId?: string | null
  /** The platform answered that a DM's or group conversation's sender is outside the organization, and gives such sessions to the organization or to the agent's editors. */
  outsiderAudience?: 'org' | 'editors'
  /** Present ⇒ a schedule's run: the schedule of the reporting agent its trigger names, or null when it names none (§4.6). */
  scheduleCronId?: string | null
  /** The run is delivered into a conversation a provider audience binds, which keeps that conversation's audience (§4.6). */
  externalDestination?: boolean
  /** The daemon reported a notes run (notes.md §4.5), whose session holds what it read from an archive. */
  notesRun?: boolean
}

/** A settled classification, or the marker that the row must inherit (§4.5). */
export type SessionClassification =
  | { inherit: true }
  | {
      inherit?: false
      visibility: SessionVisibility
      ownerIdentity: string | null
      source: VisibilitySource
      /** The schedule a `schedule` row follows; absent or null on every other tier. */
      cronId?: string | null
    }

/** Whether a session stays out of the agent's shared memory layer (§5.1): its audience is narrower than the agent's viewers; a `schedule` row only while its schedule is not set to Everyone. */
export function sharedMemoryExcluded(visibility: SessionVisibility, scheduleEveryone = false): boolean {
  return visibility === 'private' || visibility === 'editors' || (visibility === 'schedule' && !scheduleEveryone)
}

/** The tier the daemon's capture gate is told: it knows neither `editors` nor `schedule`, which capture as `private` does unless the schedule is set to Everyone. */
export function wireVisibility(
  visibility: SessionVisibility,
  scheduleEveryone = false
): 'private' | 'org' | 'external' {
  if (visibility === 'schedule') return scheduleEveryone ? 'org' : 'private'
  return visibility === 'editors' ? 'private' : visibility
}

/** The schedule id a `cron:<id>` trigger names, or null for any other trigger. */
export function scheduleIdOfTrigger(triggeredBy: string | null | undefined): string | null {
  return triggeredBy?.startsWith('cron:') ? triggeredBy.slice('cron:'.length) : null
}

function isAutomationTrigger(triggeredBy: string | undefined): boolean {
  return triggeredBy != null && AUTOMATION_TRIGGER_PREFIXES.some((prefix) => triggeredBy.startsWith(prefix))
}

/** The IM identity tuple `<platform>:<workspace>:<uid>` (§2). Every segment must
 *  be present: platform uids are unique only per tenant, so a two-segment form
 *  would let two workspaces of one org collide. Missing scope ⇒ no owner. */
function imOwnerIdentity(input: SessionClassificationInput): string | null {
  const { platform, transportScope, triggeredBy } = input
  if (!platform || !transportScope || !triggeredBy) return null
  return `${platform}:${transportScope}:${triggeredBy}`
}

/**
 * Classify a session at ingest. First match wins, mirroring the §4.2 table:
 *
 * | origin                        | visibility      | ownerIdentity                    |
 * | ----------------------------- | --------------- | -------------------------------- |
 * | A2A child (`parentSessionId`) | inherits parent | inherits parent                  |
 * | …that child's own conversation| `private` (DM) / `org` | null (the trigger is the agent) |
 * | webchat / Playground          | `private`       | `user:<WebchatConversation.userId>` |
 * | Web API launch (§4.4)         | `private`       | `user:<launch principal>`        |
 * | notes run (notes.md §4.5)     | `schedule`      | null (no schedule: organization owners) |
 * | schedule, no provider audience| `schedule`      | null (audience read from the schedule) |
 * | cron / hook / dream           | `org`           | null                             |
 * | IM DM, sender bound at install| `private`       | `user:<bound member>`            |
 * | IM DM, platform names people  | `private`       | `<platform>:<scope>:<uid>`       |
 * | IM DM, platform cannot        | `org`           | `<platform>:<scope>:<uid>`       |
 * | IM DM / group DM, outsider    | `org` / `editors` | `<platform>:<scope>:<uid>`     |
 * | IM group DM owned by its opener| `private`      | `user:<opening member>`          |
 * | IM group DM / channel / absent| `org`           | `<platform>:<scope>:<uid>`       |
 */
export function classifySession(input: SessionClassificationInput): SessionClassification {
  // A2A children copy the parent's tier and owner: a delegation from a private
  // DM or Playground session copies the delegated prompt into the child
  // transcript, so classifying children `org` would expose it to every viewer
  // of the target agent. Resolution needs the parent row under a lock (§4.5).
  if (input.parentSessionId) {
    // …unless the child IS its own conversation: an agent's channel-ROOT post, or a peer woken
    // by a mention observed there. Nothing of the parent's is copied into such a row — its
    // content is what the agent published in that conversation and what people reply there — so
    // inheriting would give it the readers of a conversation it does not live in (§4.2). It
    // classifies by its own shape, unowned: the reporting trigger is the agent, not a person,
    // and a shared external destination is re-bound from the row's own trusted candidate.
    if (input.directDestination) {
      const visibility: SessionVisibility = input.conversationKind === 'dm' ? 'private' : 'org'
      return { visibility, ownerIdentity: null, source: 'default' }
    }
    return { inherit: true }
  }

  // A notes run is seen by organization owners only, as a schedule's run with no audience is.
  if (input.notesRun) return { visibility: 'schedule', ownerIdentity: null, source: 'default', cronId: null }

  // A service account's webchat or Web API session is org-visible and unowned, like automation.
  if ((input.platform === 'webchat' || input.launchCorrelationId) && input.ownerIsServiceAccount) {
    return { visibility: 'org', ownerIdentity: null, source: 'default' }
  }

  // Webchat/Playground. `triggeredBy` here is the console user's email, which
  // degrades under devAuth and is not a stable key — the binding lookup is the
  // authority, and a miss stays private with no owner.
  if (input.platform === 'webchat') {
    const userId = input.webchatOwnerUserId ?? null
    return { visibility: 'private', ownerIdentity: userId ? `user:${userId}` : null, source: 'default' }
  }

  // Web API launch provenance (§4.4): an unresolvable correlation fails closed.
  if (input.launchCorrelationId) {
    const userId = input.launchOwnerUserId ?? null
    return { visibility: 'private', ownerIdentity: userId ? `user:${userId}` : null, source: 'default' }
  }

  // A schedule's run outside a provider-bound conversation is seen by whoever can see its schedule; a trigger naming none is organization owners'.
  if (input.scheduleCronId !== undefined && !input.externalDestination) {
    return { visibility: 'schedule', ownerIdentity: null, source: 'default', cronId: input.scheduleCronId }
  }

  // Automation has no human owner; its output is org-visible by default.
  if (input.platform === 'hook' || isAutomationTrigger(input.triggeredBy)) {
    return { visibility: 'org', ownerIdentity: null, source: 'default' }
  }

  // IM: a group DM is `org` like a channel, since one owner cannot cover its participants; the owner stays for §4.3.
  const ownerIdentity = imOwnerIdentity(input)
  // A sender the platform answered is outside the organization, placed where its setting gives such conversations.
  if (input.outsiderAudience && (input.conversationKind === 'dm' || input.conversationKind === 'group_dm'))
    return { visibility: input.outsiderAudience, ownerIdentity, source: 'default' }
  // A group conversation its platform gives to its opener is that member's; an unmatched opener keeps it private to their chat identity, never the organization's.
  if (input.conversationKind === 'group_dm' && input.groupOwnerUserId !== undefined) {
    const owner = input.groupOwnerUserId ? `user:${input.groupOwnerUserId}` : ownerIdentity
    return { visibility: 'private', ownerIdentity: owner, source: 'default' }
  }
  if (input.conversationKind !== 'dm') return { visibility: 'org', ownerIdentity, source: 'default' }
  // A sender the install bound to a member is that member's; an unmatched one stays private to its chat identity.
  if (input.dmOwnerUserId !== undefined) {
    const owner = input.dmOwnerUserId ? `user:${input.dmOwnerUserId}` : ownerIdentity
    return { visibility: 'private', ownerIdentity: owner, source: 'default' }
  }
  // A DM is private to its sender only where the console can recognize them; elsewhere that owner would match no one.
  const visibility: SessionVisibility = ownerIdentity && input.platformNamesPeople === false ? 'org' : 'private'
  return { visibility, ownerIdentity, source: 'default' }
}
