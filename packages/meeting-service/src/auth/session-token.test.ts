import { describe, expect, it } from 'vitest'
import {
  MEETING_TOOL_NAMES,
  meetingSessionToken,
  parseMeetingTokenKeys,
  type MeetingSessionTokenClaims
} from '@agentconnect.md/protocol'
import { fileSecrets } from './secrets.js'
import { ISSUED_AT_SKEW_MS, bearerToken, scopeAdmits, verifySessionToken } from './session-token.js'

const [current, previous] = parseMeetingTokenKeys(`${'k'.repeat(40)}\n${'p'.repeat(40)}`)
const keys = [current!, previous!]
const now = 1_800_000_000_000
const use: MeetingSessionTokenClaims = {
  aud: 'meeting',
  kid: current!.kid,
  iat: now,
  exp: now + 60_000,
  scp: 'use',
  org: 'org-1',
  agt: '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11',
  ses: 'session-1',
  dmn: '4c1a7e2b-9d3f-4a6b-8e5c-7f2d1b0a9c33'
}

describe('the session token on /mcp (§9.1)', () => {
  it('accepts a token signed with any listed key, so a rotation overlaps', () => {
    expect(verifySessionToken(meetingSessionToken.sign(use, current!.key), keys, now)).toEqual(use)
    const old = meetingSessionToken.sign({ ...use, kid: previous!.kid }, previous!.key)
    expect(verifySessionToken(old, keys, now)?.kid).toBe(previous!.kid)
  })

  it('refuses no token, an unknown key, an expired token and one issued in the future', () => {
    expect(verifySessionToken(undefined, keys, now)).toBeNull()
    expect(verifySessionToken(meetingSessionToken.sign(use, current!.key), [previous!], now)).toBeNull()
    expect(verifySessionToken(meetingSessionToken.sign(use, current!.key), keys, use.exp)).toBeNull()
    const ahead = { ...use, iat: now + ISSUED_AT_SKEW_MS + 1, exp: now + ISSUED_AT_SKEW_MS + 60_000 }
    expect(verifySessionToken(meetingSessionToken.sign(ahead, current!.key), keys, now)).toBeNull()
    const wrongKid = meetingSessionToken.sign({ ...use, kid: previous!.kid }, current!.key)
    expect(verifySessionToken(wrongKid, keys, now)).toBeNull()
  })

  it('reads one bearer header and nothing else', () => {
    expect(bearerToken('Bearer amtk1.a.b')).toBe('amtk1.a.b')
    expect(bearerToken('bearer  amtk1.a.b')).toBe('amtk1.a.b')
    expect(bearerToken('Basic abc')).toBeUndefined()
    expect(bearerToken(['Bearer a', 'Bearer b'])).toBeUndefined()
    expect(bearerToken(undefined)).toBeUndefined()
  })

  it('admits joinMeeting to join alone and the other five to use alone', () => {
    for (const tool of MEETING_TOOL_NAMES) {
      expect(scopeAdmits('join', tool)).toBe(tool === 'joinMeeting')
      expect(scopeAdmits('use', tool)).toBe(tool !== 'joinMeeting')
    }
  })
})

describe('the key files', () => {
  it('re-reads after a minute and keeps the last good value when a read fails', () => {
    let clock = 0
    const files: Record<string, string> = { token: 'a'.repeat(32), download: `${'d'.repeat(32)}\n` }
    const secrets = fileSecrets(
      { tokenKeyFile: 'token', downloadKeyFile: 'download' },
      (path) => {
        const value = files[path]
        if (value === undefined) throw new Error('unreadable')
        return value
      },
      () => clock
    )
    expect(secrets.tokenKeys().map((k) => k.key.toString())).toEqual(['a'.repeat(32)])
    expect(secrets.downloadKey()?.toString()).toBe('d'.repeat(32))
    files.token = 'b'.repeat(32)
    delete files.download
    expect(secrets.tokenKeys()[0]!.key.toString()).toBe('a'.repeat(32))
    clock = 61_000
    expect(secrets.tokenKeys()[0]!.key.toString()).toBe('b'.repeat(32))
    expect(secrets.downloadKey()?.toString()).toBe('d'.repeat(32))
  })

  it('holds no download key when the file is too short', () => {
    const secrets = fileSecrets({ tokenKeyFile: 't', downloadKeyFile: 'd' }, () => 'short')
    expect(secrets.downloadKey()).toBeUndefined()
    expect(secrets.tokenKeys()).toEqual([])
  })
})
