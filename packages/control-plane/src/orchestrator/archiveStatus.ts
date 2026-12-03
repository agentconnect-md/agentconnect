// `integration/archive-status`: record an archive server's status, as the serving daemon asked it, on the bot whose archive it is (wecom-conversation-archive.md §3).
import type { IntegrationArchiveStatus } from '@agentconnect.md/protocol'
import type { BotRecord, BotRepo, BotSecretStore } from '../persistence/ports.js'
import type { ArchiveStatusRecorder } from '../ws/deps.js'

/** The `platformConfig` entry the last status report lands in; an object, so it never reads as public metadata. */
export const ARCHIVE_STATUS_KEY = 'archiveStatus'

export interface ArchiveStatusRecorderDeps {
  bots: Pick<BotRepo, 'setPlatformConfigEntry'>
  secrets: Pick<BotSecretStore, 'get'>
}

export function createArchiveStatusRecorder(deps: ArchiveStatusRecorderDeps): ArchiveStatusRecorder {
  return {
    async record(bot: BotRecord, report: IntegrationArchiveStatus): Promise<boolean> {
      // Only the address the bot's archive is set to now: a report about a replaced or cleared one is dropped.
      const archive = (await deps.secrets.get(bot.orgId, bot.id))?.archive
      if (!archive || archive.serverUrl !== report.serverUrl) return false
      const { serverUrl, checkedAt, result } = report
      await deps.bots.setPlatformConfigEntry(bot.orgId, bot.id, ARCHIVE_STATUS_KEY, { serverUrl, checkedAt, result })
      return true
    }
  }
}
