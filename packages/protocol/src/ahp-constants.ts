// Browser-safe transport constants and version negotiation, shared by the AHP carrier schemas, hosts and clients.
export const AHP_GRANT_MAX_AGE_MS = 60_000
export const AHP_MAX_MESSAGE_BYTES = 64 * 1024
export const AHP_WEBSOCKET_PROTOCOL = 'ahp'
export const AHP_WEBCHAT_TOKEN_PREFIX = 'agentconnect.ahp-token.'
// What a first-party client offers in `initialize`, most preferred first; an older host still answers 1.0.0.
export const AHP_PROTOCOL_VERSIONS: readonly string[] = ['1.1.0', '1.0.0']
// The compatibility baseline a host advertises in `UnsupportedProtocolVersion`: any 1.x at or above it is spoken.
export const AHP_BASELINE_VERSIONS: readonly string[] = ['1.0.0']
const AHP_1X = /^1\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/

/** The highest AHP 1.x version among those a client offered, returned exactly as offered; undefined when there is none. */
export function negotiateAhpVersion(offered: readonly string[]): string | undefined {
  let best: { version: string; minor: number; patch: number } | undefined
  for (const version of offered) {
    const match = AHP_1X.exec(version)
    if (!match) continue
    const minor = Number(match[1])
    const patch = Number(match[2])
    if (!best || minor > best.minor || (minor === best.minor && patch > best.patch)) best = { version, minor, patch }
  }
  return best?.version
}
