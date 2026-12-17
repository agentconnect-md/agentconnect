// A synthetic Ogg Opus stream of one-second pages: real framing, placeholder packets, enough for code that never decodes.
import { oggCrc } from '../src/transcription/ogg.js'

export const PRE_SKIP = 312
export const NO_GRANULE = 0xffff_ffff_ffff_ffffn

/** One page from its lacing values and body, as they are; a packet may run on to the next page. */
export function rawPage(type: number, granule: bigint, seq: number, lacing: number[], body: Buffer): Buffer {
  const header = Buffer.alloc(27 + lacing.length)
  header.write('OggS', 0, 'latin1')
  header[5] = type
  header.writeBigUInt64LE(granule, 6)
  header.writeUInt32LE(0x5eed, 14)
  header.writeUInt32LE(seq, 18)
  header[26] = lacing.length
  lacing.forEach((lace, i) => (header[27 + i] = lace))
  const out = Buffer.concat([header, body])
  out.writeUInt32LE(oggCrc(out), 22)
  return out
}

/** One page of whole packets. */
export function page(type: number, granule: bigint, seq: number, packets: Buffer[]): Buffer {
  const lacing: number[] = []
  for (const packet of packets) {
    let left = packet.length
    for (; left >= 255; left -= 255) lacing.push(255)
    lacing.push(left)
  }
  return rawPage(type, granule, seq, lacing, Buffer.concat(packets))
}

/** The identification and comment header pages. */
export function opusHeaders(): Buffer[] {
  const head = Buffer.alloc(19)
  head.write('OpusHead', 0, 'latin1')
  head[8] = 1
  head[9] = 1
  head.writeUInt16LE(PRE_SKIP, 10)
  head.writeUInt32LE(48_000, 12)
  const tags = Buffer.concat([
    Buffer.from('OpusTags', 'latin1'),
    Buffer.from([4, 0, 0, 0]),
    Buffer.from('test'),
    Buffer.alloc(4)
  ])
  return [page(0x02, 0n, 0, [head]), page(0, 0n, 1, [tags])]
}

/** Fifty 20 ms packets, each carrying `second` in its second byte. */
export const second = (s: number): Buffer[] => Array.from({ length: 50 }, () => Buffer.from([0xf8, s & 0xff, 0, 0]))

/** `seconds` of audio as one-second pages of fifty 20 ms packets. */
export function oggOpus(seconds: number): Buffer {
  const pages = opusHeaders()
  for (let s = 0; s < seconds; s++)
    pages.push(page(s === seconds - 1 ? 0x04 : 0, BigInt(PRE_SKIP + (s + 1) * 48_000), s + 2, second(s)))
  return Buffer.concat(pages)
}
