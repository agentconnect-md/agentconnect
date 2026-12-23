// `sendChat`'s rules (§8.2): only in the call, a length limit that counts the signature, one message per interval and a cap per meeting, signed with the agent's name.

export interface ChatLimits {
  maxChars: number
  minIntervalSec: number
  maxPerMeeting: number
}

export interface ChatMeeting {
  state: string
  chatSentCount: number
  lastChatAt: Date | null
}

/** How long a queued message may still be posted; `sendChat` stops waiting then, and the hub delivers nothing older. */
export const CHAT_DELIVERY_WINDOW_MS = 20_000

export type ChatRefusal = 'not_in_call' | 'too_long' | 'rate_limited'

/** Characters as a reader counts them, so an emoji is one and not two. */
export const chatLength = (text: string): number => [...text].length

/** Why a message, signed, may not be sent now, or null when it may. */
export function chatRefusal(meeting: ChatMeeting, signed: string, now: Date, limits: ChatLimits): ChatRefusal | null {
  if (meeting.state !== 'in_call') return 'not_in_call'
  if (chatLength(signed) > limits.maxChars) return 'too_long'
  if (meeting.chatSentCount >= limits.maxPerMeeting) return 'rate_limited'
  if (meeting.lastChatAt && now.getTime() - meeting.lastChatAt.getTime() < limits.minIntervalSec * 1000)
    return 'rate_limited'
  return null
}

/** The display name is the shared account's, so each message names the agent (§8.2); on one line, as the runner posts it. */
export const signedChat = (agentName: string, text: string): string => signature(agentName) + oneLine(text)

/** The message without its signature, as the transcript holds it beside the agent's name. */
export const unsignedChat = (agentName: string, signed: string): string =>
  signed.startsWith(signature(agentName)) ? signed.slice(signature(agentName).length) : signed

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

const signature = (agentName: string): string => `[${oneLine(agentName)}] `
