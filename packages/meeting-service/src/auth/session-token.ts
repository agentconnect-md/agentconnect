// The daemon's bearer on `/mcp` (§9.1, §9.2): a CP-signed session token, and which tools its scope admits.
import {
  meetingSessionToken,
  type MeetingSessionTokenClaims,
  type MeetingTokenKey,
  type MeetingToolName
} from '@agentconnect.md/protocol'

/** How far ahead of the service's clock a token's `iat` may be, for skew between the CP and the service. */
export const ISSUED_AT_SKEW_MS = 60_000

/** The token in an `Authorization: Bearer` header, or undefined. */
export function bearerToken(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? (header.length === 1 ? header[0] : undefined) : header
  return /^Bearer\s+(\S+)$/i.exec(value ?? '')?.[1]
}

/** The claims of a token signed with one of `keys`, for the meeting audience, unexpired; null for anything else. */
export function verifySessionToken(
  token: string | undefined,
  keys: readonly MeetingTokenKey[],
  now: number
): MeetingSessionTokenClaims | null {
  if (!token) return null
  const claims = meetingSessionToken.verify(token, (kid) => keys.find((k) => k.kid === kid)?.key, now)
  if (!claims || claims.aud !== 'meeting' || claims.iat > now + ISSUED_AT_SKEW_MS) return null
  return claims
}

/** `join` admits only `joinMeeting`; `use` admits the other five; `status` admits none. */
export const scopeAdmits = (scope: MeetingSessionTokenClaims['scp'], tool: MeetingToolName): boolean =>
  scope === 'join' ? tool === 'joinMeeting' : scope === 'use' && tool !== 'joinMeeting'
