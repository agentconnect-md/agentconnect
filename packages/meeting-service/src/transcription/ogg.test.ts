import { describe, expect, it } from 'vitest'
import { oggOpus } from '../../test/ogg-fixture.js'
import { cut, durationMs, oggCrc, OggError, pieces, readOggOpus } from './ogg.js'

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
    const piece = cut(ogg, 10_000, 20_000)!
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

  it('splits a long recording into pieces that cover it without overlap', () => {
    const parts = pieces(readOggOpus(oggOpus(50)), 20_000)
    expect(parts.map((p) => [p.startMs, p.endMs])).toEqual([
      [0, 20_000],
      [20_000, 40_000],
      [40_000, 50_000]
    ])
  })

  it('ignores a page cut short at the end, and refuses what is not Ogg Opus', () => {
    const whole = oggOpus(5)
    expect(durationMs(readOggOpus(whole.subarray(0, whole.length - 10)))).toBe(4_000)
    expect(() => readOggOpus(Buffer.from('not audio at all, not at all'))).toThrow(OggError)
  })
})
