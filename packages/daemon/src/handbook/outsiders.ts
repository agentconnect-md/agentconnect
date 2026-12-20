// Whether a place holds a guest or a person from outside now (organization-handbook.md §6.4): the platform's own member data, asked once per place per TTL.
import type { PlaceExternalReason } from '@agentconnect.md/protocol'
import { PLACE_SHARE_TTL_MS } from '../assistant/place-trust.js'

/** What a platform says of a place's members now: none is a guest or from outside, one is, or `unknown` when it could not say. */
export type OutsidersNow = 'none' | 'present' | 'unknown'

/** What a platform says of one person now: a full member, a guest or someone from outside, or `unknown` when it could not say. */
export type PersonStandingNow = 'member' | 'outside' | 'unknown'

/** How long a session's read or a statement waits for that answer before it reads `unknown`; the lookup runs on for the next asker. */
export const HANDBOOK_MEMBERS_WAIT_MS = 3_000

const MAX_ENTRIES = 512

export interface PlaceOutsidersDeps {
  /** The platform's answer for one conversation through a bot's live connection; undefined where none offers it. */
  place(integrationId: string): ((channel: string) => Promise<PlaceExternalReason | null>) | undefined
  /** The platform's answer for one person; undefined where no live connection offers it. */
  person(integrationId: string): ((user: string) => Promise<PlaceExternalReason | null>) | undefined
  /** A guest or an outside person was found in a conversation; never called for a 1:1 DM, which trusts its person. */
  found(integrationId: string, channel: string, reason: PlaceExternalReason): void
  now(): number
}

interface Answer {
  at: number
  reason: Promise<PlaceExternalReason | null | undefined>
}

/** One platform lookup per place per TTL, shared by every reader; a failed or missing lookup reads `unknown` for the same TTL. */
export class PlaceOutsiders {
  private readonly places = new Map<string, Answer>()

  constructor(private readonly deps: PlaceOutsidersDeps) {}

  /** Whether a conversation that is not a 1:1 DM holds a guest or an outside person; `waitMs` bounds this caller's wait, not the lookup. */
  async place(integrationId: string, channel: string, waitMs?: number): Promise<OutsidersNow> {
    const key = `${integrationId}\u001f${channel}`
    let answer = this.places.get(key)
    if (!answer || this.deps.now() - answer.at >= PLACE_SHARE_TTL_MS) {
      const lookup = this.deps.place(integrationId)
      const reason = lookup ? lookup(channel).catch(() => undefined) : Promise.resolve(undefined)
      answer = { at: this.deps.now(), reason }
      this.places.delete(key)
      this.places.set(key, answer)
      const oldest = this.places.size > MAX_ENTRIES ? this.places.keys().next().value : undefined
      if (oldest !== undefined) this.places.delete(oldest)
      // Registered before any caller awaits, so a guest found is the detection a join makes even when every caller stopped waiting.
      void reason.then((found) => found && this.deps.found(integrationId, channel, found))
    }
    const reason = await late(answer.reason, waitMs)
    return reason === undefined ? 'unknown' : reason === null ? 'none' : 'present'
  }

  /** Whether one person is a guest or from outside; the connection's own per-person cache bounds the calls. A guest found marks `channel` unless it is a 1:1 DM. */
  async person(
    integrationId: string,
    user: string,
    at: { channel: string; direct: boolean },
    waitMs?: number
  ): Promise<PersonStandingNow> {
    const lookup = this.deps.person(integrationId)
    if (!lookup) return 'unknown'
    const asked = lookup(user).catch(() => undefined)
    if (!at.direct) void asked.then((found) => found && this.deps.found(integrationId, at.channel, found))
    const reason = await late(asked, waitMs)
    return reason === undefined ? 'unknown' : reason === null ? 'member' : 'outside'
  }
}

/** The answer, or undefined once `waitMs` passed; the lookup itself runs on. */
async function late<T>(answer: Promise<T>, waitMs: number | undefined): Promise<T | undefined> {
  if (waitMs === undefined) return await answer
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs)
  })
  try {
    return await Promise.race([answer, timeout])
  } finally {
    clearTimeout(timer)
  }
}
