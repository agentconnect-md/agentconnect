// A WeCom bot's conversation archive (wecom-conversation-archive.md §3): the address guard, its Notes setting, and the status its daemon reports.
import { isIP } from 'node:net'
import {
  DEFAULT_NOTES_SETTING,
  NotesSetting,
  type ArchiveCheckFailure,
  type ArchiveServerStatus,
  type IntegrationArchiveStatus
} from '@agentconnect.md/protocol'
import { isLinkLocalOrUnspecifiedAddress } from '../../net/guarded-fetch.js'
import { ARCHIVE_STATUS_KEY } from '../../orchestrator/archiveStatus.js'
import type { BotRecord } from '../../persistence/ports.js'

/** The `platformConfig` entry holding the archive's Notes setting; not secret, and removed with the archive. */
export const ARCHIVE_NOTES_KEY = 'archiveNotes'

/** The archive's Notes setting as stored on the bot, else the default: on, after thirty quiet minutes. */
export function archiveNotesSetting(bot: Pick<BotRecord, 'platformConfig'>): NotesSetting {
  const parsed = NotesSetting.safeParse(bot.platformConfig?.[ARCHIVE_NOTES_KEY])
  return parsed.success ? parsed.data : DEFAULT_NOTES_SETTING
}

const INVALID = 'Enter a valid archive server address (for example, https://archive.example.test).'

/** Normalize an owner-typed address like a self-hosted Mattermost URL; private addresses are judged by the daemon that dials it. */
export function normalizeArchiveServerUrl(
  raw: string
): { ok: true; serverUrl: string } | { ok: false; reason: string } {
  const trimmed = raw.trim()
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return { ok: false, reason: INVALID }
  if (trimmed.includes('?') || trimmed.includes('#'))
    return { ok: false, reason: 'The archive server address must not include a query string or fragment.' }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return { ok: false, reason: INVALID }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return { ok: false, reason: 'The archive server address must use http:// or https://.' }
  const authority = trimmed.slice(url.protocol.length + 2).split('/')[0] ?? ''
  if (url.username || url.password || authority.includes('@'))
    return { ok: false, reason: 'The archive server address must not include a username or password.' }
  if (!url.hostname) return { ok: false, reason: INVALID }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) !== 0 && isLinkLocalOrUnspecifiedAddress(host))
    return { ok: false, reason: 'This archive server address is not allowed.' }
  return { ok: true, serverUrl: `${url.origin}${url.pathname.replace(/\/+$/, '')}` }
}

/** The last status report as the console reads it: the daemon's failure to ask, or the server's own answer. */
export interface ArchiveStatusView {
  checkedAt: string
  failure: ArchiveCheckFailure | null
  state: ArchiveServerStatus['state'] | null
  lastPulledAt: string | null
  errorCode: string | null
  gap: { from: string; to: string } | null
  egressAddresses: string[]
}

type StoredStatus = Omit<IntegrationArchiveStatus, 'integrationIds'>

/** The recorded status for `serverUrl`, or null when none was recorded for that address. */
export function archiveStatusView(bot: Pick<BotRecord, 'platformConfig'>, serverUrl: string): ArchiveStatusView | null {
  const stored = bot.platformConfig?.[ARCHIVE_STATUS_KEY] as StoredStatus | undefined
  if (!stored || typeof stored !== 'object' || stored.serverUrl !== serverUrl || !stored.result) return null
  const status = stored.result.ok ? stored.result.status : undefined
  return {
    checkedAt: stored.checkedAt,
    failure: stored.result.ok ? null : stored.result.failure,
    state: status?.state ?? null,
    lastPulledAt: status?.lastPulledAt ?? null,
    errorCode: status?.errorCode ?? null,
    gap: status?.gap ?? null,
    egressAddresses: status?.egressAddresses ?? []
  }
}
