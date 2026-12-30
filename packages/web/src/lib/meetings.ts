// Google Meet links, and what the console calls a meeting.
import { meetUrl, parseMeetCode } from '@agentconnect.md/protocol/meetings'

/** The canonical Meet URL for a pasted Google Meet link, or null for anything else. */
export function meetingLink(input: string): string | null {
  const code = parseMeetCode(input)
  return code ? meetUrl(code) : null
}

/** What the console calls a meeting: its notes' title, and until there is one `unnamed` with the meeting's code (google-meeting-service.md §14). */
export const meetingName = (meeting: { title?: string; code?: string } | undefined, unnamed: string): string =>
  meeting?.title ?? [unnamed, meeting?.code].filter(Boolean).join(' ')
