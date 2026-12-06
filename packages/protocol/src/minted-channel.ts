/** A channel a daemon mints for a session with no conversation, on any platform: a headless schedule fire's `cron:<cronId>` or a pairwise `a2a:<callerAgentId>`. */
export function isMintedChannel(channel: string): boolean {
  return channel.startsWith('cron:') || channel.startsWith('a2a:')
}

/** The schedule whose own run a channel is, undefined for any other channel. */
export function scheduleOfChannel(channel: string): string | undefined {
  return channel.startsWith('cron:') ? channel.slice('cron:'.length) : undefined
}
