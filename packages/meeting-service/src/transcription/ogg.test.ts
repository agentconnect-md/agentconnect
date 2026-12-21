import { describe, expect, it } from 'vitest'
import { NO_GRANULE, oggOpus, opusHeaders, page, PRE_SKIP, rawPage, second as packets } from '../../test/ogg-fixture.js'
import { cutInside, durationMs, oggCrc, OggError, readOggOpus } from './ogg.js'

const second = (piece: Buffer, page: number): number => {
  const ogg = readOggOpus(piece)
  const audio = ogg.audio[page]!
  return piece[audio.start + 27 + piece[audio.start + 26]! + 1]!
}

describe('cutting a recording (§7.2)', () => {
  it('reads its length from the last granule, less the pre-skip', () => {
    expect(durationMs(readOggOpus(oggOpus(65)))).toBe(65_000)
  })

  it('cuts a piece that is a valid stream of its own, starting at zero, with the time it starts at', () => {
    const ogg = readOggOpus(oggOpus(30))
    const piece = cutInside(ogg, 10_000, 20_000)!
    expect(piece).toMatchObject({ startMs: 10_000, endMs: 20_000 })
    const again = readOggOpus(piece.data)
    expect(again.audio).toHaveLength(10)
    // Less its own pre-skip.
    expect(durationMs(again)).toBe(9_993)
    expect(second(piece.data, 0)).toBe(10)
    expect(second(piece.data, 9)).toBe(19)
    // Each page carries a valid checksum and a running sequence number.
    for (const [i, page] of [...again.headers, ...again.audio].entries()) {
      const bytes = Buffer.from(piece.data.subarray(page.start, page.end))
      const crc = bytes.readUInt32LE(22)
      bytes.writeUInt32LE(0, 22)
      expect(oggCrc(bytes)).toBe(crc)
      expect(bytes.readUInt32LE(18)).toBe(i)
    }
    expect(piece.data[again.headers[0]!.start + 5]! & 0x02).toBe(0x02)
    expect(piece.data[again.audio.at(-1)!.start + 5]! & 0x04).toBe(0x04)
  })

  it('takes only the pages wholly inside, so audio past either end never goes with it', () => {
    const ogg = readOggOpus(oggOpus(30))
    expect(cutInside(ogg, 10_400, 13_600)).toMatchObject({ startMs: 11_000, endMs: 13_000 })
    expect(cutInside(ogg, 10_400, 11_600)).toBeNull()
    expect(cutInside(ogg, 31_000, 40_000)).toBeNull()
  })

  it('ignores a page cut short or junk at the end, and refuses what is not Ogg Opus', () => {
    const whole = oggOpus(5)
    expect(durationMs(readOggOpus(whole.subarray(0, whole.length - 10)))).toBe(4_000)
    expect(durationMs(readOggOpus(Buffer.concat([whole, Buffer.alloc(64)])))).toBe(5_000)
    expect(() => readOggOpus(Buffer.from('not audio at all, not at all'))).toThrow(OggError)
  })

  it('computes the checksum Ogg specifies', () => {
    // CRC-32 with polynomial 0x04c11db7, no reflection, zero start and no final XOR: POSIX cksum's check value, uninverted.
    expect(oggCrc(Buffer.from('123456789'))).toBe(0x89a1897f)
  })

  it('never opens a piece on a continued packet, nor ends one without a granule', () => {
    // Second 1 holds only the start of a 600-byte packet; second 2 continues it.
    const big = Buffer.alloc(600, 7)
    const ogg = readOggOpus(
      Buffer.concat([
        ...opusHeaders(),
        page(0, BigInt(PRE_SKIP + 48_000), 2, packets(0)),
        rawPage(0, NO_GRANULE, 3, [255, 255], big.subarray(0, 510)),
        rawPage(
          0x01,
          BigInt(PRE_SKIP + 96_000),
          4,
          [90, ...packets(2).map((p) => p.length)],
          Buffer.concat([big.subarray(510), ...packets(2)])
        ),
        page(0x04, BigInt(PRE_SKIP + 144_000), 5, packets(3))
      ])
    )
    // The packet opened at second 1 and continued at second 2 goes whole.
    const whole = readOggOpus(cutInside(ogg, 1_000, 4_000)!.data)
    expect(whole.audio.map((p) => p.headerType & 0x01)).toEqual([0, 1, 0])
    // A piece never opens on the page that continues it.
    expect(cutInside(ogg, 1_500, 4_000)).toMatchObject({ startMs: 2_000, endMs: 3_000 })
    // Nor ends on the page without a granule.
    expect(cutInside(ogg, 0, 1_500)).toMatchObject({ startMs: 0, endMs: 1_000 })
    const both = readOggOpus(cutInside(ogg, 0, 2_000)!.data)
    expect(both.audio).toHaveLength(3)
    expect(both.audio.at(-1)!.granule).not.toBe(NO_GRANULE)
  })
})
