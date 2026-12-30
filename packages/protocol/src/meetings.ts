// Google Meet codes and links, and the spec's meetings, whose shape the first notetaker fixed (google-meeting-service.md §8.1).
import { z } from 'zod'

/** The only host a meeting link may name; the browser opens the URL rebuilt from the code, never the one given. */
export const MEET_HOST = 'meet.google.com'
const MEET_CODE_PATTERN = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/

/** A Google Meet code in its canonical lower-case form, e.g. `abc-defg-hij`. */
export const MeetCode = z.string().regex(MEET_CODE_PATTERN, 'expected a Google Meet code like abc-defg-hij')
export type MeetCode = z.infer<typeof MeetCode>

/** The lower-case code of a `https://meet.google.com/<code>` link or a bare code, or null for anything else. */
export function parseMeetCode(input: string): string | null {
  const text = input.trim()
  const bare = text.toLowerCase()
  if (MEET_CODE_PATTERN.test(bare)) return bare
  const url = URL.parse(text)
  if (!url || url.protocol !== 'https:' || url.hostname !== MEET_HOST || url.port !== '') return null
  if (url.username !== '' || url.password !== '') return null
  const code = /^\/([A-Za-z-]+)\/?$/.exec(url.pathname)?.[1]?.toLowerCase()
  return code && MEET_CODE_PATTERN.test(code) ? code : null
}

/** The only URL a meeting browser opens. */
export function meetUrl(code: string): string {
  return `https://${MEET_HOST}/${MeetCode.parse(code)}`
}

export const MEETING_DISPLAY_NAME_MAX = 64
/** The name a meeting shows the agent by: trimmed, one line, 1 to 64 characters. */
export const MeetingDisplayName = z
  .string()
  .trim()
  .min(1)
  .max(MEETING_DISPLAY_NAME_MAX)
  .refine((name) => !/[\p{Cc}\u2028\u2029]/u.test(name), 'a display name is one line')

/** Where the first notetaker joined from; the service picks now, so a current CP always ships `daemon`. */
export const MeetingLocation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('computer'), computerId: z.uuid() }).strict(),
  z.object({ kind: z.literal('daemon') }).strict()
])
export type MeetingLocation = z.infer<typeof MeetingLocation>

/** The spec's meetings: shipped while the agent has the Google Meeting integration, null otherwise; every field is a placeholder an older daemon still requires. */
export const AgentMeetingsSpec = z.object({
  location: MeetingLocation,
  displayName: MeetingDisplayName,
  notes: z.boolean()
})
export type AgentMeetingsSpec = z.infer<typeof AgentMeetingsSpec>
