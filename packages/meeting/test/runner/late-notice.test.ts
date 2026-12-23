import { describe, expect, it } from 'vitest'
import { LATE_EVERY_MS, LATE_SETTLE_MS, LateNotice } from '../../src/runner/late-notice.js'

/** When the line is posted, in seconds, over reads every 10 s of who `at` says is there. */
function posts(
  at: (second: number) => string[] | null,
  seconds: number,
  setup = (late: LateNotice) => late.posted(at(0), 0)
) {
  const late = new LateNotice()
  setup(late)
  const out: number[] = []
  for (let s = 10; s <= seconds; s += 10) {
    if (!late.due(at(s), s * 1000)) continue
    out.push(s)
    late.posted(at(s), s * 1000)
  }
  return out
}

describe('the joining line for people who join later (§6)', () => {
  it('waits for people joining together, and at least five minutes between posts however many come', () => {
    expect(posts((s) => ['Ana', ...(s >= 600 ? ['Bo'] : []), ...(s >= 620 ? ['Cy'] : [])], 1800)).toEqual([630])
    // Somebody new every 40 seconds for an hour.
    const busy = posts((s) => Array.from({ length: Math.floor(s / 40) }, (_, i) => `P${i}`), 3600)
    expect(busy).toHaveLength(12)
    busy.slice(1).forEach((s, i) => expect((s - busy[i]!) * 1000).toBeGreaterThanOrEqual(LATE_EVERY_MS))
  })

  it('takes one who comes back as nobody new, and a second person of the same name as new', () => {
    expect(posts((s) => (s % 600 < 300 ? ['Ana', 'Bo'] : ['Bo']), 3600)).toEqual([])
    expect(posts((s) => (s >= 600 ? ['Ana', 'Ana'] : ['Ana']), 1800)).toEqual([600 + LATE_SETTLE_MS / 1000])
  })

  it('posts nothing for one who left again at once', () => {
    expect(posts((s) => (s >= 600 && s < 630 ? ['Ana', 'Bo'] : ['Ana']), 1800)).toEqual([])
  })

  it('counts the wait for each person, not from one who left in the meantime', () => {
    const at = (s: number) => ['Ana', ...(s >= 600 && s < 630 ? ['Bo'] : []), ...(s >= 620 ? ['Cy'] : [])]
    expect(posts(at, 1800)).toEqual([650])
  })

  it('needs the list, and takes the first one read after the post as who had the line', () => {
    expect(posts(() => null, 1800)).toEqual([])
    expect(posts((s) => (s < 600 ? null : s < 900 ? ['Ana', 'Bo'] : ['Ana', 'Bo', 'Cy']), 1800)).toEqual([930])
  })

  it('posts nothing where the first line was not posted or chat is off', () => {
    const joins = (s: number) => (s >= 600 ? ['Ana', 'Bo'] : ['Ana'])
    expect(posts(joins, 1800, () => undefined)).toEqual([])
    expect(posts(joins, 1800, (late) => (late.posted(['Ana'], 0), late.failed(true)))).toEqual([])
  })
})
