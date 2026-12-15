// Meet codes come from the protocol; this adds only the URL the meeting browser opens.
import { meetUrl } from '@agentconnect.md/protocol/meetings'

export { meetUrl, parseMeetCode } from '@agentconnect.md/protocol/meetings'

/** What the meeting browser opens: rebuilt from the code, in English so the page's texts match. */
export const meetJoinUrl = (code: string): string => `${meetUrl(code)}?hl=en`
