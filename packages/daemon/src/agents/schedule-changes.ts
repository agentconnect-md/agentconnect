// Changing the agent's scheduled tasks from chat is a settings change ("What people can do in chat", capability-requests.md §4.13).
import type { ChatActions, ChatCallerRole, ReadAccessAsker } from '@agentconnect.md/protocol'
import type { InteractionActor } from '../platforms/contract.js'
import { webchatRoleChangesSettings } from '../webchat/caller-role.js'
import {
  CHAT_LINK_HINT,
  chatSettingsAllowed,
  settingsChangeVerdict,
  type ChatActorVerdict,
  type ChatSurface
} from './chat-actions.js'

/** A person whose own message the turn answers: a console author with their verified role, or a chat member on one of the agent's bots. */
export type SchedulePerson =
  | { kind: 'console'; userId: string; callerRole?: ChatCallerRole }
  | { kind: 'member'; integrationId: string; actor: InteractionActor }

export interface ScheduleChangeHost {
  readonly agent: { readonly chatActions?: ChatActions } | undefined
  /** Whether the turn's conversation on this bot takes settings changes. */
  surface(integrationId: string): ChatSurface
  /** Who this member is, as a runtime settings change from chat judges them. */
  actor(integrationId: string, actor: InteractionActor): Promise<ChatActorVerdict>
  /** Whether this bot's platform syncs permissions with the console, so the Control Plane can tell who the member is. */
  editorsOnly(integrationId: string): boolean
  /** The id the Control Plane matches this member to a console account by. */
  memberKey(integrationId: string, actor: InteractionActor): string | undefined
}

/** Why a change was refused: the level, no person behind the turn, a closed conversation, a webchat participant, or who the member is. */
export type ScheduleRefusal = 'level' | 'nobody' | 'closed' | 'participant' | Exclude<ChatActorVerdict, 'allowed'>

/** Every person behind the turn must be allowed; the Control Plane is told those it can identify, to check an existing task's console edit right. */
export async function judgeScheduleChange(
  people: readonly SchedulePerson[],
  host: ScheduleChangeHost
): Promise<{ refused: ScheduleRefusal } | { editedBy: ReadAccessAsker[] }> {
  if (!chatSettingsAllowed(host.agent)) return { refused: 'level' }
  if (people.length === 0) return { refused: 'nobody' }
  const editedBy = new Map<string, ReadAccessAsker>()
  for (const person of people) {
    if (person.kind === 'console') {
      // A console message with no verified role (a page's, a coordinator's move) is judged as a participant's.
      if (!webchatRoleChangesSettings(person.callerRole ?? 'participant')) return { refused: 'participant' }
      editedBy.set(`console\u001f${person.userId}`, { consoleUserId: person.userId })
      continue
    }
    const { integrationId, actor } = person
    const verdict = await settingsChangeVerdict(
      host.agent,
      host.surface(integrationId),
      async () => await host.actor(integrationId, actor)
    )
    if (verdict !== 'allowed') return { refused: verdict }
    if (!host.editorsOnly(integrationId)) continue
    const memberId = host.memberKey(integrationId, actor)
    if (!memberId) return { refused: 'unavailable' }
    editedBy.set(`${integrationId}\u001f${memberId}`, { integrationId, memberId })
  }
  return { editedBy: [...editedBy.values()] }
}

const REFUSALS: Record<ScheduleRefusal, string> = {
  level: "This agent's scheduled tasks are not changed from chat. Someone who can edit them changes them",
  nobody:
    'Scheduled tasks change only at a person’s own request in chat, and no person’s message is behind this turn. They can be changed',
  closed: "Scheduled tasks can't be changed from this conversation. Someone who can edit them changes them",
  participant:
    'Only an Agent editor or this conversation’s owner can change scheduled tasks from chat. They can change them',
  'not-editor': 'Only an Agent editor can change scheduled tasks from chat. They can change them',
  unlinked: 'Only an Agent editor can change scheduled tasks from chat. They can change them',
  unavailable:
    "Who is asking can't be checked right now, so scheduled tasks can't be changed here. Try again in a moment, or change them"
}

/** What a refused saveSchedule or deleteSchedule says: who may change scheduled tasks, that the console's Schedules can, and how an unlinked member links. */
/** What a save that names an end is told toward a Control Plane that would drop it. */
export const SCHEDULE_END_NOT_STORED =
  'this Control Plane cannot give a scheduled task an end yet, so nothing was saved; tell them, and save it without `until` only if they accept that it runs until someone deletes it'

export function scheduleRefusalText(why: ScheduleRefusal, schedulesUrl: string): string {
  const text = `${REFUSALS[why]} in the console under Schedules: ${schedulesUrl}`
  return why === 'unlinked' ? `${text}\n${CHAT_LINK_HINT}` : text
}
