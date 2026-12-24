// What reached the runner of the call's chat, counted by route for the log and never kept (google-meeting-service.md §7.6).
import { chatFacts, type MeetDevice } from '../meet-devices.js'

/** How messages came: on Meet's data channel, or in an answer of its list call. */
export type ChatRoute = 'channel' | 'list'

/** The messages of one route by whose they are, how many of the others' senders have a name, and how many of theirs carry a time. */
export interface RouteCount {
  own: number
  others: number
  unknown: number
  named: number
  timed: number
}

// Message ids remembered so that a list given anew counts nothing twice.
const IDS_MAX = 1000

export class ChatCount {
  private readonly ids = new Set<string>()
  private readonly routes: Partial<Record<ChatRoute, RouteCount>> = {}
  private readonly sections: Record<ChatRoute, Record<string, number>> = { channel: {}, list: {} }

  /** One message of a route; its text is not read. */
  add(route: ChatRoute, sent: Uint8Array, now: number, device: (id: string) => MeetDevice | undefined): void {
    const { id, sender, timed } = chatFacts(sent, now)
    const key = `${route} ${id}`
    if (id && (this.ids.has(key) || this.ids.size >= IDS_MAX)) return
    if (id) this.ids.add(key)
    const count = (this.routes[route] ??= { own: 0, others: 0, unknown: 0, named: 0, timed: 0 })
    const from = sender ? device(sender) : undefined
    if (from?.self) {
      count.own++
      return
    }
    count[sender ? 'others' : 'unknown']++
    if (from?.name) count.named++
    if (timed) count.timed++
  }

  /** Counts the parts of the call that a message or an answer carried, by Meet's field numbers. */
  carried(route: ChatRoute, sections: number[]): void {
    for (const no of sections) this.sections[route][no] = (this.sections[route][no] ?? 0) + 1
  }

  /** The counts so far. */
  read() {
    return { ...this.routes, sections: this.sections }
  }
}
