/**
 * `CpCollabRoutes` — the daemon-side cache of the bot-agnostic collaboration routing
 * snapshot (agent-collaboration §2.3/§6.2/§6.5). The CP ships it as the
 * `register/ok.collabRoutes` baseline + the `collaboration/routes` EVT; the daemon
 * uses it to TERMINAL-VERIFY (defense in depth, §2.5 #4) a forwarded remote caller's
 * org/channel/placement — it never blindly trusts the relay's minted claim.
 *
 * FOLLOW-UP (P2 scope-down, §6.5): TTL-after-CP-disconnect / tombstone / fail-closed
 * on a STALE snapshot is not implemented — `generation` is tracked, a live CP is
 * assumed. Documented in the PR description.
 */
import type { CollabRoutesSnapshot, CollabAgentPlacement, CollabOrgAgent } from '@agentconnect.md/protocol'
import { isMintedChannel, originKindOf } from '@agentconnect.md/protocol'
import type { AgentMentionIdentity } from '@agentconnect.md/message'
import { mentionAddressFor } from '../platforms/mention-address.js'

export interface CollabResolved extends CollabAgentPlacement {
  orgId: string
}

/** {@link CpCollabRoutes.coordsDecision}'s verdict: refuse, keep the asserted coordinate, or key the woken session off the caller-derived `channel` (`headless`: it has nowhere to post); the relay's twin must match. */
export type CoordsVerdict =
  { verdict: 'reject' } | { verdict: 'asserted' } | { verdict: 'synthetic'; channel: string; headless?: true }

/**
 * The coordinate a channel-free wake lands on: derived from the TRUSTED caller, never from
 * anything the caller asserted. Collision-free against every real conversation id by
 * construction — Slack/Telegram/Discord/Feishu channel ids never contain `:` and webchat
 * conversation ids are UUIDs — so it can never alias an existing platform session. Two
 * different asserted channels from one caller therefore collapse onto ONE pairwise session,
 * which is the right shape for a postless agent-to-agent conversation (#854).
 */
export function a2aCoordChannel(callerAgentId: string): string {
  return `a2a:${callerAgentId}`
}

/**
 * Is `channel` (or a transcript channel key derived from it — the key is a
 * prefix-preserving suffix scheme) a synthetic pairwise coordinate minted by
 * {@link a2aCoordChannel}?
 *
 * Load-bearing for transcript privacy (#967): every postless child of ONE
 * caller shares this synthetic channel + the caller's thread, so their rows
 * land in one physical transcript thread. The sessions are pairwise; the
 * transcript reads must be too — the context seams use this predicate to
 * scope §8.5 catch-up and turn-context refresh to the session's own agent
 * (sender/recipient), so siblings can never read each other's private
 * deliveries or reports through ordinary context refresh.
 */
export function isSyntheticA2aChannel(channel: string): boolean {
  return channel.startsWith('a2a:')
}

/** How a `callAgent` `toAgent` resolved: an agent id, no callable agent, or several callable agents of that name. */
export type AgentRefResolution =
  { agentId: string } | { unknown: true } | { ambiguous: { agentId: string; name: string }[] }

export class CpCollabRoutes {
  private generation = -1
  private readonly channels = new Map<string, Map<string, CollabResolved>>()
  // (orgId,channel) → the member maps of EVERY platform row sharing that channel id.
  // The coordinate-integrity index; platform-free on purpose ({@link coordsDecision}).
  private readonly byOrgChannel = new Map<string, Map<string, CollabResolved>[]>()
  // The daemon snapshot is org-scoped, so platform + channel safely scopes the
  // managed bot-app identities used for platform-message suppression.
  private readonly botAppsByChannel = new Map<string, Set<string>>()
  // (orgId,platform,botUserId) → the agents that bot user speaks for, so a send can tell an agent's bot from a person.
  private readonly agentsByBotUser = new Map<string, Set<string>>()
  // Flat agentId → directory name across ALL channels. Agent names are global, so a single
  // map lets the daemon label a REMOTE peer (caller or target of an agent-call) by name in a
  // visible post without knowing the org/channel or having listed it (see agentDisplayLabel).
  private readonly names = new Map<string, { name?: string; displayName?: string }>()
  // FLAT, channel-free directory: agentId → its org-scoped placement + call policy.
  // A2A authorization is channel-free (A2A delivery already is — see the postless
  // note in Daemon.messageAgent, #854), so the authorization input must be a
  // structure an agent with NO IM integration can appear in at all. The
  // channel-keyed maps above structurally cannot express that (see CollabOrgAgent).
  private readonly byAgent = new Map<string, CollabOrgAgent>()

  // §6.1 wire-carried origin-kind classification (snapshot `platformKinds`): how THIS
  // build classifies a platform id a newer CP introduces. Overlaid on the protocol
  // seed; an id neither classifies defaults to 'chat' (fail-closed in coordsDecision).
  private readonly platformKinds = new Map<string, string>()

  private key(orgId: string, platform: string, channelId: string): string {
    return orgId + '\u0000' + platform + '\u0000' + channelId
  }

  /** Coordinate-integrity key: deliberately PLATFORM-FREE — see {@link coordsDecision}. */
  private coordsKey(orgId: string, channelId: string): string {
    return orgId + '\u0000' + channelId
  }

  /** §6.1 kind resolution: wire classification → protocol seed → 'chat' (fail-closed). */
  private originKindFor(platform: string): string {
    return this.platformKinds.get(platform) ?? originKindOf(platform) ?? 'chat'
  }

  /** FULL-REPLACE from a CP snapshot (converge-don't-diff); ignore an older generation.
   *  Tolerates an absent snapshot (a pre-collab CP / hand-built test fixture) as a no-op. */
  replace(snap: CollabRoutesSnapshot | undefined): void {
    if (!snap) return
    if (snap.generation < this.generation) return
    this.generation = snap.generation
    this.channels.clear()
    this.byOrgChannel.clear()
    this.botAppsByChannel.clear()
    this.agentsByBotUser.clear()
    this.names.clear()
    this.byAgent.clear()
    this.platformKinds.clear()
    for (const k of snap.platformKinds ?? []) this.platformKinds.set(k.platformId, k.originKind)
    for (const ch of snap.channels) {
      const byAgent = new Map<string, CollabResolved>()
      const botApps = new Set<string>()
      for (const a of ch.agents) {
        byAgent.set(a.agentId, { ...a, orgId: ch.orgId })
        if (a.botAppId) botApps.add(a.botAppId)
        if (a.botUserId) {
          const bk = this.key(ch.orgId, ch.platform, a.botUserId)
          const agents = this.agentsByBotUser.get(bk) ?? new Set<string>()
          this.agentsByBotUser.set(bk, agents.add(a.agentId))
        }
        if (a.name !== undefined || a.displayName !== undefined)
          this.names.set(a.agentId, { name: a.name, displayName: a.displayName })
      }
      this.channels.set(this.key(ch.orgId, ch.platform, ch.channelId), byAgent)
      const ck = this.coordsKey(ch.orgId, ch.channelId)
      const sharing = this.byOrgChannel.get(ck)
      if (sharing) sharing.push(byAgent)
      else this.byOrgChannel.set(ck, [byAgent])
      if (botApps.size > 0) this.botAppsByChannel.set(`${ch.platform}:${ch.channelId}`, botApps)
    }
    // The flat directory is the authority when the CP sends one (it advertises
    // `agent-directory-org-scope-v1`), because it is the only list that includes
    // integration-less agents. FULL-REPLACE applies to it exactly like the
    // channel table: cleared above, rebuilt here, no diffing.
    const flat = snap.agents ?? []
    if (flat.length > 0) {
      for (const a of flat) this.byAgent.set(a.agentId, a)
      return
    }
    // OLD-CP FALLBACK: a CP that predates the flat list sends channel entries only.
    // Derive what we can from them — every channel entry carries its `orgId` and its
    // members are placements — so `admits()` keeps working for integration-backed
    // agents. Integration-less agents are simply absent from such a snapshot, and
    // `admits()` fails closed on them, which is that CP's existing behavior anyway.
    for (const ch of snap.channels) {
      for (const a of ch.agents)
        if (!this.byAgent.has(a.agentId)) this.byAgent.set(a.agentId, { ...a, orgId: ch.orgId })
    }
  }

  /** The org that owns `agentId` per the latest snapshot, or undefined when unknown. */
  orgForAgent(agentId: string): string | undefined {
    return this.byAgent.get(agentId)?.orgId
  }

  /** `agentId`'s org-scoped directory entry (placement + call policy), or undefined. */
  agent(agentId: string): CollabOrgAgent | undefined {
    return this.byAgent.get(agentId)
  }

  /**
   * THE agent-call authorization predicate: may `callerAgentId` discover and wake
   * `targetAgentId`? Channel membership plays no part — only the directional
   * call-policy pair, within one org. Fails CLOSED when either agent is unknown to
   * the snapshot (a missing/stale snapshot never grants access) or the orgs differ.
   *
   * NOTE this is the call policy (`callPolicy`/`outboundPolicy`, labelled "Agent
   * visibility" in the console), NOT `Agent.visibility`/`sharedWith` — the latter
   * governs HUMAN console access and must never affect the peer directory.
   */
  admits(callerAgentId: string, targetAgentId: string): boolean {
    const caller = this.byAgent.get(callerAgentId)
    const target = this.byAgent.get(targetAgentId)
    if (!caller || !target) return false
    if (caller.orgId !== target.orgId) return false
    // A caller always resolves itself, whatever its own allow-list: a listing shows it, and its self wakes need no edge.
    if (callerAgentId === targetAgentId) return true
    if (caller.outboundPolicy === 'selected' && !caller.allowedTargetAgentIds.includes(targetAgentId)) return false
    if (target.callPolicy === 'selected' && !target.allowedCallerAgentIds.includes(callerAgentId)) return false
    return true
  }

  /** A `callAgent` target as given: a known id passes, else the one callable same-org agent of that name (send-message-guide.md §3.3). */
  resolveAgentRef(callerAgentId: string, ref: string): AgentRefResolution {
    const caller = this.byAgent.get(callerAgentId)
    const id = ref.trim()
    // No caller entry means no snapshot to resolve against; the wake path fails that closed as before.
    if (!caller || this.byAgent.has(ref)) return { agentId: ref }
    if (this.byAgent.has(id)) return { agentId: id }
    const wanted = id.replace(/^@+/, '').toLowerCase()
    const callable = [...this.byAgent.values()].filter(
      (a) => a.orgId === caller.orgId && this.admits(callerAgentId, a.agentId)
    )
    const named = (field: 'name' | 'displayName') =>
      callable.filter((a) => a[field] !== undefined && a[field].trim().toLowerCase() === wanted)
    const bySlug = named('name')
    const matches = bySlug.length > 0 ? bySlug : named('displayName')
    if (matches.length === 1) return { agentId: matches[0]!.agentId }
    if (matches.length === 0) return { unknown: true }
    return { ambiguous: matches.map((a) => ({ agentId: a.agentId, name: a.name ?? a.displayName ?? a.agentId })) }
  }

  /** The placement of `agentId` in `(orgId,platform,channel)`, or undefined. */
  resolve(orgId: string, platform: string, channelId: string, agentId: string): CollabResolved | undefined {
    return this.channels.get(this.key(orgId, platform, channelId))?.get(agentId)
  }

  /** Coordinate integrity for every wake path (agent-collaboration-implementation.md §2.5): a known channel needs the caller in it, an unrecorded chat coordinate is refused unless a daemon minted it, and the rest key off the caller. */
  coordsDecision(orgId: string, platform: string, channelId: string, callerAgentId: string): CoordsVerdict {
    const sharing = this.byOrgChannel.get(this.coordsKey(orgId, channelId))
    let known = false
    for (const members of sharing ?? []) {
      if (members.size === 0) continue
      known = true
      if (members.has(callerAgentId)) return { verdict: 'asserted' }
    }
    if (known) return { verdict: 'reject' }
    const synthetic = { verdict: 'synthetic' as const, channel: a2aCoordChannel(callerAgentId) }
    if (this.originKindFor(platform) !== 'chat') return synthetic
    // A minted chat coordinate names no conversation, so it cannot alias one, and the child has nowhere to post.
    return isMintedChannel(channelId) ? { ...synthetic, headless: true } : { verdict: 'reject' }
  }

  /** Directory name of `agentId` from the latest snapshot (across any channel), or undefined. */
  nameOf(agentId: string): { name?: string; displayName?: string } | undefined {
    return this.names.get(agentId)
  }

  /**
   * The mention-address directory for ONE conversation
   * (send-message-routing-rework.md §8.5): every agent placed in `(orgId, platform,
   * channelId)` with the public inputs needed to render its exact `@mention` and to
   * resolve an inbound mention back to it.
   *
   * Conversation-scoped on purpose. The same slug can name different agents in
   * different channels, and a bot user id only identifies an agent relative to the
   * conversation's membership — so an org-wide list would resolve mentions to the
   * wrong agent, which for §2.1 routing means delivering to the wrong agent.
   */
  mentionDirectory(orgId: string, platform: string, channelId: string): AgentMentionIdentity[] {
    const members = this.channels.get(this.key(orgId, platform, channelId))
    if (!members) return []
    const identities = [...members.values()].map((a) => ({
      agentId: a.agentId,
      ...(a.botUserId !== undefined ? { botUserId: a.botUserId } : {}),
      ...(a.botUsername !== undefined ? { botUsername: a.botUsername } : {}),
      ...(a.name !== undefined ? { name: a.name } : {})
    }))
    const sharedIdentityKey = (identity: AgentMentionIdentity): string | undefined => {
      if (identity.botUserId) return identity.botUserId
      const handle = identity.botUsername?.trim().replace(/^@+/, '').toLowerCase()
      return handle || undefined
    }
    const counts = new Map<string, number>()
    for (const identity of identities) {
      const key = sharedIdentityKey(identity)
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    // Recompute instead of trusting the wire flag. This corrects an older CP that
    // derived `botShared` from the bot's shareable CAPACITY rather than from the
    // identities actually present in this conversation.
    return identities.map((identity) => {
      const key = sharedIdentityKey(identity)
      return {
        ...identity,
        ...(key && (counts.get(key) ?? 0) > 1 ? { botShared: true } : {})
      }
    })
  }

  /** The exact address for `agentId` in this conversation, or undefined when it has
   *  none there (no platform bot identity, or a shared bot with no slug to disambiguate it). */
  mentionAddress(orgId: string, platform: string, channelId: string, agentId: string): string | undefined {
    const identity = this.mentionDirectory(orgId, platform, channelId).find((agent) => agent.agentId === agentId)
    if (!identity) return undefined
    return mentionAddressFor(platform, identity)
  }

  /** The agents whose bot is this platform user anywhere in the org; empty for a person or an unplaced bot. */
  agentsForBotUser(orgId: string, platform: string, botUserId: string): string[] {
    return [...(this.agentsByBotUser.get(this.key(orgId, platform, botUserId)) ?? [])]
  }

  /** True when an inbound app backs another AgentConnect agent in this channel.
   *  This is a suppression hint only; it never grants authorization. */
  isAgentBotApp(platform: string, channelId: string, appId: string): boolean {
    return this.botAppsByChannel.get(`${platform}:${channelId}`)?.has(appId) ?? false
  }
}
