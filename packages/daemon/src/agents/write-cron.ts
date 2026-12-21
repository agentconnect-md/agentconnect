/** Maps a Control Plane cron onto the daemon's own definition; the crons live in memory alone (cp-cron.ts). */
import type { CronUpsert } from '@agentconnect.md/protocol'
import type { CronDef } from './agent-schema.js'

/** Map the wire def to the daemon's `CronDef` shape (agent-schema). */
export function toCronDef(cron: CronUpsert): CronDef {
  return {
    id: cron.cronId,
    schedule: cron.schedule,
    timezone: cron.timezone,
    // §6.8: the target persists with its REAL platform — the anchor path posts
    // through the target integration's own connection (anchorTrigger is
    // platform-generic), so the old degrade-non-slack-to-headless fold is gone.
    ...(cron.target
      ? {
          target: {
            platform: cron.target.platform,
            channel: cron.target.channel,
            ...(cron.target.integrationId ? { integrationId: cron.target.integrationId } : {})
          }
        }
      : {}),
    trigger: cron.trigger,
    ...(cron.name ? { name: cron.name } : {}),
    enabled: cron.enabled !== false,
    ...(cron.until ? { until: cron.until } : {}),
    ...(cron.replyInAnchor ? { replyInAnchor: true } : {}),
    origin: 'cp'
  }
}
