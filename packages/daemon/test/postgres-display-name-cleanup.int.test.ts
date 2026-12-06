// The DingTalk name cleanup steps (v91, v92) run on the pool's PostgreSQL store, where a failed step stops every member opening it.
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { PostgresAsyncDatabase } from '../src/store/postgres-async-database.js'
import { LocalStore, transcriptChannelKey } from '../src/store/local-store.js'

const databaseUrl = process.env.DATA_PLANE_TEST_DATABASE_URL

describe.skipIf(!databaseUrl)('the DingTalk name cleanup on PostgreSQL', () => {
  it("drops a v90 store's shared names of DingTalk starters, DMs and repliers, and keeps the rest", async () => {
    const schema = `names_${randomUUID().replace(/-/g, '')}`
    const config = { version: 1 as const, databaseUrl: databaseUrl!, maxConnections: 2 }
    const orgForAgent = (): string => 'org-example'
    const bootstrap = await PostgresAsyncDatabase.open(config, () => undefined, schema)
    await bootstrap.finishSchemaInitialization()
    await (await LocalStore.open({ database: bootstrap, shared: true, ownerId: 'm1', orgForAgent })).close()

    const raw = await PostgresAsyncDatabase.open(config, () => undefined, schema)
    await raw.finishSchemaInitialization()
    try {
      const sessions: [string, string, string][] = [
        ['dingtalk', 'cid-example-group', 'admin'],
        ['dingtalk', 'dm:user-0002', 'user-0002'],
        ['telegram', '-1001', '42']
      ]
      for (const [platform, channel, triggeredBy] of sessions)
        await raw.query(
          `INSERT INTO sessions (key, agentId, platform, channel, thread, transportScope, triggeredBy, acpSessionId, state, updatedAt)
           VALUES (?, 'agent', ?, ?, 't', ?, ?, ?, 'idle', 1)`,
          [`k-${channel}`, platform, channel, `${platform}:scope-one`, triggeredBy, `acp-${channel}`]
        )
      const replies: [string, string][] = [
        [transcriptChannelKey('cid-example-group', 'dingtalk:scope-one'), 'user-0003'],
        [transcriptChannelKey('-1001', 'telegram:scope-one'), '43']
      ]
      for (const [i, [channel, sender]] of replies.entries())
        await raw.query(
          `INSERT INTO transcript (orgId, channel, thread, ts, sender, kind, text)
           VALUES ('org-example', ?, 't', ?, ?, 'text', 'reply')`,
          [channel, `${i + 1}`, sender]
        )
      const names: [string, string][] = [
        ['admin', 'Org one admin'],
        ['dm:user-0002', '@Example User'],
        ['user-0003', 'Group replier'],
        ['cid-example-group', 'Example Group'],
        ['42', 'Telegram user'],
        ['43', 'Telegram replier']
      ]
      for (const [id, name] of names)
        await raw.query('INSERT INTO display_names (id, name, updatedAt) VALUES (?, ?, 1)', [id, name])
      await raw.exec('UPDATE _local_store_schema_version SET version = 90 WHERE singleton = true')

      const upgraded = await LocalStore.open({ database: raw, shared: true, ownerId: 'm2', orgForAgent })
      expect(Object.fromEntries(await upgraded.getDisplayNames(names.map(([id]) => id)))).toEqual({
        'cid-example-group': 'Example Group',
        '42': 'Telegram user',
        '43': 'Telegram replier'
      })
      await upgraded.close()
    } finally {
      await raw.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined)
      await raw.close()
    }
  })
})
