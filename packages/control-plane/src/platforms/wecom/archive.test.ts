// The archive server address as an owner types it, and the status the console reads back (wecom-conversation-archive.md §3).
import { describe, expect, it } from 'vitest'
import { ARCHIVE_STATUS_KEY } from '../../orchestrator/archiveStatus.js'
import { archiveStatusView, normalizeArchiveServerUrl } from './archive.js'

describe('normalizeArchiveServerUrl', () => {
  it('keeps a subpath without trailing slashes and allows a private address for the daemon to judge', () => {
    expect(normalizeArchiveServerUrl(' https://archive.example.test/base// ')).toEqual({
      ok: true,
      serverUrl: 'https://archive.example.test/base'
    })
    expect(normalizeArchiveServerUrl('http://10.0.0.5:8080')).toEqual({ ok: true, serverUrl: 'http://10.0.0.5:8080' })
  })

  it('refuses other schemes, credentials, query strings, fragments and link-local or metadata literals', () => {
    for (const raw of [
      '',
      'archive.example.test',
      'ftp://archive.example.test',
      'https://user:pw@archive.example.test',
      'https://archive.example.test/?a=1',
      'https://archive.example.test/#x',
      'http://169.254.169.254/latest',
      'http://100.100.100.200',
      'http://[fe80::1]',
      'http://0.0.0.0'
    ])
      expect(normalizeArchiveServerUrl(raw).ok, raw).toBe(false)
  })
})

describe('archiveStatusView', () => {
  const stored = {
    serverUrl: 'https://archive.example.test',
    checkedAt: '2026-12-02T08:15:30.123Z',
    result: { ok: false, failure: 'address_refused' }
  }

  it('reads the status recorded for the current address only', () => {
    const bot = { platformConfig: { [ARCHIVE_STATUS_KEY]: stored } }
    expect(archiveStatusView(bot, 'https://archive.example.test')).toEqual({
      checkedAt: '2026-12-02T08:15:30.123Z',
      failure: 'address_refused',
      state: null,
      lastPulledAt: null,
      errorCode: null,
      gap: null,
      egressAddresses: []
    })
    expect(archiveStatusView(bot, 'https://other.example.test')).toBeNull()
    expect(archiveStatusView({ platformConfig: null }, 'https://archive.example.test')).toBeNull()
  })
})
