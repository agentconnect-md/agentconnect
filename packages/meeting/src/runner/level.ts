// The sink's sound level (google-meeting-service.md §7.4): RMS in dBFS of s16le PCM, per window and per one-second block.
import { SAMPLE_RATE } from '../audio.js'

/** The level reported for digital silence, which has no finite dBFS. */
export const LEVEL_FLOOR_DB = -100
/** The length of one level block fed to the leave rules. */
export const LEVEL_BLOCK_MS = 1000

/** RMS in dBFS of a sum of squared samples, floored at LEVEL_FLOOR_DB. */
export function dbfs(sumSquares: number, samples: number): number {
  if (samples === 0 || sumSquares <= 0) return LEVEL_FLOOR_DB
  const db = 10 * Math.log10(sumSquares / samples / (32_768 * 32_768))
  return Math.max(LEVEL_FLOOR_DB, Math.round(db * 10) / 10)
}

/** Tracks the level of a PCM stream: over the window since the last take, and per block as it completes. */
export class LevelMeter {
  private carry: number | undefined
  private windowSum = 0
  private windowCount = 0
  private blockSum = 0
  private blockCount = 0
  private readonly blockSamples: number

  constructor(
    private readonly onBlock: (db: number) => void = () => undefined,
    blockMs = LEVEL_BLOCK_MS
  ) {
    this.blockSamples = Math.max(1, Math.round((SAMPLE_RATE * blockMs) / 1000))
  }

  add(pcm: Buffer): void {
    let offset = 0
    if (this.carry !== undefined && pcm.length > 0) {
      this.sample(Buffer.from([this.carry, pcm[0]!]).readInt16LE(0))
      this.carry = undefined
      offset = 1
    }
    for (; offset + 1 < pcm.length; offset += 2) this.sample(pcm.readInt16LE(offset))
    if (offset < pcm.length) this.carry = pcm[offset]
  }

  /** The level over the samples since the last take, and a new window. */
  take(): number {
    const level = dbfs(this.windowSum, this.windowCount)
    this.windowSum = 0
    this.windowCount = 0
    return level
  }

  private sample(value: number): void {
    const square = value * value
    this.windowSum += square
    this.windowCount++
    this.blockSum += square
    this.blockCount++
    if (this.blockCount < this.blockSamples) return
    const level = dbfs(this.blockSum, this.blockCount)
    this.blockSum = 0
    this.blockCount = 0
    this.onBlock(level)
  }
}
