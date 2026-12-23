import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { diskFree, memoryUsed, PlayedSound } from '../../src/runner/resources.js'

// One receiver that played `share` of the time up to `at`.
const reading = (i: number, at: number, share: number) => ({
  i,
  at,
  received: at * 48 * share,
  concealed: 0,
  removed: 0,
  inserted: 0
})

describe('what is left for video (§7.6)', () => {
  it('tells the share of the sound played once it saw 30 seconds, over all receivers', () => {
    const sound = new PlayedSound()
    for (let at = 0; at < 30_000; at += 2000)
      expect(sound.read([reading(0, at, 1), reading(1, at, 0.8)])).toBeUndefined()
    expect(sound.read([reading(0, 30_000, 1), reading(1, 30_000, 0.8)])).toBeCloseTo(0.9)
    sound.reset()
    expect(sound.read([reading(0, 32_000, 1)])).toBeUndefined()
  })

  it('forgets what is older than the window, and a receiver that counts anew', () => {
    const sound = new PlayedSound()
    let played = 0
    let last: number | undefined
    for (let at = 0; at <= 90_000; at += 2000) {
      played += at > 40_000 ? 2000 : 1000
      last = sound.read([{ ...reading(0, at, 1), received: played * 48 }])
    }
    expect(last).toBeCloseTo(1)
    expect(sound.read([{ ...reading(0, 92_000, 1), received: 0 }])).toBeUndefined()
  })

  it('reads the memory in use without the file cache, and the free disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cgroup-'))
    try {
      expect(memoryUsed(dir)).toBeUndefined()
      writeFileSync(join(dir, 'memory.current'), '900\n')
      writeFileSync(join(dir, 'memory.stat'), 'anon 500\ninactive_file 400\n')
      writeFileSync(join(dir, 'memory.max'), 'max\n')
      expect(memoryUsed(dir)).toBeUndefined()
      writeFileSync(join(dir, 'memory.max'), '1000\n')
      expect(memoryUsed(dir)).toBeCloseTo(0.5)
      expect(await diskFree(dir)).toBeGreaterThan(0)
      expect(await diskFree(join(dir, 'gone'))).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
