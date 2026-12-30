// What the first notetaker stored (google-meeting-service.md §19): nothing reads it, and it still goes with its agent or session.
import { afterEach, describe, expect, it } from 'vitest'
import { sessionKey, type LocalStore } from '../src/store/local-store.js'
import { MEETING_SCHEMA } from '../src/store/meetings.js'
import { canonicalColumns } from '../src/store/postgres-dialect.js'
import { openTestStore } from './store-support.js'

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

const TABLES = ['meeting', 'meeting_transcript', 'meeting_notes']

describe('the first notetaker’s records', () => {
  it('are deleted with their agent and with the session that started them, transcript and notes included', async () => {
    store = await openTestStore()
    const db = (store as unknown as { db: { query(sql: string, params: unknown[]): Promise<{ rows: unknown[] }> } }).db
    const insert = async (meetingId: string, agentId: string, key: string) => {
      await db.query(
        `INSERT INTO meeting (meetingId, agentId, code, requesterJson, sessionKey, sessionId, locationJson, displayName, state, createdAt, updatedAt)
         VALUES (?, ?, 'abc-defg-hij', 'null', ?, 'session-1', '{}', 'Notetaker', 'ended', 1, 1)`,
        [meetingId, agentId, key]
      )
      await db.query(
        "INSERT INTO meeting_transcript (meetingId, seq, startedAt, endedAt, text) VALUES (?, 1, 1, 2, 'hello')",
        [meetingId]
      )
      await db.query('INSERT INTO meeting_notes (meetingId, agentId, createdAt, updatedAt) VALUES (?, ?, 1, 1)', [
        meetingId,
        agentId
      ])
    }
    const left = async () => {
      const found: Record<string, unknown[]> = {}
      for (const table of TABLES) {
        const { rows } = await db.query(`SELECT meetingId FROM ${table} ORDER BY meetingId`, [])
        found[table] = rows.map((row) => (row as { meetingId: string }).meetingId)
      }
      return found
    }
    const key = sessionKey('webchat', 'conv-1', 'conv-1', 'agent-b')
    await store.upsertSession({
      key,
      agentId: 'agent-b',
      platform: 'webchat',
      channel: 'conv-1',
      thread: 'conv-1',
      acpSessionId: null,
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 1
    })
    await insert('m1', 'agent-a', 'webchat:conv-2:conv-2:agent-a')
    await insert('m2', 'agent-b', key)
    await insert('m3', 'agent-b', 'webchat:conv-3:conv-3:agent-b')
    expect(await store.meetings.deleteForAgent('agent-a')).toBe(1)
    expect(await left()).toEqual(Object.fromEntries(TABLES.map((table) => [table, ['m2', 'm3']])))
    expect(await store.deleteSession(key)).toBe(true)
    expect(await left()).toEqual(Object.fromEntries(TABLES.map((table) => [table, ['m3']])))
  })

  it('lists every camelCase column in canonicalColumns', () => {
    const names = new Set([...MEETING_SCHEMA.matchAll(/\b[a-z]+[A-Z][A-Za-z]*\b/g)].map((m) => m[0]))
    const canonical = new Set<string>(canonicalColumns)
    expect([...names].filter((name) => !canonical.has(name))).toEqual([])
  })
})
