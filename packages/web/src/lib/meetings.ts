// Where an agent may join Google Meet calls from, and what keeps each place out (meeting-notetaker.md §1 D1, §4, §8).
import { computerCommandLine } from '@agentconnect.md/protocol/computer-command-line'
import {
  MEETING_JOIN_FEATURE,
  MeetingDisplayName,
  meetUrl,
  parseMeetCode,
  type MeetingLocation
} from '@agentconnect.md/protocol/meetings'
import type { ComputerDto } from '@/lib/api'
import { agentOwnComputers, computerGrantsAgent } from '@/lib/computers'

/** Why the agent's own daemon cannot be picked: Cloud joins from a Computer, otherwise the daemon lacks the parts. */
export type DaemonPlaceBlock = 'cloud' | 'missing'
/** Why a Computer cannot be picked: not Linux, no meeting support reported, or agents may only watch it. */
export type ComputerPlaceBlock = 'not-linux' | 'update' | 'view-only'

export type MeetingPlace =
  | { kind: 'daemon'; key: 'daemon'; blocked: DaemonPlaceBlock | null }
  | { kind: 'computer'; key: string; computer: ComputerDto; blocked: ComputerPlaceBlock | null }
  /** The stored Computer, which the caller cannot see or the agent may no longer use. */
  | { kind: 'gone'; key: string; computerId: string }

/** The radio value of a stored location. */
export function meetingPlaceKey(location: MeetingLocation | null | undefined): string {
  if (!location) return ''
  return location.kind === 'daemon' ? 'daemon' : location.computerId
}

/** Why a Computer cannot join meetings, or null when it can (§4.1, §9.1). */
export function computerPlaceBlock(computer: ComputerDto): ComputerPlaceBlock | null {
  if (computer.capabilities.meeting !== true) return computer.os === 'linux' ? 'update' : 'not-linux'
  return computer.policy.agentMode === 'control' ? null : 'view-only'
}

/** The daemon first, then the Computers the agent may use, then a stored Computer no longer among them. */
export function meetingPlaces(input: {
  agentId: string
  computers: readonly ComputerDto[]
  /** The features the agent's serving daemon reports, or undefined before they are known. */
  daemonFeatures: readonly string[] | undefined
  /** The agent runs on the deployment's pool (Cloud). */
  pool: boolean
  stored: MeetingLocation | null | undefined
}): MeetingPlace[] {
  const daemonBlock: DaemonPlaceBlock | null = input.pool
    ? 'cloud'
    : input.daemonFeatures?.includes(MEETING_JOIN_FEATURE)
      ? null
      : 'missing'
  const own = new Set(
    agentOwnComputers(input.computers, input.agentId)
      .filter((c) => c.allocation !== 'ephemeral')
      .map((c) => c.id)
  )
  // A session's ephemeral desktop is gone when the session is, so it is never a place to join from.
  const usable = input.computers.filter(
    (c) =>
      c.status !== 'revoked' && c.allocation !== 'ephemeral' && (own.has(c.id) || computerGrantsAgent(c, input.agentId))
  )
  const places: MeetingPlace[] = [
    { kind: 'daemon', key: 'daemon', blocked: daemonBlock },
    ...usable.map((computer) => ({
      kind: 'computer' as const,
      key: computer.id,
      computer,
      blocked: computerPlaceBlock(computer)
    }))
  ]
  const stored = input.stored
  if (stored?.kind === 'computer' && !usable.some((c) => c.id === stored.computerId)) {
    places.push({ kind: 'gone', key: stored.computerId, computerId: stored.computerId })
  }
  return places
}

/** Who else can reach a live meeting on this Computer (§4.1): its shell's sessions, or a person taking a desktop over. */
export function meetingExposure(computer: ComputerDto): 'shell' | 'takeover' | null {
  if (computerCommandLine(computer.policy, computer).shell !== 'off') return 'shell'
  return computer.capabilities.viewer ? 'takeover' : null
}

/** The trimmed display name, '' to join under the agent's own name, or null when it is not a valid one. */
export function meetingDisplayName(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed) return ''
  return MeetingDisplayName.safeParse(trimmed).success ? trimmed : null
}

/** The canonical Meet URL for a pasted Google Meet link, or null for anything else. */
export function meetingLink(input: string): string | null {
  const code = parseMeetCode(input)
  return code ? meetUrl(code) : null
}

/** What the console calls a meeting: its notes' title, and until there is one `unnamed` with the meeting's code (google-meeting-service.md §14). */
export const meetingName = (meeting: { title?: string; code?: string } | undefined, unnamed: string): string =>
  meeting?.title ?? [unnamed, meeting?.code].filter(Boolean).join(' ')
