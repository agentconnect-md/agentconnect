// What the daemon records about a transcript message so a witness can be proven later (organization-handbook.md §6.2).
import { createHash } from 'node:crypto'
import type { NormalizedMessage } from './normalized.js'

/** Who posted a transcript message; `unknown` is every row the daemon cannot prove. */
export type AuthorClass = 'person' | 'agent' | 'integration' | 'unknown'

/** The audience of a message's place when it was ingested; only `members` can hold a witness (§6.4), and `external` holds no evidence. */
export type MessageAudience = 'members' | 'private' | 'external' | 'unconfirmed'

/** What an ingestion writes beside a transcript row: absent fields read back as unknown. */
export interface MessageProvenance {
  /** Opaque, stable reference derived from the platform's own identity for the message; never from its text. */
  ref: string
  authorClass?: Exclude<AuthorClass, 'unknown'>
  audience?: MessageAudience
}

const AUTHOR_CLASSES: readonly string[] = ['person', 'agent', 'integration']
const AUDIENCES: readonly string[] = ['members', 'private', 'external', 'unconfirmed']
const REFERENCE_RE = /^mr1_[A-Za-z0-9_-]{22}$/

/** A stored author class as read back: anything but a known value is `unknown`. */
export function readAuthorClass(stored: unknown): AuthorClass {
  return typeof stored === 'string' && AUTHOR_CLASSES.includes(stored) ? (stored as AuthorClass) : 'unknown'
}

/** A stored audience as read back, or undefined when none was recorded. */
export function readAudience(stored: unknown): MessageAudience | undefined {
  return typeof stored === 'string' && AUDIENCES.includes(stored) ? (stored as MessageAudience) : undefined
}

/** Whether a string has the shape of a reference this daemon mints. */
export function isMessageReference(value: unknown): value is string {
  return typeof value === 'string' && REFERENCE_RE.test(value)
}

/** One platform message's reference: the same for every agent and every delivery of it. `scope` is given only where ids are unique within one bot. */
export function messageReference(id: { platform: string; channel: string; messageId: string; scope?: string }): string {
  const hash = createHash('sha256')
  for (const part of ['message-ref-v1', id.platform, id.channel, id.messageId, id.scope ?? ''])
    hash.update(`${part.length}:${part}`)
  return `mr1_${hash.digest('base64url').slice(0, 22)}`
}

/** A message's reference from its row identity: its canonical post id where it has one, else the id its row dedups on. */
export function messageReferenceOf(
  msg: Pick<NormalizedMessage, 'platform' | 'channel' | 'transcriptPostId' | 'isDm' | 'transportScope'>,
  ts: string
): string {
  return messageReference({
    platform: msg.platform,
    channel: msg.channel,
    messageId: msg.transcriptPostId ?? ts,
    // A direct conversation's ids repeat across bots, so its reference stays inside the bot that holds it.
    ...(msg.isDm && msg.transportScope ? { scope: msg.transportScope } : {})
  })
}

/** Who posted a message, from what its platform module said and what the daemon verified; nothing proven reads `unknown`. */
export function classifyAuthor(
  msg: Pick<NormalizedMessage, 'source' | 'sender'>,
  verified: { agent: boolean }
): AuthorClass {
  if (msg.source === 'agent' || verified.agent) return 'agent'
  // A hook's, a schedule's or the daemon's own delivery has no person typing it.
  if (msg.source !== 'user') return 'integration'
  if (msg.sender.isBot || msg.sender.authoredBy === 'integration') return 'integration'
  return msg.sender.authoredBy === 'person' && msg.sender.id ? 'person' : 'unknown'
}

/** A place's audience as a witness reads it, from the layer rule's answer; a session that is no conversation confirms nothing. */
export function messageAudience(
  answer: { layer: 'shared' | 'person' | 'place'; external: boolean } | undefined,
  conversation: boolean
): MessageAudience {
  if (!conversation || !answer) return 'unconfirmed'
  if (answer.external) return 'external'
  if (answer.layer === 'shared') return 'members'
  return answer.layer === 'person' ? 'private' : 'unconfirmed'
}

/** The provenance a transcript row takes from its message. */
export function provenanceOf(
  msg: Pick<
    NormalizedMessage,
    'platform' | 'channel' | 'transcriptPostId' | 'isDm' | 'transportScope' | 'source' | 'sender'
  >,
  ts: string,
  verified: { agent: boolean; audience?: MessageAudience }
): MessageProvenance {
  const authorClass = classifyAuthor(msg, verified)
  return {
    ref: messageReferenceOf(msg, ts),
    ...(authorClass !== 'unknown' ? { authorClass } : {}),
    ...(verified.audience ? { audience: verified.audience } : {})
  }
}

/** What a person's message can be evidence as (§6.3, §7): a witness, or that person's own private share. */
export type EvidenceSupport = 'witness' | 'private-share'

/** What a row's metadata says about one message; a row read with nothing proven is `unknown` with no audience. */
export interface MessageStanding {
  ref?: string | null
  authorClass: AuthorClass
  audience?: MessageAudience | null
}

/** Whether a message can be cited at all: one a person posted, in any place, that has a reference. */
export function isCitable(row: MessageStanding): boolean {
  return isMessageReference(row.ref) && row.authorClass === 'person'
}

/** The class a message supports: a witness in a confirmed members-only public channel (§6.4), a private share in a private or unconfirmed place, nothing with outsiders or no recorded audience. */
export function evidenceSupport(row: MessageStanding): EvidenceSupport | undefined {
  if (!isCitable(row)) return undefined
  if (row.audience === 'members') return 'witness'
  return row.audience === 'private' || row.audience === 'unconfirmed' ? 'private-share' : undefined
}

/** How long a place's resolved audience is reused before its platform is asked again. */
export const MESSAGE_AUDIENCE_TTL_MS = 60_000
const MAX_AUDIENCE_ENTRIES = 1024

/** A conversation's audience for message ingestion: asked at most once per place per TTL, so a busy channel costs one lookup. */
export class MessageAudiences<Place> {
  private readonly kept = new Map<string, { at: number; audience: MessageAudience | undefined }>()
  private readonly asking = new Map<string, Promise<MessageAudience | undefined>>()

  constructor(
    private readonly deps: {
      key(place: Place): string
      /** The place's audience now; a rejection leaves the message without one. */
      resolve(place: Place): Promise<MessageAudience>
      now(): number
    }
  ) {}

  /** The audience resolved within the TTL, with no lookup. */
  recent(place: Place): MessageAudience | undefined {
    const hit = this.kept.get(this.deps.key(place))
    return hit && this.deps.now() - hit.at < MESSAGE_AUDIENCE_TTL_MS ? hit.audience : undefined
  }

  /** The audience, asking the platform when the TTL lapsed; undefined when it could not be told. */
  async resolve(place: Place): Promise<MessageAudience | undefined> {
    const key = this.deps.key(place)
    const hit = this.kept.get(key)
    if (hit && this.deps.now() - hit.at < MESSAGE_AUDIENCE_TTL_MS) return hit.audience
    const pending = this.asking.get(key)
    if (pending) return await pending
    const asked = this.deps
      .resolve(place)
      .catch(() => undefined)
      .then((audience) => {
        // A failed lookup is kept too, so a platform that is down is not asked once per message.
        this.kept.delete(key)
        this.kept.set(key, { at: this.deps.now(), audience })
        if (this.kept.size > MAX_AUDIENCE_ENTRIES) {
          const oldest = this.kept.keys().next().value
          if (oldest !== undefined) this.kept.delete(oldest)
        }
        return audience
      })
      .finally(() => this.asking.delete(key))
    this.asking.set(key, asked)
    return await asked
  }
}
