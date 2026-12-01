import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  isTrustedHumanTurn,
  loopGuardChargeKey,
  loopGuardScope,
  LOOP_GUARD_WINDOW_MS,
  MAX_AUTOMATIC_TURNS_PER_WINDOW,
  MAX_TOTAL_TURNS_PER_WINDOW
} from '../src/daemon/loop-guard-scope.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { LocalStore } from '../src/store/local-store.js'
import { SqliteAsyncDatabase } from '../src/store/sqlite-async-database.js'

function dbPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'ac-loop-guard-')), 'local.sqlite')
}

/** Two pool members over ONE store, exactly as an install-wide shared database presents it. */
async function pool(): Promise<{ a: LocalStore; b: LocalStore; close: () => void }> {
  const path = dbPath()
  const seed = await LocalStore.open(path)
  await seed.close()
  const a = await LocalStore.open({
    database: SqliteAsyncDatabase.adopt(new DatabaseSync(path)),
    shared: true,
    ownerId: 'daemon-a',
    orgForAgent: () => 'org-1'
  })
  const b = await LocalStore.open({
    database: SqliteAsyncDatabase.adopt(new DatabaseSync(path)),
    shared: true,
    ownerId: 'daemon-b',
    orgForAgent: () => 'org-1'
  })
  return {
    a,
    b,
    close: async () => {
      await a.close()
      await b.close()
    }
  }
}

/** Run `concurrent` to completion at the moment the member's next loop-guard write is about
 *  to execute — the exact window in which a read-modify-write member loses a peer's increment. */
function interleaveLoopGuardWrite(store: LocalStore, concurrent: () => Promise<void>): void {
  const db = (store as unknown as { db: { prepare: (sql: string) => unknown } }).db
  const prepare = db.prepare.bind(db)
  let fired = false
  db.prepare = (sql: string) => {
    const statement = prepare(sql) as Record<string, (...args: unknown[]) => unknown>
    if (!/^\s*INSERT INTO loop_guard/i.test(sql)) return statement
    for (const method of ['run', 'get'] as const) {
      const original = statement[method]!.bind(statement)
      statement[method] = async (...args: unknown[]) => {
        if (!fired) {
          fired = true
          await concurrent()
        }
        return await original(...args)
      }
    }
    return statement
  }
}

describe('LocalStore loop guard', () => {
  it('tracks consecutive automatic turns, with a trusted human turn resetting only that streak', async () => {
    const s = await LocalStore.open(dbPath())
    const limits = { windowMs: 1_000, maxTotal: 100, maxAutomatic: 2 }

    expect(await s.recordLoopGuardTurn('slack:C1:dm', 'm1', 100, true, limits)).toMatchObject({
      allowed: true,
      totalCount: 1,
      automaticCount: 1
    })
    expect(await s.recordLoopGuardTurn('slack:C1:dm', 'm2', 200, true, limits)).toMatchObject({
      allowed: true,
      totalCount: 2,
      automaticCount: 2
    })
    expect(await s.recordLoopGuardTurn('slack:C1:dm', 'm3', 300, false, limits)).toMatchObject({
      allowed: true,
      totalCount: 3,
      automaticCount: 0
    })

    expect((await s.recordLoopGuardTurn('slack:C1:dm', 'm4', 400, true, limits)).allowed).toBe(true)
    expect((await s.recordLoopGuardTurn('slack:C1:dm', 'm5', 500, true, limits)).allowed).toBe(true)
    expect(await s.recordLoopGuardTurn('slack:C1:dm', 'm6', 600, true, limits)).toMatchObject({
      allowed: false,
      trippedNow: true,
      automaticCount: 3,
      reason: 'automatic_turn_burst'
    })
    expect(await s.isLoopGuardOpen('slack:C1:dm')).toBe(true)
    await s.close()
  })

  it('charges one message once however many agents admit it', async () => {
    const s = await LocalStore.open(dbPath())
    const limits = { windowMs: 1_000, maxTotal: 100, maxAutomatic: 2 }

    for (const at of [100, 101, 102]) {
      expect(await s.recordLoopGuardTurn('slack:C1:top-level', 'post-1', at, true, limits)).toMatchObject({
        allowed: true,
        totalCount: 1,
        automaticCount: 1
      })
    }
    // The key is per scope: the same id in another conversation is its own charge.
    expect(await s.recordLoopGuardTurn('slack:C2:top-level', 'post-1', 103, true, limits)).toMatchObject({
      automaticCount: 1
    })
    expect((await s.recordLoopGuardTurn('slack:C1:top-level', 'post-2', 200, true, limits)).allowed).toBe(true)
    expect(await s.recordLoopGuardTurn('slack:C1:top-level', 'post-3', 300, true, limits)).toMatchObject({
      allowed: false,
      trippedNow: true,
      reason: 'automatic_turn_burst'
    })
    // The other agents admitting the tripping message are refused without a second trip.
    expect(await s.recordLoopGuardTurn('slack:C1:top-level', 'post-3', 301, true, limits)).toMatchObject({
      allowed: false,
      trippedNow: false,
      automaticCount: 3
    })
    // So is an agent still admitting a message counted before the trip.
    expect((await s.recordLoopGuardTurn('slack:C1:top-level', 'post-1', 302, true, limits)).allowed).toBe(false)
    await s.close()
  })

  it('charges a message again once its window has passed', async () => {
    const s = await LocalStore.open(dbPath())
    const limits = { windowMs: 1_000, maxTotal: 100, maxAutomatic: 100 }
    await s.recordLoopGuardTurn('slack:C1:T1', 'post-1', 100, true, limits)
    expect(await s.recordLoopGuardTurn('slack:C1:T1', 'post-1', 1_100, true, limits)).toMatchObject({
      totalCount: 1,
      automaticCount: 1
    })
    expect(await s.getLoopGuard('slack:C1:T1')).toMatchObject({ windowStartedAt: 1_100 })
    await s.close()
  })

  it('uses the total-rate backstop even when every turn is classified as human', async () => {
    const s = await LocalStore.open(dbPath())
    const limits = { windowMs: 1_000, maxTotal: 2, maxAutomatic: 100 }

    expect((await s.recordLoopGuardTurn('slack:C1:dm', 'm7', 100, false, limits)).allowed).toBe(true)
    expect((await s.recordLoopGuardTurn('slack:C1:dm', 'm8', 200, false, limits)).allowed).toBe(true)
    expect(await s.recordLoopGuardTurn('slack:C1:dm', 'm9', 300, false, limits)).toMatchObject({
      allowed: false,
      trippedNow: true,
      totalCount: 3,
      reason: 'turn_rate_burst'
    })
    await s.close()
  })

  it('keeps an opened circuit latched across database reopen until explicitly reset', async () => {
    const path = dbPath()
    const first = await LocalStore.open(path)
    expect(await first.tripLoopGuard('slack:C1:dm', 123, 'malformed_platform_event')).toMatchObject({
      allowed: false,
      trippedNow: true,
      reason: 'malformed_platform_event'
    })
    await first.close()

    const second = await LocalStore.open(path)
    expect(await second.isLoopGuardOpen('slack:C1:dm')).toBe(true)
    expect(await second.getLoopGuard('slack:C1:dm')).toMatchObject({
      trippedAt: 123,
      reason: 'malformed_platform_event'
    })
    // A later trip does not replace the original root cause or silently reopen it.
    expect(await second.tripLoopGuard('slack:C1:dm', 999, 'later_reason')).toMatchObject({
      trippedNow: false,
      reason: 'malformed_platform_event'
    })
    expect(await second.resetLoopGuard('slack:C1:dm')).toBe(true)
    expect(await second.isLoopGuardOpen('slack:C1:dm')).toBe(false)
    expect(await second.resetLoopGuard('slack:C1:dm')).toBe(false)
    await second.close()
  })

  it('prunes only inactive counters while retaining latched incidents', async () => {
    const s = await LocalStore.open(dbPath())
    const limits = { windowMs: 1_000, maxTotal: 100, maxAutomatic: 100 }
    await s.recordLoopGuardTurn('recent-boundary', 'm10', 0, true, limits)
    await s.recordLoopGuardTurn('recent-boundary', 'm11', 900, false, limits) // automatic window refreshed
    await s.tripLoopGuard('latched', 0, 'incident')

    await s.recordLoopGuardTurn('other', 'm12', 1_001, false, limits)
    expect(await s.getLoopGuard('recent-boundary')).toBeDefined()
    expect(await s.getLoopGuard('latched')).toBeDefined()

    await s.recordLoopGuardTurn('new-window', 'm13', 2_001, false, limits)
    expect(await s.getLoopGuard('recent-boundary')).toBeUndefined()
    expect(await s.getLoopGuard('latched')).toMatchObject({ reason: 'incident' })
    await s.close()
  })
})

describe('LocalStore loop guard on a shared pool store (#1038)', () => {
  const limits = { windowMs: 10_000, maxTotal: 100, maxAutomatic: 100 }

  it('sums every member’s charge exactly, including a write that lands mid-charge', async () => {
    const { a, b, close } = await pool()
    // A charges while B charges: an absolute upsert derived from a prior read drops B's turn.
    interleaveLoopGuardWrite(a, async () => {
      await b.recordLoopGuardTurn('slack:C1:T1', 'm14', 100, true, limits)
    })
    expect(await a.recordLoopGuardTurn('slack:C1:T1', 'm15', 100, true, limits)).toMatchObject({
      allowed: true,
      totalCount: 2,
      automaticCount: 2
    })
    for (let i = 0; i < 8; i++)
      await (i % 2 === 0 ? a : b).recordLoopGuardTurn('slack:C1:T1', `burst-${i}`, 200 + i, true, limits)
    expect(await a.getLoopGuard('slack:C1:T1')).toMatchObject({ totalCount: 10, automaticCount: 10 })
    await close()
  })

  it('counts a message once when two members admit it for different agents', async () => {
    const { a, b, close } = await pool()
    interleaveLoopGuardWrite(a, async () => {
      await b.recordLoopGuardTurn('slack:C1:T1', 'post-1', 100, true, limits)
    })
    await a.recordLoopGuardTurn('slack:C1:T1', 'post-1', 100, true, limits)
    expect(await a.getLoopGuard('slack:C1:T1')).toMatchObject({ totalCount: 1, automaticCount: 1 })
    await close()
  })

  it('elects exactly one member to own the trip’s side effects', async () => {
    const { a, b, close } = await pool()
    const burst = { windowMs: 10_000, maxTotal: 1, maxAutomatic: 100 }
    await a.recordLoopGuardTurn('slack:C1:T1', 'm17', 100, false, burst)
    // Both members exceed the budget in the same window; only the winner runs the trip.
    interleaveLoopGuardWrite(a, async () => {
      expect(await b.recordLoopGuardTurn('slack:C1:T1', 'm18', 100, false, burst)).toMatchObject({
        allowed: false,
        trippedNow: true,
        reason: 'turn_rate_burst'
      })
    })
    expect(await a.recordLoopGuardTurn('slack:C1:T1', 'm19', 100, false, burst)).toMatchObject({
      allowed: false,
      trippedNow: false,
      reason: 'turn_rate_burst'
    })
    expect(await a.getLoopGuard('slack:C1:T1')).toMatchObject({ totalCount: 2, trippedAt: 100 })
    // A concurrent structural trip is elected the same way.
    expect((await a.tripLoopGuard('slack:C2:T2', 7, 'malformed_platform_event')).trippedNow).toBe(true)
    expect(await b.tripLoopGuard('slack:C2:T2', 9, 'malformed_platform_event')).toMatchObject({
      trippedNow: false,
      reason: 'malformed_platform_event'
    })
    expect(await b.getLoopGuard('slack:C2:T2')).toMatchObject({ trippedAt: 7 })
    await close()
  })

  it('never recharges a latched scope, whichever member reads it', async () => {
    const { a, b, close } = await pool()
    await a.recordLoopGuardTurn('slack:C1:T1', 'm20', 100, true, limits)
    await a.tripLoopGuard('slack:C1:T1', 150, 'incident')
    expect(await b.recordLoopGuardTurn('slack:C1:T1', 'm21', 200, true, limits)).toMatchObject({
      allowed: false,
      trippedNow: false,
      totalCount: 1,
      reason: 'incident'
    })
    expect(await a.getLoopGuard('slack:C1:T1')).toMatchObject({ totalCount: 1, trippedAt: 150, reason: 'incident' })
    await close()
  })
})

describe('loop guard charges across dedicated bots', () => {
  const limits = {
    windowMs: LOOP_GUARD_WINDOW_MS,
    maxTotal: MAX_TOTAL_TURNS_PER_WINDOW,
    maxAutomatic: MAX_AUTOMATIC_TURNS_PER_WINDOW
  }
  // Five agents, each on an app of its own: every one receives the channel event on its own connection.
  const BOTS = ['slack:bot-1', 'slack:bot-2', 'slack:bot-3', 'slack:bot-4', 'slack:bot-5']

  /** One bot's copy of a post by another app. A post is a root when `thread` is its own ts. */
  function botPost(transportScope: string, ts: string, over: Partial<NormalizedMessage> = {}): NormalizedMessage {
    return {
      msgId: `slack:C1:${ts}`,
      traceId: ts,
      source: 'user',
      platform: 'slack',
      channel: 'C1',
      thread: ts,
      sender: { id: 'B-FEED', isBot: true },
      text: 'feed post',
      mentionedBots: [],
      isDm: false,
      transportScope,
      ...over
    }
  }

  /** Charge a message exactly as admission does, with the scope and key the daemon derives from it. */
  async function admit(s: LocalStore, msg: NormalizedMessage, at: number) {
    return await s.recordLoopGuardTurn(
      loopGuardScope(msg),
      loopGuardChargeKey(msg),
      at,
      !isTrustedHumanTurn(msg),
      limits
    )
  }

  it('counts a top-level post once when every bot in the channel receives it', async () => {
    const s = await LocalStore.open(dbPath())
    for (const [i, bot] of BOTS.entries()) {
      expect(await admit(s, botPost(bot, '100.000001'), 100 + i)).toMatchObject({
        allowed: true,
        totalCount: 1,
        automaticCount: 1
      })
    }
    for (const [i, bot] of BOTS.entries()) {
      expect(await admit(s, botPost(bot, '100.000002'), 200 + i)).toMatchObject({
        allowed: true,
        totalCount: 2,
        automaticCount: 2
      })
    }
    expect(await s.isLoopGuardOpen('slack:C1:top-level')).toBe(false)
    await s.close()
  })

  it('still opens on the ninth distinct automatic post, whichever bot admits it first', async () => {
    const s = await LocalStore.open(dbPath())
    for (let n = 1; n <= MAX_AUTOMATIC_TURNS_PER_WINDOW; n++) {
      for (const [i, bot] of BOTS.entries()) {
        expect(await admit(s, botPost(bot, `100.00000${n}`), n * 10 + i)).toMatchObject({
          allowed: true,
          automaticCount: n
        })
      }
    }
    expect(await s.isLoopGuardOpen('slack:C1:top-level')).toBe(false)
    expect(await admit(s, botPost(BOTS[3]!, '100.000009'), 100)).toMatchObject({
      allowed: false,
      trippedNow: true,
      automaticCount: MAX_AUTOMATIC_TURNS_PER_WINDOW + 1,
      reason: 'automatic_turn_burst'
    })
    // The other bots' copies of the tripping post are refused without a second trip.
    expect(await admit(s, botPost(BOTS[0]!, '100.000009'), 101)).toMatchObject({ allowed: false, trippedNow: false })
    expect(await s.isLoopGuardOpen('slack:C1:top-level')).toBe(true)
    await s.close()
  })

  it('charges the same timestamp in another channel separately', async () => {
    const s = await LocalStore.open(dbPath())
    const inC2 = (bot: string) => botPost(bot, '100.000001', { msgId: 'slack:C2:100.000001', channel: 'C2' })
    expect(loopGuardChargeKey(botPost(BOTS[0]!, '100.000001'))).toBe(
      loopGuardChargeKey(botPost(BOTS[1]!, '100.000001'))
    )
    expect(loopGuardChargeKey(botPost(BOTS[0]!, '100.000001'))).not.toBe(loopGuardChargeKey(inC2(BOTS[0]!)))
    for (const bot of BOTS) await admit(s, botPost(bot, '100.000001'), 100)
    for (const bot of BOTS) await admit(s, inC2(bot), 100)
    expect(await s.getLoopGuard('slack:C1:top-level')).toMatchObject({ totalCount: 1, automaticCount: 1 })
    expect(await s.getLoopGuard('slack:C2:top-level')).toMatchObject({ totalCount: 1, automaticCount: 1 })
    await s.close()
  })

  it('leaves a thread reply on its own bot-scoped circuit and key', async () => {
    const s = await LocalStore.open(dbPath())
    const reply = (bot: string, ts: string) => botPost(bot, ts, { thread: '100.000001' })
    expect(loopGuardScope(reply(BOTS[0]!, '100.000002'))).toBe('slack:C1:100.000001:slack:bot-1')
    expect(loopGuardChargeKey(reply(BOTS[0]!, '100.000002'))).toBe('slack:bot-1\u001fslack:C1:100.000002')
    // Each bot's thread circuit counts its own copy; one bot's redelivery does not count twice.
    for (const bot of BOTS.slice(0, 2)) {
      expect(await admit(s, reply(bot, '100.000002'), 100)).toMatchObject({ totalCount: 1, automaticCount: 1 })
      expect(await admit(s, reply(bot, '100.000002'), 101)).toMatchObject({ totalCount: 1, automaticCount: 1 })
      expect(await admit(s, reply(bot, '100.000003'), 102)).toMatchObject({ totalCount: 2, automaticCount: 2 })
    }
    expect(await s.getLoopGuard('slack:C1:top-level')).toBeUndefined()
    await s.close()
  })
})
