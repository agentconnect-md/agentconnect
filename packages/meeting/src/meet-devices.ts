// Meet's participant data (google-meeting-service.md §7.2): who each media stream belongs to, read from protobuf Meet does not publish.

/** A participant's device: a person in the call, or the screen share of `parentDeviceId`; `name` is empty when Meet gave none. */
export interface MeetDevice {
  deviceId: string
  name: string
  parentDeviceId?: string
  // The browser's own participant.
  self?: boolean
  // Meet's status of the device: 1 in the call, 3 waiting to be let in, 6 gone, 7 removed.
  status?: number
  // What Meet says of who this is, by its own names; only the fields that are there.
  marks?: DeviceMarks
}

/** The fields that may say whether a person is from outside, as raw numbers; `details` is only whether they are there, as they can hold an address. */
export type DeviceMarks = Partial<
  Record<'guest' | 'clientType' | 'anonymous' | 'host' | 'knockWarning' | 'role' | 'trust' | 'details', number>
>

/** The status of a device in the call. */
export const IN_CALL = 1
/** The statuses of a device no longer in the call: gone, removed. */
export const LEFT: ReadonlySet<number> = new Set([6, 7])

/** A media stream of a device; a contributing source on a receiver names a stream. */
export interface MeetStream {
  streamId: string
  deviceId: string
}

export interface MeetDirectory {
  devices: MeetDevice[]
  streams: MeetStream[]
}

const NAME_MAX = 256
// The longest text looked for by its content, in bytes.
const TEXT_MAX = 128
const DAY_MS = 86_400_000
const DEVICE_ID = /^[\w/-]*\bdev(ices)?\/[\w-]+$/

interface Field {
  no: number
  wire: number
  int?: bigint
  bytes?: Uint8Array
}

/** The fields of one protobuf message; reading stops at the first malformed field. */
function fields(data: Uint8Array): Field[] {
  const out: Field[] = []
  let at = 0
  const varint = (): bigint | undefined => {
    let value = 0n
    for (let shift = 0n; at < data.length && shift < 70n; shift += 7n) {
      const byte = data[at++]!
      value |= BigInt(byte & 0x7f) << shift
      if (byte < 0x80) return value
    }
    return undefined
  }
  while (at < data.length) {
    const key = varint()
    if (key === undefined) break
    const no = Number(key >> 3n)
    const wire = Number(key & 7n)
    if (wire === 0) {
      const int = varint()
      if (int === undefined) break
      out.push({ no, wire, int })
    } else if (wire === 2) {
      const length = varint()
      if (length === undefined || at + Number(length) > data.length) break
      out.push({ no, wire, bytes: data.subarray(at, at + Number(length)) })
      at += Number(length)
    } else if (wire === 1) at += 8
    else if (wire === 5) at += 4
    else break
  }
  return out
}

const messages = (data: Uint8Array, no: number): Uint8Array[] =>
  fields(data).flatMap((f) => (f.no === no && f.bytes ? [f.bytes] : []))
const message = (data: Uint8Array, no: number): Uint8Array | undefined => messages(data, no)[0]
const NONE = new Uint8Array()
const decoder = new TextDecoder('utf-8', { fatal: false })
// A scalar given twice takes its last value, as protobuf reads it.
const int = (data: Uint8Array, no: number): number | undefined => {
  const field = fields(data)
    .filter((f) => f.no === no && f.int !== undefined)
    .at(-1)
  return field ? Number(field.int) : undefined
}
const text = (data: Uint8Array, no: number): string | undefined => {
  const bytes = message(data, no)
  // A database takes no NUL, and anybody in the call can send one.
  return bytes ? decoder.decode(bytes).replaceAll('\0', '') : undefined
}

// Read from Meet's own page code, not from an answer seen (google-meeting-service.md §7.4).
const MARK_FIELDS = {
  guest: 8,
  clientType: 11,
  anonymous: 15,
  host: 34,
  knockWarning: 36,
  role: 46,
  trust: 51
} as const
const TRUST_DETAILS = 74

function marksOf(info: Uint8Array): DeviceMarks | undefined {
  const marks: DeviceMarks = {}
  for (const [name, no] of Object.entries(MARK_FIELDS) as [keyof typeof MARK_FIELDS, number][]) {
    const value = int(info, no)
    // An enum is small; anything larger is not what the field is taken for.
    if (value !== undefined) marks[name] = value < 1000 ? value : -1
  }
  if (message(info, TRUST_DETAILS) !== undefined) marks.details = 1
  return Object.keys(marks).length ? marks : undefined
}

function device(info: Uint8Array): MeetDevice | undefined {
  const deviceId = text(info, 1)
  const name = (text(info, 2) || text(info, 29) || '').trim().slice(0, NAME_MAX)
  const status = int(info, 4)
  // A record with no name still says whether its device is in the call.
  if (!deviceId || (!name && status === undefined)) return undefined
  const parentDeviceId = text(info, 21)
  const marks = marksOf(info)
  return {
    deviceId,
    name,
    ...(parentDeviceId ? { parentDeviceId } : {}),
    ...(message(info, 7) !== undefined ? { self: true } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(marks ? { marks } : {})
  }
}

const devicesOf = (list: Uint8Array): MeetDevice[] =>
  messages(list, 2).flatMap((info) => {
    const found = device(info)
    return found ? [found] : []
  })

/** One message of the `collections` data channel, already inflated: participants who changed and the streams of their devices. */
export function readCollectionsEvent(data: Uint8Array): MeetDirectory {
  const out: MeetDirectory = { devices: [], streams: [] }
  for (const body of messages(data, 1)) {
    const wrapper = message(body, 2)
    if (!wrapper) continue
    const outputs = message(wrapper, 3)
    for (const output of outputs ? messages(outputs, 2) : []) {
      const streamId = text(output, 4)
      const deviceId = text(output, 6)
      if (streamId && deviceId) out.streams.push({ streamId, deviceId })
    }
    const users = message(wrapper, 13)
    const list = users ? message(users, 1) : undefined
    if (list) out.devices.push(...devicesOf(list))
  }
  return out
}

/** The answer of Meet's SyncMeetingSpaceCollections call: everyone in the call, 'unchanged' when Meet says so, undefined when it reads as neither. */
export function readSyncResponse(data: Uint8Array): MeetDevice[] | 'unchanged' | undefined {
  const outer = message(data, 2)
  if (!outer) return undefined
  const list = message(outer, 2)
  if (list) {
    const devices = devicesOf(list)
    return devices.length ? devices : undefined
  }
  // Unchanged is { 1: { 1: { 1: version } } } in place of the list.
  const version = message(message(outer, 1) ?? NONE, 1)
  return version && int(version, 1) !== undefined ? 'unchanged' : undefined
}

/** Where in a message a text stands that `is` accepts, as the numbers of the fields that lead to it. */
export function pathOf(data: Uint8Array, is: (text: string) => boolean, depth = 12): string | undefined {
  for (const { no, bytes } of depth > 0 ? fields(data) : []) {
    if (!bytes) continue
    if (bytes.length <= TEXT_MAX && is(decoder.decode(bytes))) return String(no)
    const rest = pathOf(bytes, is, depth - 1)
    if (rest) return `${no}.${rest}`
  }
  return undefined
}

/** The chat messages in one message of the `collections` data channel, as sent. */
export const chatRecords = (data: Uint8Array): Uint8Array[] =>
  messages(data, 1).flatMap((body) =>
    messages(message(message(message(body, 2) ?? NONE, 13) ?? NONE, 4) ?? NONE, 2).filter((sent) => message(sent, 5))
  )

/** The chat messages in an answer of the list call, taken to be built as its list of people is; not seen yet. */
export const listedChat = (data: Uint8Array): Uint8Array[] =>
  messages(message(message(data, 3) ?? NONE, 2) ?? NONE, 2).filter((sent) => message(sent, 5))

/** A chat message as Meet's data channel carries it (seen in a live call of 2026-12-24). */
export interface ChatSent {
  id?: string
  // The forms the text may have, to compare with a command.
  texts: string[]
  // What was typed, once it reads as text.
  text?: string
  // The sender's device, and the name Meet sends along.
  deviceId?: string
  name?: string
  // Meet's own time of the message.
  sentAt?: number
}

/** The chat messages in one message of the `collections` data channel. */
export function readChatMessages(data: Uint8Array): ChatSent[] {
  return chatRecords(data).map((sent) => {
    const content = message(sent, 5)!
    const id = text(sent, 1)
    const inner = text(content, 1)
    const deviceId = text(sent, 2)
    const name = text(message(sent, 8) ?? NONE, 1)
      ?.trim()
      .slice(0, NAME_MAX)
    const time = message(sent, 4) ?? NONE
    const seconds = int(time, 1)
    return {
      ...(id ? { id } : {}),
      texts: [...(inner ? [inner] : []), decoder.decode(content)],
      ...(inner ? { text: inner } : {}),
      ...(deviceId ? { deviceId } : {}),
      ...(name ? { name } : {}),
      ...(seconds ? { sentAt: seconds * 1000 + Math.floor((int(time, 2) ?? 0) / 1e6) } : {})
    }
  })
}

/** A chat message without its text: its id, its sender's device, and whether it carries a time near `now`. */
export function chatFacts(sent: Uint8Array, now: number): { id?: string; sender?: string; timed: boolean } {
  const id = text(sent, 1)
  let sender: string | undefined
  let timed = false
  // A time in seconds, milliseconds or microseconds, plain or one level down.
  const near = (value: bigint) => [1000, 1, 0.001].some((unit) => Math.abs(Number(value) * unit - now) < DAY_MS)
  for (const field of fields(sent)) {
    if (field.no === 1 || field.no === 5) continue
    if (field.int !== undefined) timed ||= near(field.int)
    if (!field.bytes) continue
    const said = decoder.decode(field.bytes)
    if (said.length <= TEXT_MAX && DEVICE_ID.test(said)) sender ??= said
    else timed ||= fields(field.bytes).some((inner) => inner.int !== undefined && near(inner.int))
  }
  return { ...(id ? { id } : {}), ...(sender ? { sender } : {}), timed }
}

/** Which of Meet's collections a data channel message changes, or a list answer gives anew, by their field numbers. */
export const changedSections = (data: Uint8Array): number[] =>
  messages(data, 1).flatMap((body) => {
    const changes = message(message(body, 2) ?? NONE, 13)
    return changes ? fields(changes).flatMap((f) => (f.bytes ? [f.no] : [])) : []
  })
export const listedSections = (data: Uint8Array): number[] =>
  fields(data).flatMap((f) => (f.bytes && message(f.bytes, 2) !== undefined ? [f.no] : []))
