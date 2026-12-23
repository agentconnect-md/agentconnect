// What the runner logs about load in a call: the container's processor use and throttling, and how much of the wall clock each audio receiver played. Numbers only.
import { readFileSync } from 'node:fs'
import type { ReceiverStats } from '../speaker-script.js'

const CPU_STAT = '/sys/fs/cgroup/cpu.stat'
/** The rate WebRTC counts Opus samples at. */
const STATS_RATE = 48

/** The container's own cgroup counters; undefined where there are none, as outside a Linux container. */
export function readCpuStat(): string | undefined {
  try {
    return readFileSync(CPU_STAT, 'utf8')
  } catch {
    return undefined
  }
}

interface Cpu {
  at: number
  usage: number
  periods: number
  throttled: number
  throttledUs: number
}

/** Turns running counters into what happened since the last reading. */
export class LoadMeter {
  private cpu: Cpu | undefined
  private receivers = new Map<number, ReceiverStats>()

  constructor(private readonly cpuStat: () => string | undefined = readCpuStat) {}

  read(now: number, receivers: readonly ReceiverStats[]): Record<string, unknown> {
    const last = this.cpu
    this.cpu = parse(this.cpuStat(), now)
    const audio = receivers.flatMap((r) => {
      const before = this.receivers.get(r.i)
      const ms = before ? r.at - before.at : 0
      // Nothing new from the page, a receiver it had not listed before, or one that counts anew.
      if (!before || ms <= 0 || r.received < before.received) return []
      const since = (key: 'received' | 'concealed' | 'removed' | 'inserted') =>
        Math.round((r[key] - before[key]) / STATS_RATE)
      return [
        {
          i: r.i,
          ms: Math.round(ms),
          played: since('received'),
          concealed: since('concealed'),
          removed: since('removed'),
          inserted: since('inserted')
        }
      ]
    })
    this.receivers = new Map(receivers.map((r) => [r.i, r]))
    return { ...(last && this.cpu && this.cpu.at > last.at ? used(last, this.cpu) : {}), audio }
  }
}

function parse(text: string | undefined, at: number): Cpu | undefined {
  const values = new Map(text?.split('\n').map((line) => line.split(' ') as [string, string]))
  const number = (key: string) => Number(values.get(key) ?? 0)
  if (!values.has('usage_usec')) return undefined
  return {
    at,
    usage: number('usage_usec'),
    periods: number('nr_periods'),
    throttled: number('nr_throttled'),
    throttledUs: number('throttled_usec')
  }
}

function used(from: Cpu, to: Cpu): Record<string, number> {
  const ms = to.at - from.at
  return {
    ms,
    cores: Math.round((to.usage - from.usage) / 10 / ms) / 100,
    periods: to.periods - from.periods,
    throttled: to.throttled - from.throttled,
    // Summed over the container's threads, so it can pass the wall clock.
    throttledMs: Math.round((to.throttledUs - from.throttledUs) / 1000)
  }
}
