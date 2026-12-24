// Signed URLs (§9.6): `/v1/files/:fileId?exp=&sig=` for one file and `/v1/live/:meetingId?exp=&sig=` for one meeting's live transcript, each a bearer capability until `exp`; never logged.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { MEETING_LIVE_PATH } from '@agentconnect.md/protocol'

export const FILES_PATH = '/v1/files'
/** What a URL opens. Its domain is part of what is signed, so a URL of one kind never opens the other. */
const KINDS = {
  file: { domain: 'agentconnect/meeting-download/v1\n', path: FILES_PATH },
  live: { domain: 'agentconnect/meeting-live/v1\n', path: MEETING_LIVE_PATH }
} as const
type Kind = keyof typeof KINDS

const mac = (kind: Kind, key: Buffer, id: string, exp: number): Buffer =>
  createHmac('sha256', key).update(`${KINDS[kind].domain}${id}\n${exp}`).digest()

/** A signed URL on the service's public origin; `exp` is in epoch seconds. */
const sign =
  (kind: Kind) =>
  (publicUrl: string, id: string, exp: number, key: Buffer): string => {
    const query = new URLSearchParams({ exp: String(exp), sig: mac(kind, key, id, exp).toString('base64url') })
    return `${publicUrl}${KINDS[kind].path}/${encodeURIComponent(id)}?${query.toString()}`
  }
export const signDownloadUrl = sign('file')
export const signLiveUrl = sign('live')

/** Whether `sig` signs this file, or this meeting's live transcript, and `exp`, and `exp` is still ahead of `nowMs`. */
export function verifySigned(
  kind: Kind,
  id: string,
  exp: string | undefined,
  sig: string | undefined,
  key: Buffer,
  nowMs: number
): boolean {
  if (!exp || !sig || !/^\d{1,12}$/.test(exp)) return false
  const seconds = Number(exp)
  if (seconds * 1000 <= nowMs) return false
  const presented = Buffer.from(sig, 'base64url')
  const expected = mac(kind, key, id, seconds)
  return presented.length === expected.length && timingSafeEqual(presented, expected)
}
