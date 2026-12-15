import type { Logger } from '../log.js'
import { knownTimeZone, TIME_ZONE_LOOKUP_WAIT_MS, within } from './time-zone.js'

/**
 * The channel/user read helpers both the Discord and Telegram connections expose
 * (their MCP MessageGateway backing methods). The resolver needs the channel name +
 * whether it's a 1:1 IM/DM, and the triggering user's profile to label a DM that has
 * no name of its own.
 */
export interface ChannelInfoSource {
  /** A person's id here is unique only inside the bot's own organization, so what is learned about a person is kept per bot. */
  readonly personIdsPerOrganization?: boolean
  getChannelInfo(channel: string): Promise<{
    id: string
    name?: string
    /** The name is a stand-in the source expects to better: it is saved, and asked again as soon as a failed lookup is. */
    provisional?: boolean
    isIm?: boolean
    isPrivate?: boolean
    /** Enclosing channel id when `channel` is itself a thread (Discord). */
    parentId?: string
    /** Enclosing channel name when `channel` is itself a thread (Discord). */
    parentName?: string
    /** Enclosing space the conversation lives in — the Discord guild id. */
    spaceId?: string
    /** That space's display name (the Discord server name). */
    spaceName?: string
  }>
  getUserProfile(user: string): Promise<{
    id: string
    name?: string
    realName?: string
    isBot?: boolean
    avatarUrl?: string
    timeZone?: string
    /** The name is the organization's remark for the person, not the platform's. */
    remarked?: boolean
  }>
}

/**
 * Resolves a channel id to a human display name off the inbound-message path for the
 * platforms whose normalized messages don't already carry one (Discord channel/thread
 * ids, Telegram chat ids) and caches the result into the LocalStore `display_names`
 * table, so session read-back (`session/list` / `session/history`) can label the
 * channel without a live platform call at read time. The Slack analog is
 * SlackNameResolver — Slack instead learns names in bulk from its channel-membership
 * snapshot (daemon.refreshChannels), which Discord/Telegram have no cheap equivalent of.
 *
 * Design constraints (same as SlackNameResolver):
 *  - Fire-and-forget: never on the dispatch hot path, never throws into it.
 *  - Rate-friendly: an in-memory attempt cache means each id hits the platform API at
 *    most once per TTL (short after a failure, long after success), whatever the volume.
 *  - Names persist in SQLite, so a restart keeps stale-but-useful names while the cache
 *    warms back up (rename lag is bounded by OK_TTL_MS).
 *
 * A group/channel title is saved bare (the console prefixes "#"); an IM/DM is saved
 * "@name" so the console renders it as a DM — matching the Slack convention.
 */
const OK_TTL_MS = 6 * 60 * 60 * 1000 // re-check successful lookups (renames) every 6h
const FAIL_TTL_MS = 10 * 60 * 1000 // retry failed lookups (rate limit / outage) after 10min
const MAX_TRACKED_IDS = 5000 // attempt-cache cap (oldest-evicted)

/** Where a conversation sits — reported alongside its name so the daemon can fold a
 *  thread onto the enclosing channel it belongs to (see discord/channels.ts), and so
 *  a reported channel can name the space (Discord guild) that encloses it. */
export interface ResolvedChannelScope {
  parentId?: string
  spaceId?: string
  /** The conversation is a 1:1 DM. Session history can't tell a DM from a group, so
   *  without this observed discovery offers a DM as a configurable channel row. */
  isIm?: boolean
  /** The platform reports the conversation private; absent when it cannot tell. */
  isPrivate?: boolean
}

export interface ChannelNameResolverOpts {
  /** Sink for the conversation's scope, saved next to its display name. */
  saveScope?: (id: string, scope: ResolvedChannelScope) => void | Promise<void>
  /** Public provider-hosted user avatar cache sink. */
  saveAvatar?: (source: ChannelInfoSource, id: string, avatarUrl: string) => void | Promise<void>
  /** The bot a source is, which keys what a source with per-organization person ids learns; undefined when it cannot be told. */
  transportScope?: (source: ChannelInfoSource) => string | undefined
  /** Whether the organization set a remark for a person on a source, which a name the message carries never replaces. */
  remarked?: (source: ChannelInfoSource, id: string) => boolean
  log?: Logger
  now?: () => number
}

/** A remark is one organization's, so it is kept only where names are kept per bot, never in the names every bot reads. */
function keepable(profile: { remarked?: boolean }, scope: string | undefined): boolean {
  return !profile.remarked || scope !== undefined
}

/** The scope a source's names and attempts are kept under: none where ids are unique across organizations, null when its bot cannot be told. */
type NameScope = string | undefined | null

/** An attempt-cache key: the bare id, or the id within one bot's scope, which holds no space. */
function attemptKey(scope: string | undefined, id: string): string {
  return scope ? `${scope} ${id}` : id
}

export class ChannelNameResolver {
  /** Attempt key → epoch ms until which we won't re-attempt a lookup. */
  private nextAttemptAt = new Map<string, number>()
  /** Inline names use a separate TTL namespace because a channel and user may share an id. */
  private observedNameNextSaveAt = new Map<string, number>()
  /** User id → the zone their profile names, null when it names none; learned by the lookup a message starts. */
  private readonly zones = new Map<string, string | null>()
  /** User lookups in flight, so a turn can wait for the one its message started. */
  private readonly userLookups = new Map<string, Promise<void>>()
  private saveScope?: (id: string, scope: ResolvedChannelScope) => void | Promise<void>
  private saveAvatar?: (source: ChannelInfoSource, id: string, avatarUrl: string) => void | Promise<void>
  private transportScope?: (source: ChannelInfoSource) => string | undefined
  private log?: Logger
  private remarked?: (source: ChannelInfoSource, id: string) => boolean
  private now: () => number

  constructor(
    private save: (id: string, name: string, transportScope?: string) => void | Promise<void>,
    opts: ChannelNameResolverOpts = {}
  ) {
    this.saveScope = opts.saveScope
    this.saveAvatar = opts.saveAvatar
    this.transportScope = opts.transportScope
    this.log = opts.log
    this.remarked = opts.remarked
    this.now = opts.now ?? Date.now
  }

  /** Kick off (cached) resolution for one channel id; `triggeredBy`, who opened the session, only labels a DM with no name of its own. */
  noteChannel(src: ChannelInfoSource, channel: string, triggeredBy?: string): void {
    const scope = this.scopeOf(src)
    if (scope !== null) void this.resolveChannel(src, scope, channel, triggeredBy)
  }

  /** Kick off (cached) resolution for an inbound message's channel, its human sender and everyone they mentioned; bot senders are skipped. */
  noteMessage(
    src: ChannelInfoSource,
    msg: { channel: string; sender: { id: string; isBot: boolean; name?: string }; mentionedUserIds?: string[] }
  ): void {
    const scope = this.scopeOf(src)
    if (scope === null) return
    void this.resolveChannel(src, scope, msg.channel, msg.sender.id)
    if (!msg.sender.isBot) {
      if (msg.sender.name && !this.remarked?.(src, msg.sender.id)) {
        if (this.claim(attemptKey(scope, msg.sender.id), this.observedNameNextSaveAt))
          this.persist(this.save(msg.sender.id, msg.sender.name, scope))
      } else {
        void this.resolveUser(src, scope, msg.sender.id)
      }
    }
    for (const id of msg.mentionedUserIds ?? []) void this.resolveUser(src, scope, id)
  }

  /** Lets the next note ask a source about an id at once, for a source whose answers changed. */
  forget(src: ChannelInfoSource, id: string): void {
    const scope = this.scopeOf(src)
    if (scope === null) return
    this.nextAttemptAt.delete(attemptKey(scope, id))
    this.observedNameNextSaveAt.delete(attemptKey(scope, id))
  }

  /** Kick off (cached) resolution for one person, such as one whose remark changed. */
  notePerson(src: ChannelInfoSource, user: string): void {
    const scope = this.scopeOf(src)
    if (scope !== null) void this.resolveUser(src, scope, user)
  }

  /** The zone a person's profile on a source named, waiting at most `waitMs` for the lookup their message started; never starts one. */
  async timeZoneOf(
    src: ChannelInfoSource,
    user: string,
    waitMs = TIME_ZONE_LOOKUP_WAIT_MS
  ): Promise<string | undefined> {
    const scope = this.scopeOf(src)
    if (scope === null) return undefined
    const key = attemptKey(scope, user)
    const lookup = this.userLookups.get(key)
    if (!this.zones.has(key) && lookup) await within(lookup, waitMs)
    return this.zones.get(key) ?? undefined
  }

  private scopeOf(src: ChannelInfoSource): NameScope {
    if (!src.personIdsPerOrganization) return undefined
    return this.transportScope?.(src) ?? null
  }

  /** A cache sink may write asynchronously; a failed name cache write never fails a lookup. */
  private persist(write: void | Promise<void>): void {
    void Promise.resolve(write).catch((err: unknown) => {
      this.log?.debug(`name cache write failed: ${(err as Error).message}`)
    })
  }

  private claim(key: string, attempts = this.nextAttemptAt): boolean {
    const at = attempts.get(key)
    if (at !== undefined && this.now() < at) return false
    // Marked before the call so concurrent messages share it; re-inserting keeps the map's order LRU-ish.
    attempts.delete(key)
    attempts.set(key, this.now() + OK_TTL_MS)
    // Evict the oldest entries, never all at once, which would re-resolve everything in a burst.
    for (const key of attempts.keys()) {
      if (attempts.size <= MAX_TRACKED_IDS) break
      attempts.delete(key)
      this.zones.delete(key)
    }
    return true
  }

  private async resolveChannel(
    src: ChannelInfoSource,
    scope: string | undefined,
    channel: string,
    triggeredBy?: string
  ): Promise<void> {
    const key = attemptKey(scope, channel)
    if (!this.claim(key)) return
    try {
      const info = await src.getChannelInfo(channel)
      if (info.provisional) this.nextAttemptAt.set(key, this.now() + FAIL_TTL_MS)
      // Where the conversation sits and whether it is private, saved before the name so a nameless lookup still contributes them.
      if (info.parentId || info.spaceId || info.isIm !== undefined || info.isPrivate !== undefined)
        this.persist(
          this.saveScope?.(channel, {
            ...(info.parentId ? { parentId: info.parentId } : {}),
            ...(info.spaceId ? { spaceId: info.spaceId } : {}),
            ...(info.isIm === undefined ? {} : { isIm: info.isIm }),
            ...(info.isPrivate === undefined ? {} : { isPrivate: info.isPrivate })
          })
        )
      // The enclosing channel is a reportable conversation of its own (channel discovery
      // labels the folded row from it) — cache its name, and the space both of them sit
      // in, under THEIR ids too.
      if (info.parentId && info.parentName) this.persist(this.save(info.parentId, info.parentName))
      if (info.parentId && info.spaceId) this.persist(this.saveScope?.(info.parentId, { spaceId: info.spaceId }))
      // The space's own name lands in the same id → name cache (a guild snowflake never
      // collides with a channel or user id), so a reported channel can be labelled with
      // the server it belongs to without a second live lookup.
      if (info.spaceId && info.spaceName) this.persist(this.save(info.spaceId, info.spaceName))
      // A group is saved bare, a DM as "@name" and, being a person's label, in the source's scope; a legacy thread id reads as its channel.
      const name = info.parentName ?? info.name
      if (name) {
        this.persist(info.isIm ? this.save(channel, `@${name}`, scope) : this.save(channel, name))
        return
      }
      // A DM with no name of its own reads as the person who opened it; a nameless profile only caches the attempt.
      if (info.isIm && triggeredBy) {
        const p = await src.getUserProfile(triggeredBy)
        const name = p.realName || p.name
        if (name && keepable(p, scope)) this.persist(this.save(channel, `@${name}`, scope))
        if (p.avatarUrl) this.persist(this.saveAvatar?.(src, triggeredBy, p.avatarUrl))
      }
    } catch (err) {
      this.nextAttemptAt.set(key, this.now() + FAIL_TTL_MS)
      this.log?.debug(`name lookup failed for channel ${channel}: ${(err as Error).message}`)
    }
  }

  /** One profile lookup per user per TTL, shared while in flight; a nameless profile is cached as an attempt too. */
  private resolveUser(src: ChannelInfoSource, scope: string | undefined, user: string): Promise<void> {
    const key = attemptKey(scope, user)
    if (!this.claim(key)) return this.userLookups.get(key) ?? Promise.resolve()
    const lookup = this.lookUpUser(src, scope, user, key).finally(() => this.userLookups.delete(key))
    this.userLookups.set(key, lookup)
    return lookup
  }

  private async lookUpUser(
    src: ChannelInfoSource,
    scope: string | undefined,
    user: string,
    key: string
  ): Promise<void> {
    try {
      const p = await src.getUserProfile(user)
      const name = p.realName || p.name
      if (name && keepable(p, scope)) this.persist(this.save(user, name, scope))
      if (p.avatarUrl) this.persist(this.saveAvatar?.(src, user, p.avatarUrl))
      this.zones.set(key, knownTimeZone(p.timeZone) ?? null)
    } catch (err) {
      this.nextAttemptAt.set(key, this.now() + FAIL_TTL_MS)
      this.log?.debug(`name lookup failed for user ${user}: ${(err as Error).message}`)
    }
  }
}
