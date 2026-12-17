// Download URLs (§9.6): `/v1/files/:fileId?exp=&sig=`, a bearer capability for one file until `exp`; never logged.
import { createHmac, timingSafeEqual } from 'node:crypto'

export const FILES_PATH = '/v1/files'
const DOMAIN = 'agentconnect/meeting-download/v1\n'

const mac = (key: Buffer, fileId: string, exp: number): Buffer =>
  createHmac('sha256', key).update(`${DOMAIN}${fileId}\n${exp}`).digest()

/** A signed URL on the service's public origin; `exp` is in epoch seconds. */
export function signDownloadUrl(publicUrl: string, fileId: string, exp: number, key: Buffer): string {
  const query = new URLSearchParams({ exp: String(exp), sig: mac(key, fileId, exp).toString('base64url') })
  return `${publicUrl}${FILES_PATH}/${encodeURIComponent(fileId)}?${query.toString()}`
}

/** Whether `sig` signs this file and `exp`, and `exp` is still ahead of `nowMs`. */
export function verifyDownload(
  fileId: string,
  exp: string | undefined,
  sig: string | undefined,
  key: Buffer,
  nowMs: number
): boolean {
  if (!exp || !sig || !/^\d{1,12}$/.test(exp)) return false
  const seconds = Number(exp)
  if (seconds * 1000 <= nowMs) return false
  const presented = Buffer.from(sig, 'base64url')
  const expected = mac(key, fileId, seconds)
  return presented.length === expected.length && timingSafeEqual(presented, expected)
}
