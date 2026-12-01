// What a ZIP container inflates to, measured before a parser holds all of it in memory, and written again so the parser reads only what was measured (artifact-file-preview.md §5.2).

export interface ZipLimits {
  maxEntries: number
  /** The most bytes every entry together may inflate to. */
  maxBytes: number
}

/** The container holds more than its viewer reads. */
export class ZipTooLargeError extends Error {
  constructor() {
    super('the container inflates past the preview limit')
    this.name = 'ZipTooLargeError'
  }
}

export interface ZipEntry {
  name: string
  /** The name as the local header holds it, and whether the directory marks it UTF-8. */
  nameBytes: Uint8Array
  utf8: boolean
  /** 0 is stored, 8 is deflate. */
  method: number
  compressedSize: number
  crc: number
  /** Where the entry's local header starts. */
  offset: number
}

/** A measured container: what it inflates to, and the same entries written as a container with one reading. */
export interface MeasuredZip {
  inflated: number
  container: Uint8Array
}

const END_RECORD = 0x06054b50
const CENTRAL_ENTRY = 0x02014b50
const LOCAL_ENTRY = 0x04034b50
/** The end record's fixed part, and the longest comment that may follow it. */
const END_RECORD_BYTES = 22
const MAX_COMMENT_BYTES = 0xffff

/** The entries a container lists, or null unless it reads one way only: a parser walks records by signature, past any count the end record declares. */
export function readZipEntries(bytes: Uint8Array): ZipEntry[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let end = -1
  const lowest = Math.max(0, bytes.byteLength - END_RECORD_BYTES - MAX_COMMENT_BYTES)
  for (let at = bytes.byteLength - END_RECORD_BYTES; at >= lowest; at -= 1) {
    if (view.getUint32(at, true) === END_RECORD) {
      end = at
      break
    }
  }
  if (end === -1) return null
  const count = view.getUint16(end + 10, true)
  const start = view.getUint32(end + 16, true)
  const otherDisk = view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0
  // One disk, no ZIP64, and a directory that runs from its offset exactly to the end record.
  if (otherDisk || view.getUint16(end + 8, true) !== count || count === 0xffff) return null
  if (start + view.getUint32(end + 12, true) !== end) return null
  const entries: ZipEntry[] = []
  const names = new TextDecoder()
  let at = start
  while (at + 46 <= end && view.getUint32(at, true) === CENTRAL_ENTRY) {
    const compressedSize = view.getUint32(at + 20, true)
    const offset = view.getUint32(at + 42, true)
    if (compressedSize === 0xffffffff || offset === 0xffffffff) return null
    // The name is the local header's, which is where JSZip takes an ordinary entry's name from.
    if (offset + 30 > bytes.byteLength || view.getUint32(offset, true) !== LOCAL_ENTRY) return null
    const nameBytes = bytes.subarray(offset + 30, offset + 30 + view.getUint16(offset + 26, true))
    const name = names.decode(nameBytes)
    const utf8 = (view.getUint16(at + 8, true) & 0x0800) !== 0
    const crc = view.getUint32(at + 16, true)
    const method = view.getUint16(at + 10, true)
    // One parser takes the method and size from the directory and another from the local header, so the two must agree.
    if (view.getUint16(offset + 8, true) !== method) return null
    const sizedLater = (view.getUint16(offset + 6, true) & 0x08) !== 0
    if (!sizedLater && view.getUint32(offset + 18, true) !== compressedSize) return null
    entries.push({ name, nameBytes, utf8, method, compressedSize, crc, offset })
    at += 46 + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
  }
  // The records found by signature must be the ones the end record counts, or a parser would read more than was measured.
  return at === end && entries.length === count ? entries : null
}

/** The entry's compressed bytes, or null when its local header points outside the container. */
function entryData(bytes: Uint8Array, entry: ZipEntry): Uint8Array | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (entry.offset + 30 > bytes.byteLength || view.getUint32(entry.offset, true) !== LOCAL_ENTRY) return null
  const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true)
  if (start + entry.compressedSize > bytes.byteLength) return null
  return bytes.subarray(start, start + entry.compressedSize)
}

/** How many bytes `data` inflates to, stopping once it passes `budget`; a browser without the stream fails here and shows Download. */
async function inflatedSize(data: Uint8Array, budget: number): Promise<number> {
  const inflate = new DecompressionStream('deflate-raw')
  const writer = inflate.writable.getWriter()
  // The write settles only as the reader drains it, and rejects when the reader stops early.
  void writer
    .write(data as BufferSource)
    .then(() => writer.close())
    .catch(() => undefined)
  const reader = inflate.readable.getReader()
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return size
    size += value.byteLength
    if (size > budget) {
      await reader.cancel().catch(() => undefined)
      throw new ZipTooLargeError()
    }
  }
}

/** DOS date 1980-01-01, the earliest a header can state. */
const NO_DATE = 0x21

/** The measured entries as a container of its own: one directory, no extra fields, no comment, and the sizes that were measured. */
function writeZip(parts: { entry: ZipEntry; data: Uint8Array; size: number }[]): Uint8Array {
  let dataBytes = 0
  let directoryBytes = 0
  for (const { entry, data } of parts) {
    dataBytes += 30 + entry.nameBytes.byteLength + data.byteLength
    directoryBytes += 46 + entry.nameBytes.byteLength
  }
  const out = new Uint8Array(dataBytes + directoryBytes + END_RECORD_BYTES)
  const view = new DataView(out.buffer)
  /** The fields a local header and a directory record share, written at `at`. */
  const fields = (at: number, { entry, data, size }: (typeof parts)[number]): void => {
    view.setUint16(at, 20, true)
    view.setUint16(at + 2, entry.utf8 ? 0x0800 : 0, true)
    view.setUint16(at + 4, entry.method, true)
    view.setUint16(at + 8, NO_DATE, true)
    view.setUint32(at + 10, entry.crc, true)
    view.setUint32(at + 14, data.byteLength, true)
    view.setUint32(at + 18, size, true)
    view.setUint16(at + 22, entry.nameBytes.byteLength, true)
  }
  let at = 0
  let record = dataBytes
  for (const part of parts) {
    const name = part.entry.nameBytes
    view.setUint32(record, CENTRAL_ENTRY, true)
    view.setUint16(record + 4, 20, true)
    fields(record + 6, part)
    view.setUint32(record + 42, at, true)
    out.set(name, record + 46)
    record += 46 + name.byteLength
    view.setUint32(at, LOCAL_ENTRY, true)
    fields(at + 4, part)
    out.set(name, at + 30)
    out.set(part.data, at + 30 + name.byteLength)
    at += 30 + name.byteLength + part.data.byteLength
  }
  view.setUint32(record, END_RECORD, true)
  view.setUint16(record + 8, parts.length, true)
  view.setUint16(record + 10, parts.length, true)
  view.setUint32(record + 12, directoryBytes, true)
  view.setUint32(record + 16, dataBytes, true)
  // A parser looks for the end record from the last byte back; the record's own numbers must not spell a second one.
  for (let look = record + 1; look <= out.byteLength - 4; look += 1)
    if (view.getUint32(look, true) === END_RECORD) throw new Error('the container cannot be written with one reading')
  return out
}

/** Inflate every entry and count, then write them again as the container a parser is given; rejects with `ZipTooLargeError` past a limit. */
export async function measureZip(bytes: Uint8Array, limits: ZipLimits): Promise<MeasuredZip> {
  const entries = readZipEntries(bytes)
  if (!entries) throw new Error('the file is not a readable ZIP container')
  if (entries.length > limits.maxEntries) throw new ZipTooLargeError()
  let total = 0
  let written = END_RECORD_BYTES
  const parts: { entry: ZipEntry; data: Uint8Array; size: number }[] = []
  for (const entry of entries) {
    const data = entryData(bytes, entry)
    if (!data) throw new Error('the container names an entry outside itself')
    // Records may share one entry's bytes; written out they would each get a copy, so the copy may not outgrow the file.
    written += 76 + 2 * entry.nameBytes.byteLength + data.byteLength
    if (written > bytes.byteLength) throw new Error('the container lists the same bytes under several entries')
    // The directory's own sizes are not trusted: a stored entry is as long as its bytes, a deflated one as long as it inflates.
    let size = data.byteLength
    if (entry.method === 8) size = await inflatedSize(data, limits.maxBytes - total)
    else if (entry.method !== 0) throw new Error(`the container uses compression method ${entry.method}`)
    total += size
    if (total > limits.maxBytes) throw new ZipTooLargeError()
    parts.push({ entry, data, size })
  }
  // Parsers disagree on where a directory is, which header to believe and what a stated size means; this one leaves them nothing to disagree on.
  return { inflated: total, container: writeZip(parts) }
}
