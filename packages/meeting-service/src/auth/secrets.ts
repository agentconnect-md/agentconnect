// The keys meeting-api reads from files (§4.5): session-token keys and the download key, re-read every minute so a rotated Secret is picked up.
import { readFileSync } from 'node:fs'
import { parseMeetingTokenKeys, type MeetingTokenKey } from '@agentconnect.md/protocol'

/** The shortest download key the service signs with. */
export const DOWNLOAD_KEY_MIN_BYTES = 32
const REREAD_MS = 60_000

export interface Secrets {
  /** Every key a session token may be signed with; empty when the file holds none. */
  tokenKeys(): MeetingTokenKey[]
  /** The key download URLs are signed with, or undefined when the file holds none. */
  downloadKey(): Buffer | undefined
}

export function fileSecrets(
  files: { tokenKeyFile: string; downloadKeyFile: string },
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
  now: () => number = Date.now
): Secrets {
  const cached = <T>(read: () => T): (() => T) => {
    let held: { at: number; value: T } | undefined
    return () => {
      if (!held || now() - held.at > REREAD_MS) {
        try {
          held = { at: now(), value: read() }
        } catch (error) {
          // A file that cannot be read keeps the last good value; with none, the error stands.
          if (!held) throw error
        }
      }
      return held.value
    }
  }
  const tokenKeys = cached(() => parseMeetingTokenKeys(readFile(files.tokenKeyFile)))
  const downloadKey = cached(() => {
    const key = Buffer.from(readFile(files.downloadKeyFile).trim(), 'utf8')
    return key.length >= DOWNLOAD_KEY_MIN_BYTES ? key : undefined
  })
  return { tokenKeys, downloadKey }
}
