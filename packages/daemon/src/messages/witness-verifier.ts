// The daemon-side witness check (organization-handbook.md §6.2): a citation is proven from held metadata or it is no witness.
import type { TranscriptSessionScope } from '../store/local-store.js'
import { isMessageReference, isWitness, type AuthorClass, type MessageAudience } from './provenance.js'

/** One message a Dream item or a turn rests on: the agent's own session by its outward id, and the message's reference. */
export interface WitnessCitation {
  agentId: string
  sessionId: string
  ref: string
}

/** Why a citation is no witness; the first check that fails names it. */
export type WitnessRefusal =
  'malformed' | 'unknown-session' | 'no-conversation' | 'unknown-message' | 'author' | 'audience'

/** What the daemon holds about a cited message; `witness` is true only when every check passed. */
export interface WitnessVerdict {
  witness: boolean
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
      if (!isWitness({ ref: message.ref, authorClass, audience: message.audience })) return refused('audience', found)
      return { ...found, witness: true }
    } catch {
      return refused('unknown-message')
    }
  }
}
