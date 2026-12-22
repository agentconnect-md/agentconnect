// The daemon-side witness check (organization-handbook.md §6.2): what a cited message supports is proven from held metadata, or it supports nothing.
import type { OutsidersNow, PersonStandingNow } from '../handbook/outsiders.js'
import type { TranscriptSessionScope } from '../store/local-store.js'
import {
  evidenceSupport,
  isMessageReference,
  type AuthorClass,
  type EvidenceSupport,
  type MessageAudience
} from './provenance.js'

/** One message a Dream item or a turn rests on: the agent's own session by its outward id, and the message's reference. */
export interface WitnessCitation {
  agentId: string
  sessionId: string
  ref: string
}

/** Why a cited message supports nothing; the first check that fails names it. */
export type WitnessRefusal =
  | 'malformed'
  | 'unknown-session'
  | 'no-conversation'
  | 'unknown-message'
  | 'author'
  | 'author-outside'
  | 'author-unconfirmed'
  | 'audience'
  | 'audience-unconfirmed'

/** What is known of a place now: it holds people from outside, it does not, or `unknown` when the platform could not say. */
export type PlaceStandingNow = 'external' | 'internal' | 'unknown'

/** How long the place's current standing is waited for before it reads `unknown`. */
export const PLACE_STANDING_TIMEOUT_MS = 10_000

/** What the daemon holds about a cited message; `witness` is true only when every check passed. */
export interface WitnessVerdict {
  witness: boolean
  /** The evidence class the message supports (§7): absent when it supports nothing, and then `refusal` says why. */
  supports?: EvidenceSupport
  refusal?: WitnessRefusal
  /** The session the message was found in, by its outward id. */
  sessionId?: string
  /** The message's reference, the one value about it that may leave the daemon. */
  reference?: string
  authorClass: AuthorClass
  audience?: MessageAudience
}

/** The session a citation names, as its row records it. */
export interface CitedSession {
  key: string
  platform: string
  channel: string
  thread: string
  transportScope?: string | null
}

export interface WitnessVerifierDeps {
  /** The agent's own session with this outward id; undefined for another agent's or none. */
  session(agentId: string, sessionId: string): Promise<CitedSession | undefined>
  /** The transcript channel a session's rows are kept under. */
  transcriptChannel(session: CitedSession): string
  /** The one message a reference names inside a session's own transcript scope. */
  message(
    scope: TranscriptSessionScope,
    ref: string
  ): Promise<{ sender: string; ref: string; authorClass: AuthorClass; audience?: MessageAudience } | undefined>
  /** Whether sessions on this platform are conversations at all: never a code host's or a hook's. */
  conversation(platform: string): boolean
  /** The session's place as known now, whatever its rows recorded: what the daemon has detected, then the platform's word on a share. */
  placeNow(agentId: string, session: CitedSession): Promise<PlaceStandingNow>
  /** Whether the message's author is a guest or from outside now, where the platform tells; `member` where no platform has guests to tell. */
  authorNow(agentId: string, session: CitedSession, sender: string): Promise<PersonStandingNow>
  /** Whether the place holds a guest or an outside person now, whenever they joined; asked only before a witness is answered. */
  outsidersNow(agentId: string, session: CitedSession): Promise<OutsidersNow>
  /** Overrides how long each of those answers is waited for. */
  placeNowTimeoutMs?: number
  /** Whether an id names an agent this daemon knows, whatever a row recorded. */
  agent(id: string): boolean
}

const refused = (refusal: WitnessRefusal, held: Partial<WitnessVerdict> = {}): WitnessVerdict => ({
  authorClass: 'unknown',
  ...held,
  witness: false,
  refusal
})

export class WitnessVerifier {
  constructor(private readonly deps: WitnessVerifierDeps) {}

  /** Check one citation; a lookup that throws is a refusal, never a pass. */
  async verify(citation: WitnessCitation): Promise<WitnessVerdict> {
    if (!citation.agentId || !citation.sessionId || !isMessageReference(citation.ref)) return refused('malformed')
    try {
      const session = await this.deps.session(citation.agentId, citation.sessionId)
      if (!session) return refused('unknown-session')
      const held = { sessionId: citation.sessionId }
      if (!this.deps.conversation(session.platform)) return refused('no-conversation', held)
      const message = await this.deps.message(
        {
          transcriptChannel: this.deps.transcriptChannel(session),
          coordinate: session.thread,
          sessionKey: session.key,
          agentId: citation.agentId
        },
        citation.ref
      )
      if (!message) return refused('unknown-message', held)
      // An agent this daemon knows is an agent even on a row that recorded nothing.
      const authorClass = this.deps.agent(message.sender) ? 'agent' : message.authorClass
      const found = {
        ...held,
        reference: message.ref,
        authorClass,
        ...(message.audience ? { audience: message.audience } : {})
      }
      if (authorClass !== 'person') return refused('author', found)
      const supports = evidenceSupport({ ref: message.ref, authorClass, audience: message.audience })
      if (!supports) return refused('audience', found)
      // A guest's or an outside person's own message is never evidence, wherever it was said; one the platform cannot vouch for proves nothing.
      const author = await this.now(this.deps.authorNow(citation.agentId, session, message.sender))
      if (author === 'outside')
        return refused('author-outside', message.audience === 'private' ? found : { ...found, audience: 'external' })
      if (author !== 'member') return refused('author-unconfirmed', found)
      // A row records what was known when it was written; outside sharing found since wins, so a stale answer never proves a witness.
      const now = await this.now(this.deps.placeNow(citation.agentId, session))
      if (now === 'external') return refused('audience', { ...found, audience: 'external' })
      // A wrong witness reaches the whole organization and a refused one can be observed again, so an audience nobody could confirm now proves nothing.
      if (now !== 'internal') return refused('audience-unconfirmed', found)
      // A witness speaks for a members-only channel, so its members are asked about too: a guest who joined before this daemon connected was never reported.
      if (supports === 'witness') {
        const outsiders = await this.now(this.deps.outsidersNow(citation.agentId, session))
        if (outsiders === 'present') return refused('audience', { ...found, audience: 'external' })
        if (outsiders !== 'none') return refused('audience-unconfirmed', found)
      }
      // A private share is evidence of its own class, never a witness.
      return { ...found, witness: supports === 'witness', supports }
    } catch {
      return refused('unknown-message')
    }
  }

  /** One answer about now; a lookup that throws or outlasts its wait reads `unknown`. */
  private async now<T extends string>(answer: Promise<T>): Promise<T | 'unknown'> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<'unknown'>((resolve) => {
      timer = setTimeout(() => resolve('unknown'), this.deps.placeNowTimeoutMs ?? PLACE_STANDING_TIMEOUT_MS)
    })
    try {
      return await Promise.race([answer, late])
    } catch {
      return 'unknown'
    } finally {
      clearTimeout(timer)
    }
  }
}
