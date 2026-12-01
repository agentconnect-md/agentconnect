// What a ZIP container inflates to, measured before a parser holds all of it in memory (artifact-file-preview.md §5.2).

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
  /** 0 is stored, 8 is deflate. */
  method: number
  compressedSize: number
  /** Where the entry's local header starts. */
  offset: number
}

const END_RECORD = 0x06054b50
const CENTRAL_ENTRY = 0x02014b50
const LOCAL_ENTRY = 0x04034b50
/** The end record's fixed part, and the longest comment that may follow it. */
const END_RECORD_BYTES = 22
const MAX_COMMENT_BYTES = 0xffff

/** The entries a container's central directory lists; null when it has none to read, a ZIP64 one included. */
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
  let at = view.getUint32(end + 16, true)
  // These values mean a ZIP64 directory, which no document a viewer opens needs.
  if (count === 0xffff || at === 0xffffffff) return null
  const entries: ZipEntry[] = []
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > bytes.byteLength || view.getUint32(at, true) !== CENTRAL_ENTRY) return null
    const compressedSize = view.getUint32(at + 20, true)
    const offset = view.getUint32(at + 42, true)
    if (compressedSize === 0xffffffff || offset === 0xffffffff) return null
    entries.push({ method: view.getUint16(at + 10, true), compressedSize, offset })
    at += 46 + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
  }
  return entries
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

/** Inflate every entry and count: rejects with `ZipTooLargeError` past a limit, and with an error for a container it cannot read. */
export async function measureZip(bytes: Uint8Array, limits: ZipLimits): Promise<number> {
  const entries = readZipEntries(bytes)
  if (!entries) throw new Error('the file is not a readable ZIP container')
  if (entries.length > limits.maxEntries) throw new ZipTooLargeError()
  let total = 0
  for (const entry of entries) {
    const data = entryData(bytes, entry)
    if (!data) throw new Error('the container names an entry outside itself')
    // The directory's own sizes are not trusted: a stored entry is as long as its bytes, a deflated one as long as it inflates.
    if (entry.method === 0) total += data.byteLength
    else if (entry.method === 8) total += await inflatedSize(data, limits.maxBytes - total)
    else throw new Error(`the container uses compression method ${entry.method}`)
    if (total > limits.maxBytes) throw new ZipTooLargeError()
  }
  return total
}
