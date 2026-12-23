// What a browser container has left while shared screens are recorded (google-meeting-service.md §7.6, "Sound comes first").
import { readFileSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import type { ReceiverStats } from '../speaker-script.js'

/** The least share of the sound the browser must play over the window. */
export const PLAYED_MIN = 0.95
export const SOUND_WINDOW_MS = 30_000
/** The most of the container's memory in use. */
export const MEMORY_MAX = 0.8
export const DISK_FREE_MIN = 1024 ** 3
/** The rate WebRTC counts Opus samples at, per millisecond. */
const STATS_RATE = 48

/** The share of the last window's sound the browser played, over its audio receivers; undefined until a whole window was seen. */
export class PlayedSound {
  private readings: ReceiverStats[][] = []

  /** Forgets what was seen, as the window must not reach back before recording began. */
  reset(): void {
    this.readings = []
  }

  read(receivers: readonly ReceiverStats[]): number | undefined {
    const now = latest(receivers)
    const last = this.readings.at(-1)
    if (now > -Infinity && (!last || now > latest(last))) this.readings.push([...receivers])
    while (this.readings.length > 2 && now - latest(this.readings[1]!) >= SOUND_WINDOW_MS) this.readings.shift()
    const first = this.readings[0]
    if (!first || now - latest(first) < SOUND_WINDOW_MS) return undefined
    const shares = this.readings.at(-1)!.flatMap((r) => {
      const before = first.find((b) => b.i === r.i)
      const ms = before ? r.at - before.at : 0
      return before && ms > 0 && r.received >= before.received ? [(r.received - before.received) / STATS_RATE / ms] : []
    })
    return shares.length ? shares.reduce((a, b) => a + b, 0) / shares.length : undefined
  }
}

const latest = (receivers: readonly ReceiverStats[]): number => Math.max(...receivers.map((r) => r.at))

/** The share of the container's memory in use, without the file cache it can give back; undefined where there is no limit to read. */
export function memoryUsed(root = '/sys/fs/cgroup'): number | undefined {
  try {
    const read = (file: string) => readFileSync(`${root}/${file}`, 'utf8')
    const max = Number(read('memory.max'))
    const cache = Number(/^inactive_file (\d+)$/m.exec(read('memory.stat'))?.[1] ?? 0)
    const used = (Number(read('memory.current')) - cache) / max
    return Number.isFinite(used) ? used : undefined
  } catch {
    return undefined
  }
}

/** The free bytes of the disk a directory is on; undefined when it cannot be read. */
export async function diskFree(dir: string): Promise<number | undefined> {
  try {
    const { bavail, bsize } = await statfs(dir)
    return bavail * bsize
  } catch {
    return undefined
  }
}
