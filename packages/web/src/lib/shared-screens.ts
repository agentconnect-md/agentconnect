// Which shared screens a recording's player shows, and where it marks them (google-meeting-service.md §7.6). Times are milliseconds on the meeting's clock.
import type { MeetingScreenFileDto } from '@/lib/api'

/** One share of one browser's part: its files in time order, 10 minutes each at most. */
export interface Share {
  key: string
  presenter?: string
  startMs: number
  endMs: number
  files: MeetingScreenFileDto[]
}

/** The shares recorded with one part of the audio, in the order they started. */
export function sharesOf(files: readonly MeetingScreenFileDto[], part: number): Share[] {
  const shares = new Map<number, Share>()
  for (const file of files.filter((f) => f.part === part).sort((a, b) => a.startMs - b.startMs)) {
    const share = shares.get(file.share)
    if (share) {
      share.files.push(file)
      share.endMs = Math.max(share.endMs, file.endMs)
      share.presenter ??= file.presenter
    } else
      shares.set(file.share, {
        key: `${part}:${file.share}`,
        presenter: file.presenter,
        startMs: file.startMs,
        endMs: file.endMs,
        files: [file]
      })
  }
  return [...shares.values()]
}

/** A cut between two files of one share this short shows the earlier one's last picture. */
const CUT_MS = 1_000

/** The file of a share that has a picture at this moment. */
export const shareFileAt = ({ files }: Share, atMs: number): MeetingScreenFileDto | undefined =>
  files.find((file, i) => {
    const next = files[i + 1]?.startMs
    return file.startMs <= atMs && atMs < (next !== undefined && next - file.endMs <= CUT_MS ? next : file.endMs)
  })

/** The shares with a picture at this moment, in the order they started: the last one is shown unless another was chosen. */
export const sharesAt = (shares: readonly Share[], atMs: number): Share[] =>
  shares.filter((share) => shareFileAt(share, atMs))

/** A share's place among those of the same name, the same all through the recording; nothing where no two of them are ever at once. */
export function shareNumber(shares: readonly Share[], share: Share): number | undefined {
  const same = shares.filter((s) => s.presenter === share.presenter)
  const atOnce = same.some((s, i) => same.slice(i + 1).some((next) => next.startMs < s.endMs))
  return atOnce ? same.indexOf(share) + 1 : undefined
}

/** Joins spans in the order they start, where no more than `gapMs` is between them. */
function joined(spans: readonly { startMs: number; endMs: number }[], gapMs: number) {
  const stretches: { startMs: number; endMs: number }[] = []
  for (const { startMs, endMs } of [...spans].sort((a, b) => a.startMs - b.startMs)) {
    const last = stretches.at(-1)
    if (last && startMs - last.endMs <= gapMs) last.endMs = Math.max(last.endMs, endMs)
    else stretches.push({ startMs, endMs })
  }
  return stretches
}

/** When a picture is there, whoever shared it: shares that overlap or touch are one stretch. */
export const shareStretches = (shares: readonly Share[]) =>
  joined(
    shares.flatMap(({ files }) => joined(files, CUT_MS)),
    0
  )

/** A picture further from its sound than this is moved; one closer catches up by its speed. */
const MOVE_SEC = 1
const CLOSE_SEC = 0.1

/** Keeps a picture in step with the sound that leads it; `ahead` is what the video's own clock adds to the audio's, in seconds. */
export function followSound(
  video: Pick<
    HTMLVideoElement,
    'readyState' | 'seeking' | 'paused' | 'currentTime' | 'duration' | 'playbackRate' | 'pause' | 'play'
  >,
  audio: Pick<HTMLAudioElement, 'readyState' | 'seeking' | 'paused' | 'ended' | 'currentTime' | 'playbackRate'>,
  ahead: number
): void {
  const runs = !audio.paused && !audio.ended && !audio.seeking && audio.readyState >= 3
  if (!runs && !video.paused) video.pause()
  // Neither has a position before it has loaded.
  if (video.readyState === 0 || audio.readyState === 0 || video.seeking) return
  const end = Number.isFinite(video.duration) ? video.duration : Infinity
  const target = Math.max(0, Math.min(audio.currentTime + ahead, end))
  const off = target - video.currentTime
  if (Math.abs(off) > (runs ? MOVE_SEC : CLOSE_SEC)) video.currentTime = target
  if (!runs) return
  video.playbackRate = audio.playbackRate * (Math.abs(off) > CLOSE_SEC && Math.abs(off) <= MOVE_SEC ? 1 + off / 2 : 1)
  if (video.paused && target < end) void video.play().catch(() => undefined)
}

/** `m:ss`, or `h:mm:ss` from an hour on. */
export function playTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const [h, m] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60)]
  const two = (n: number) => String(n).padStart(2, '0')
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`
}
