const transcriptTime = new Intl.DateTimeFormat('en-US', {
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit'
})

const turnDay = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' })
const turnDayYear = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

/** A turn's time line: its clock time, led by its date when it is not from today (and its year when not this year). */
export function turnTimeLabel(time: string, ms: number | undefined, now: number = Date.now()): string {
  if (!time || ms === undefined || !Number.isFinite(ms)) return time
  const at = new Date(ms)
  const today = new Date(now)
  if (at.toDateString() === today.toDateString()) return time
  return `${(at.getFullYear() === today.getFullYear() ? turnDay : turnDayYear).format(at)}, ${time}`
}

/** Strip the deterministic uniqueness suffix from daemon transcript timestamps. */
function timestampValue(raw: string | null | undefined): string {
  return (
    raw
      ?.trim()
      .replace(/^local-/, '')
      .split('|', 1)[0] ?? ''
  )
}

/** Epoch ms for a transcript ROW: the daemon's stored event-time axis wins
 *  (provider-authoritative — Telegram/Feishu ids carry no time, Discord
 *  snowflakes aren't parseable here); legacy rows fall back to `ts`. */
export function transcriptRowTimeMs(row: { ts: string; eventTimeUs?: number }): number | null {
  if (row.eventTimeUs && row.eventTimeUs > 0) return Math.floor(row.eventTimeUs / 1000)
  return parseTranscriptTime(row.ts)
}

/** Clock-time label for a transcript row; '' when its time is outside Date's range, on which Intl.format() throws. */
export function formatTranscriptRowTime(row: { ts: string; eventTimeUs?: number }): string {
  const ms = transcriptRowTimeMs(row)
  if (ms == null) return ''
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return ''
  return transcriptTime.format(date)
}

export function parseTranscriptTime(ts: string): number | null {
  const raw = timestampValue(ts)
  if (!raw) return null

  const numeric = Number(raw)
  if (Number.isFinite(numeric)) {
    // Slack timestamps are epoch seconds with a decimal fraction ("1710799200.123456").
    if (raw.includes('.')) return numeric * 1000
    // Daemon-local tool/reasoning/webchat/hook rows use epoch milliseconds.
    return numeric >= 10_000_000_000 ? numeric : numeric * 1000
  }

  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}
