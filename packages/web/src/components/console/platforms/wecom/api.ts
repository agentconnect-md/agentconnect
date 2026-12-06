import type { ArchiveCheckFailure } from '@agentconnect.md/protocol'
import { apiDelete, apiGet, apiPut, claimWeComScan, orgBase, startWeComScan } from '@/lib/api'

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
  status: WeComArchiveStatus | null
}

export const weComArchivePath = (botId: string, orgId?: string) =>
  `${orgBase(orgId)}/bots/${encodeURIComponent(botId)}/wecom/archive`

export const fetchWeComArchive = (path: string) => apiGet<WeComArchive>(path)

/** Owners only; a token is required unless the address is the one the stored token was entered with. */
export const saveWeComArchive = (botId: string, body: { serverUrl: string; token?: string }) =>
  apiPut<WeComArchive>(weComArchivePath(botId), body)

export const clearWeComArchive = (botId: string) => apiDelete<WeComArchive>(weComArchivePath(botId))
