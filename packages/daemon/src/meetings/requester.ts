// Who may send the notetaker into a meeting (google-meeting-service.md §3.2): only members of the organization, checked at the tool call.
import { NOBODY, type ReadAsker, type TurnAskers } from '../assistant/place-access.js'

export const JOIN_NEEDS_PERSON =
  'joinMeeting needs a person who asked for it, and no one is behind this turn; a meeting is joined only at a person’s request.'

/** The one sentence the agent passes on; it says "confirmed" because an unanswered lookup refuses too. */
export const JOIN_MEMBERS_ONLY =
  'Only a member of the organization can send the notetaker into a meeting, and not everyone behind this request could be confirmed as one; a member can send it from the console, or link their chat account there where that is offered.'

export interface JoinRequesterDeps<C> {
  /** Everyone the session's live turn speaks for. */
  askers(ctx: C): Promise<TurnAskers>
  /** Whether the product counts this person in the agent's organization. */
  isMember(agentId: string, asker: ReadAsker): Promise<boolean>
}

/** The turn's first person, once every person behind the turn is a member; a turn no person is wholly behind, or an unanswered lookup, is refused. */
export async function memberRequester<C extends { agentId: string }>(
  ctx: C,
  deps: JoinRequesterDeps<C>
): Promise<ReadAsker> {
  const askers = await deps.askers(ctx).catch(() => NOBODY)
  const requester = askers.people[0]
  if (!requester) throw new Error(JOIN_NEEDS_PERSON)
  if (askers.nobody) throw new Error(JOIN_MEMBERS_ONLY)
  for (const asker of askers.people)
    if (!(await deps.isMember(ctx.agentId, asker).catch(() => false))) throw new Error(JOIN_MEMBERS_ONLY)
  return requester
}
