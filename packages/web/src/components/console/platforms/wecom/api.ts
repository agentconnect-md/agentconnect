import type { ArchiveCheckFailure } from '@agentconnect.md/protocol'
import { apiDelete, apiGet, apiPut, claimWeComScan, orgBase, startWeComScan, type NotesSetting } from '@/lib/api'

export type { WeComScanClaimDto, WeComScanStartDto } from '@/lib/api'

/** Creating a smart bot by a WeCom QR scan; the Secret stays on the Control Plane. */
export const weComScanApi = { start: startWeComScan, claim: claimWeComScan }

/** Replaces the smart bot's Secret; the Control Plane stores it untested, since a check would evict the running connection. */
export async function replaceWeComBotSecret(botId: string, secret: string): Promise<void> {
  await apiPut(`${orgBase()}/bots/${encodeURIComponent(botId)}/wecom/credentials`, { secret })
}

/** The archive server's last status for the stored address: the daemon's failure to ask, or the server's own answer. */
export interface WeComArchiveStatus {
  checkedAt: string
  failure: ArchiveCheckFailure | null
  state: 'pulling' | 'failing' | null
  lastPulledAt: string | null
  errorCode: string | null
  gap: { from: string; to: string } | null
  egressAddresses: string[]
}

/** A WeCom bot's conversation archive settings; the token is write-only, so only whether one is stored comes back. */
export interface WeComArchive {
  serverUrl: string | null
  tokenSet: boolean
  /** Whether notes are written of its conversations, and after how long quiet (notes.md §6); null while no archive is set. */
  notes: NotesSetting | null
  status: WeComArchiveStatus | null
}

export const weComArchivePath = (botId: string, orgId?: string) =>
  `${orgBase(orgId)}/bots/${encodeURIComponent(botId)}/wecom/archive`

export const fetchWeComArchive = (path: string) => apiGet<WeComArchive>(path)

/** Owners only; a token is required unless the address is the one the stored token was entered with, and absent `notes` keeps the stored setting. */
export const saveWeComArchive = (botId: string, body: { serverUrl: string; token?: string; notes?: NotesSetting }) =>
  apiPut<WeComArchive>(weComArchivePath(botId), body)

export const clearWeComArchive = (botId: string) => apiDelete<WeComArchive>(weComArchivePath(botId))

/** A WeCom bot's app, which its daemons use to name people; the secret is write-only. */
export interface WeComApp {
  corpId: string | null
  secretSet: boolean
  status: { checkedAt: string; status: string } | null
}

export const weComAppPath = (botId: string, orgId?: string) =>
  `${orgBase(orgId)}/bots/${encodeURIComponent(botId)}/wecom/app`

export const fetchWeComApp = (path: string) => apiGet<WeComApp>(path)

/** Owners only; the secret is required unless the enterprise id is the one the stored secret was entered with. */
export const saveWeComApp = (botId: string, body: { corpId: string; secret?: string }) =>
  apiPut<WeComApp>(weComAppPath(botId), body)

export const clearWeComApp = (botId: string) => apiDelete<WeComApp>(weComAppPath(botId))
