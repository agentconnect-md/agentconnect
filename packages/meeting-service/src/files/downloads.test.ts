import { describe, expect, it } from 'vitest'
import { signDownloadUrl, verifyDownload } from './downloads.js'

const key = Buffer.alloc(32, 3)
const fileId = '6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f'
const now = 1_800_000_000_000

describe('download URLs (§9.6)', () => {
  it('signs one file until its expiry on the public origin', () => {
    const exp = now / 1000 + 900
    const url = new URL(signDownloadUrl('https://meetings.example.test', fileId, exp, key))
    expect(url.origin + url.pathname).toBe(`https://meetings.example.test/v1/files/${fileId}`)
    const sig = url.searchParams.get('sig') ?? undefined
    expect(verifyDownload(fileId, String(exp), sig, key, now)).toBe(true)
    expect(verifyDownload(fileId, String(exp), sig, key, exp * 1000)).toBe(false)
    expect(verifyDownload(fileId, String(exp + 1), sig, key, now)).toBe(false)
    expect(verifyDownload('7f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f', String(exp), sig, key, now)).toBe(false)
    expect(verifyDownload(fileId, String(exp), sig, Buffer.alloc(32, 4), now)).toBe(false)
    expect(verifyDownload(fileId, undefined, sig, key, now)).toBe(false)
    expect(verifyDownload(fileId, '1e12', sig, key, now)).toBe(false)
    expect(verifyDownload(fileId, String(exp), 'AAAA', key, now)).toBe(false)
  })
})
