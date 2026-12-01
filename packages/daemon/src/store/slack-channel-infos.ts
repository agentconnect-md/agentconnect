// Slack's answer about a channel (conversations.info), shared by every member serving the bot; keyed by workspace and bot, since the answer is per token.
import type { StoreQueryResult } from './store-database.js'

export const SLACK_CHANNEL_INFO_SCHEMA = `
      CREATE TABLE IF NOT EXISTS slack_channel_info (
        teamId TEXT NOT NULL,
        botUserId TEXT NOT NULL,
        channel TEXT NOT NULL,
        info TEXT NOT NULL,
        fetchedAt INTEGER NOT NULL,
        PRIMARY KEY (teamId, botUserId, channel)
      );
`

export interface SlackChannelInfoDatabase {
  query(sql: string, params: unknown[]): Promise<StoreQueryResult>
}

export interface StoredSlackChannelInfo {
  /** conversations.info's `channel` object as JSON. */
  info: string
  fetchedAt: number
}

export class SlackChannelInfos {
  constructor(private readonly db: SlackChannelInfoDatabase) {}

  async get(teamId: string, botUserId: string, channel: string): Promise<StoredSlackChannelInfo | undefined> {
    const { rows } = await this.db.query(
      'SELECT info, fetchedAt FROM slack_channel_info WHERE teamId = ? AND botUserId = ? AND channel = ?',
      [teamId, botUserId, channel]
    )
    const row = rows[0] as { info?: unknown; fetchedAt?: unknown } | undefined
    if (typeof row?.info !== 'string') return undefined
    return { info: row.info, fetchedAt: Number(row.fetchedAt) }
  }

  /** Keep the latest answer; an older one arriving late never replaces a newer one. */
  async put(teamId: string, botUserId: string, channel: string, info: string, fetchedAt: number): Promise<void> {
    await this.db.query(
      `INSERT INTO slack_channel_info (teamId, botUserId, channel, info, fetchedAt) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (teamId, botUserId, channel)
       DO UPDATE SET info = excluded.info, fetchedAt = excluded.fetchedAt
       WHERE slack_channel_info.fetchedAt <= excluded.fetchedAt`,
      [teamId, botUserId, channel, info, fetchedAt]
    )
  }
}
