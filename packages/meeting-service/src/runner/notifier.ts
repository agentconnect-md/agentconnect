// Kicks between replicas (§5.2): a Postgres NOTIFY names a slot, and the replica holding its socket sends what is pending.
import { SlotAudioTurn, SlotScreenTurn } from '@agentconnect.md/protocol'
import pg from 'pg'

export interface SlotKick {
  podId: string
  slot: number
  // Uses of a switch, sent to the runner at once and dropped where no replica holds its socket: a late one could undo a newer one (§7.6).
  screen?: SlotScreenTurn
  audio?: SlotAudioTurn
}

export interface Notifier {
  publish(kick: SlotKick): Promise<void>
  subscribe(handler: (kick: SlotKick) => void): Promise<() => Promise<void>>
  close(): Promise<void>
}

export const CHANNEL = 'meeting_runner'
/** The listener's application name, which tells the scheduler that a meeting-api replica is up (§5.3). */
export const API_LISTENER = 'meeting-api-runner'

const parse = (payload: string | undefined): SlotKick | null => {
  try {
    const value = JSON.parse(payload ?? '') as Partial<SlotKick>
    if (typeof value.podId !== 'string' || !Number.isInteger(value.slot)) return null
    const screen = SlotScreenTurn.safeParse(value.screen)
    const audio = SlotAudioTurn.safeParse(value.audio)
    return {
      podId: value.podId,
      slot: value.slot!,
      ...(screen.success ? { screen: screen.data } : {}),
      ...(audio.success ? { audio: audio.data } : {})
    }
  } catch {
    return null
  }
}

/** LISTEN on one dedicated connection, NOTIFY through the pool; a dropped listener reconnects, and a kick lost meanwhile costs a reconnect's resend. */
export function pgNotifier(connectionString: string, log: (event: string) => void = () => undefined): Notifier {
  const pool = new pg.Pool({ connectionString, max: 2 })
  return {
    async publish(kick) {
      await pool.query('SELECT pg_notify($1, $2)', [CHANNEL, JSON.stringify(kick)])
    },
    async subscribe(handler) {
      let client: pg.Client | undefined
      let stopped = false
      // A reconnect that fails is tried again until it holds; kicks missed meanwhile are caught up on the runners' heartbeats.
      const retry = (): void => {
        if (!stopped) setTimeout(() => void connect().catch(retry), 1000)
      }
      const connect = async (): Promise<void> => {
        if (stopped) return
        const next = new pg.Client({ connectionString, application_name: API_LISTENER })
        next.on('notification', (msg) => {
          const kick = parse(msg.payload)
          if (kick) handler(kick)
        })
        let lost = false
        next.on('error', () => {
          if (lost) return
          lost = true
          log('notifier-lost')
          void next.end().catch(() => undefined)
          retry()
        })
        try {
          await next.connect()
          await next.query(`LISTEN ${CHANNEL}`)
        } catch (error) {
          lost = true
          void next.end().catch(() => undefined)
          throw error
        }
        client = next
      }
      await connect()
      return async () => {
        stopped = true
        await client?.end().catch(() => undefined)
      }
    },
    async close() {
      await pool.end().catch(() => undefined)
    }
  }
}

/** One process's notifier, for tests and a single replica. */
export function memoryNotifier(): Notifier {
  const handlers = new Set<(kick: SlotKick) => void>()
  return {
    async publish(kick) {
      for (const handler of handlers) queueMicrotask(() => handler(kick))
    },
    async subscribe(handler) {
      handlers.add(handler)
      return async () => {
        handlers.delete(handler)
      }
    },
    async close() {
      handlers.clear()
    }
  }
}
