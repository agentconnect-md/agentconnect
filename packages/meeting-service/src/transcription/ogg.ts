// Cuts an Ogg Opus recording at page boundaries, without decoding, for the retries after the call (google-meeting-service.md §7.2).

/** Opus always counts granules at 48 kHz. */
const RATE = 48_000
const CAPTURE = 0x5367674f // "OggS" read little-endian
const CONTINUED = 0x01
const FIRST = 0x02
const LAST = 0x04
const NO_GRANULE = 0xffff_ffff_ffff_ffffn

interface Page {
  start: number
  end: number
  headerType: number
  granule: bigint
  /** Packets that finish on this page. */
  completes: number
}

/** A recording read into its header pages and timed audio pages. */
export interface OggOpus {
  data: Buffer
  headers: Page[]
  audio: (Page & { fromSample: bigint; toSample: bigint })[]
  preSkip: number
}

export class OggError extends Error {
  override name = 'OggError'
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let r = i << 24
    for (let j = 0; j < 8; j++) r = r & 0x8000_0000 ? (r << 1) ^ 0x04c1_1db7 : r << 1
    table[i] = r >>> 0
  }
  return table
})()

/** The Ogg page checksum: CRC-32, polynomial 0x04c11db7, not reflected, over the page with its CRC field zeroed. */
export function oggCrc(page: Buffer): number {
  let crc = 0
  for (const byte of page) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0
  return crc
}

/** Reads the pages of one logical stream; a page cut short or junk at the end, as a crashed recorder leaves, is ignored. */
export function readOggOpus(data: Buffer): OggOpus {
  const pages: Page[] = []
  for (let at = 0; at + 27 <= data.length;) {
    if (data.readUInt32LE(at) !== CAPTURE || data[at + 4] !== 0) {
      if (pages.length === 0) throw new OggError('not an Ogg stream')
      break
    }
    const count = data[at + 26]!
    if (at + 27 + count > data.length) break
    let body = 0
    let completes = 0
    for (let i = 0; i < count; i++) {
      const lace = data[at + 27 + i]!
      body += lace
      if (lace < 255) completes++
    }
    const end = at + 27 + count + body
    if (end > data.length) break
    pages.push({ start: at, end, headerType: data[at + 5]!, granule: data.readBigUInt64LE(at + 6), completes })
    at = end
  }
  // The identification and comment headers are the first two packets.
  let packets = 0
  let split = 0
  while (split < pages.length && packets < 2) packets += pages[split++]!.completes
  if (packets < 2) throw new OggError('no Opus headers')
  const head = data.subarray(pages[0]!.start + 27 + data[pages[0]!.start + 26]!)
  if (head.subarray(0, 8).toString('latin1') !== 'OpusHead') throw new OggError('not Opus')
  const preSkip = head.readUInt16LE(10)
  let previous = 0n
  const audio = pages.slice(split).map((page) => {
    const toSample = page.granule === NO_GRANULE ? previous : page.granule
    const timed = { ...page, fromSample: previous, toSample }
    previous = toSample
    return timed
  })
  return { data, headers: pages.slice(0, split), audio, preSkip }
}

const ms = (sample: bigint, preSkip: number): number =>
  Math.max(0, Number(((sample - BigInt(preSkip)) * 1000n) / BigInt(RATE)))

/** How long the recording plays, in ms. */
export const durationMs = (ogg: OggOpus): number => ms(ogg.audio.at(-1)?.toSample ?? 0n, ogg.preSkip)

export interface OggPiece {
  /** Where the piece starts in the recording, in ms. */
  startMs: number
  endMs: number
  data: Buffer
}

/** The audio pages that play wholly within [fromMs, toMs), as a stream of their own starting at zero; null when no whole page fits. */
export function cutInside(ogg: OggOpus, fromMs: number, toMs: number): OggPiece | null {
  const opens = (i: number) => !(ogg.audio[i]!.headerType & CONTINUED)
  // A page that continues a packet from the one before cannot open a stream.
  const first = ogg.audio.findIndex((page, i) => ms(page.fromSample, ogg.preSkip) >= fromMs && opens(i))
  if (first < 0) return null
  let last = -1
  for (let i = first; i < ogg.audio.length && ms(ogg.audio[i]!.toSample, ogg.preSkip) <= toMs; i++)
    // The last page needs a granule to end on, and may not leave a packet open.
    if (ogg.audio[i]!.granule !== NO_GRANULE && (i + 1 === ogg.audio.length || opens(i + 1))) last = i
  if (last < 0) return null
  const base = ogg.audio[first]!.fromSample
  const pages = [...ogg.headers, ...ogg.audio.slice(first, last + 1)]
  const out = pages.map((page, i) => {
    const copy = Buffer.from(ogg.data.subarray(page.start, page.end))
    let type = page.headerType & ~(FIRST | LAST)
    if (i === 0) type |= FIRST
    if (i === pages.length - 1) type |= LAST
    copy[5] = type
    if (i >= ogg.headers.length && page.granule !== NO_GRANULE) copy.writeBigUInt64LE(page.granule - base, 6)
    copy.writeUInt32LE(i, 18)
    copy.writeUInt32LE(0, 22)
    copy.writeUInt32LE(oggCrc(copy), 22)
    return copy
  })
  // The piece's own pre-skip shifts it by under 7 ms against the recording, which no transcript time resolves.
  return { startMs: ms(base, ogg.preSkip), endMs: ms(ogg.audio[last]!.toSample, ogg.preSkip), data: Buffer.concat(out) }
}
