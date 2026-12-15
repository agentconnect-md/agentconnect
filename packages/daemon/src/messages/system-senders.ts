// Senders of messages the daemon itself puts into a session (a reminder, a follow-up, a look back): no person, shown as AgentConnect.
export const SYSTEM_SENDER_NAME = 'AgentConnect'

export const SYSTEM_SENDERS = {
  capabilityRequest: 'capability-request',
  followUp: 'follow-up',
  lookBack: 'look-back',
  meeting: 'meeting'
} as const

const IDS: ReadonlySet<string> = new Set(Object.values(SYSTEM_SENDERS))

/** The name a transcript row's sender reads as: the cached display name, or AgentConnect for a daemon-made message. */
export function senderNameOf(sender: string, names: ReadonlyMap<string, string>): string | undefined {
  return names.get(sender) ?? (IDS.has(sender) ? SYSTEM_SENDER_NAME : undefined)
}
