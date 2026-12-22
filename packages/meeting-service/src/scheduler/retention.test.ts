import { describe, expect, it } from 'vitest'
import { memoryObjectStore } from '../files/object-store.js'
import { backstopDays, cutoffs, deleteAll, due, judgeLifecycle, keptExpiryDays, Retention } from './retention.js'

const DAY = 86_400_000
const now = new Date('2026-12-17T12:00:00Z')
const rules = (...days: [prefix: string, days: number][]) =>
  `<LifecycleConfiguration>${days.map(([prefix, d]) => `<Rule><ID>r</ID><Filter><Prefix>${prefix}</Prefix></Filter><Status>Enabled</Status><Expiration><Days>${d}</Days></Expiration></Rule>`).join('')}</LifecycleConfiguration>`

describe('the retention cut-offs (§10.4)', () => {
  it('keeps tickets an hour past expiry, audit for its setting, purged rows 90 days and usage a year', () => {
    const cut = cutoffs(now, { auditRetentionDays: 365 })
    expect(now.getTime() - cut.tickets.getTime()).toBe(3_600_000)
    expect(now.getTime() - cut.audit.getTime()).toBe(365 * DAY)
    expect(now.getTime() - cut.purgedRows.getTime()).toBe(90 * DAY)
    expect(now.getTime() - cut.usage.getTime()).toBe(365 * DAY)
    expect(now.getTime() - cut.behind.getTime()).toBe(DAY)
    expect(now.getTime() - cutoffs(now, { auditRetentionDays: 30 }).audit.getTime()).toBe(30 * DAY)
  })

  it('runs a job never run at once, then again only after its interval', () => {
    expect(due(undefined, DAY, now)).toBe(true)
    expect(due(now.getTime() - DAY + 1, DAY, now)).toBe(false)
    expect(due(now.getTime() - DAY, DAY, now)).toBe(true)
  })
})

const tagged = (prefix: string, value: string, d: number) =>
  `<LifecycleConfiguration><Rule><ID>t</ID><Filter><And><Prefix>${prefix}</Prefix><Tag><Key>ac-cache</Key><Value>${value}</Value></Tag></And></Filter><Status>Enabled</Status><Expiration><Days>${d}</Days></Expiration></Rule></LifecycleConfiguration>`
const TAGS = [{ key: 'ac-cache', value: 'unreferenced' }]

describe("a purge's object deletes", () => {
  const keys = Array.from({ length: 50 }, (_, i) => `org/m/parts/audio-1/${String(i + 1).padStart(5, '0')}`)

  it('deletes every key with at most the given number in flight', async () => {
    const store = memoryObjectStore()
    for (const key of keys) store.objects.set(key, Buffer.from('x'))
    let inFlight = 0
    let peak = 0
    const remove = store.delete.bind(store)
    store.delete = async (key) => {
      peak = Math.max(peak, ++inFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      inFlight--
      await remove(key)
    }
    await deleteAll(store, keys, 16)
    expect(store.objects.size).toBe(0)
    expect(peak).toBe(16)
  })

  it('rejects on the first failure and starts no delete after it', async () => {
    const store = memoryObjectStore()
    const started: string[] = []
    store.delete = async (key) => {
      started.push(key)
      await new Promise((resolve) => setTimeout(resolve, 1))
      if (key === keys[3]) throw new Error('refused')
    }
    await expect(deleteAll(store, keys, 4)).rejects.toThrow('refused')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(started.length).toBeLessThan(10)
  })
})

describe('the bucket lifecycle check with tagged objects (§10.4)', () => {
  it('accepts a rule on their tag at retention alone, a test-only trade', () => {
    expect(backstopDays(7, TAGS)).toBe(7)
    expect(backstopDays(7)).toBe(8)
    expect(judgeLifecycle(tagged('agentconnect/src/', 'unreferenced', 7), 'agentconnect/src/m/', 7, TAGS)).toEqual({
      ok: true,
      days: 7
    })
  })

  it('ignores a rule on another tag value, and the tag rule when objects are untagged', () => {
    expect(judgeLifecycle(tagged('agentconnect/src/', 'pending', 2), 'agentconnect/src/m/', 7, TAGS)).toMatchObject({
      problem: 'missing',
      want: 7
    })
    expect(judgeLifecycle(tagged('agentconnect/src/', 'unreferenced', 7), 'agentconnect/src/m/', 7)).toMatchObject({
      problem: 'missing',
      want: 8
    })
  })
})

describe('the bucket lifecycle check (§10.4)', () => {
  it('accepts a rule of retention plus one day on the prefix or above it', () => {
    expect(judgeLifecycle(rules(['meetings/', 8]), 'meetings/', 7)).toEqual({ ok: true, days: 8 })
    expect(judgeLifecycle(rules(['', 8]), 'meetings/', 7)).toEqual({ ok: true, days: 8 })
  })

  it('reports a bucket with no rule, or none for the prefix, as missing', () => {
    expect(judgeLifecycle(null, 'meetings/', 7)).toEqual({ ok: false, level: 'error', problem: 'missing', want: 8 })
    expect(judgeLifecycle(rules(['artifacts/', 8]), 'meetings/', 7)).toMatchObject({ problem: 'missing' })
  })

  it('reports a rule that deletes content before retention ends as an error, and a late one as a warning', () => {
    expect(judgeLifecycle(rules(['meetings/', 7]), 'meetings/', 7)).toEqual({
      ok: false,
      level: 'error',
      problem: 'too_short',
      days: 7,
      want: 8
    })
    expect(judgeLifecycle(rules(['meetings/', 30], ['meetings/org/', 2]), 'meetings/', 7)).toMatchObject({
      level: 'error',
      problem: 'too_short',
      days: 2
    })
    expect(judgeLifecycle(rules(['meetings/', 30]), 'meetings/', 7)).toEqual({
      ok: false,
      level: 'warn',
      problem: 'too_long',
      days: 30,
      want: 8
    })
  })
})

describe('the bucket lifecycle check with kept recordings (§7.3, §10.4)', () => {
  const KEPT = [{ key: 'ac-cache', value: 'live' }]
  const check = async (xml: string, keptTags = KEPT) => {
    const store = memoryObjectStore()
    store.lifecycle = xml
    const retention = new Retention({
      prisma: {} as never,
      clock: { now: () => now },
      store,
      options: { retentionDays: 7, auditRetentionDays: 365, prefix: 'agentconnect/src/m/', tags: TAGS, keptTags }
    })
    return retention.checkBucketLifecycle()
  }

  it('accepts tag rules that never expire the kept tag', async () => {
    expect(keptExpiryDays(tagged('agentconnect/src/', 'unreferenced', 7), 'agentconnect/src/m/', KEPT)).toBeUndefined()
    expect(await check(tagged('agentconnect/src/', 'unreferenced', 7))).toEqual({ ok: true, days: 7 })
  })

  it('reports a rule that would expire a kept recording, such as a rule on the prefix alone', async () => {
    const both = tagged('agentconnect/src/', 'unreferenced', 7).replace(
      '</LifecycleConfiguration>',
      '<Rule><ID>p</ID><Filter><Prefix>agentconnect/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>30</Days></Expiration></Rule></LifecycleConfiguration>'
    )
    expect(await check(both)).toEqual({ ok: false, level: 'error', problem: 'kept_expires', days: 30, want: 7 })
    expect(await check(both, [])).toEqual({ ok: true, days: 7 })
  })
})
