// Which received videos are shared screens (google-meeting-service.md §7.6): one stream for each share, the surest there is, and the most likely one when none is sure.
import type { VideoTrack } from '../screen-script.js'

/** A screen share in the call: a device of its own in Meet's list, with its presenter's name when Meet gave one. */
export interface Share {
  deviceId: string
  presenter?: string
}

/** Who a stream belongs to by Meet's list; undefined when the list does not say. */
export type Owner = Share | 'camera'

/** WebRTC's content type of a shared screen. */
export const SCREENSHARE = 'screenshare'

/** A track, and whether bytes arrived on it lately. */
export interface SeenTrack extends VideoTrack {
  receiving: boolean
}

/** What a track is recorded as: `sure` when both the stream's mark and Meet's list say so. */
export interface Match {
  share?: Share
  sure: boolean
}

interface Candidate {
  track: SeenTrack
  marked: boolean
  share?: Share
}

const area = (c: Candidate): number => c.track.w * c.track.h

/** The tracks to record. `shares` is null while Meet's list is unknown; `current` is what is recorded now; a share in `guessed` may not be guessed again from size alone. */
export function matchShares(
  tracks: readonly SeenTrack[],
  shares: readonly Share[] | null,
  owner: (streamId: number) => Owner | undefined,
  current: ReadonlyMap<number, Share | undefined> = new Map(),
  guessed: ReadonlySet<string> = new Set()
): Map<number, Match> {
  const out = new Map<number, Match>()
  const free: Candidate[] = []
  for (const track of tracks) {
    const owners = [...track.sources, track.ssrc].flatMap((id) => owner(id) ?? [])
    const share = owners.find((o) => o !== 'camera')
    const marked = track.type === SCREENSHARE
    // A stream that Meet's list gives to a person's camera is never taken for a share, unless it is marked as one.
    if (marked || share || !owners.length) free.push({ track, marked, ...(share ? { share } : {}) })
  }
  free.sort((a, b) => area(b) - area(a) || a.track.i - b.track.i)
  const take = (candidate: Candidate | undefined, share: Share | undefined): boolean => {
    if (!candidate) return false
    free.splice(free.indexOf(candidate), 1)
    out.set(candidate.track.i, { ...(share ? { share } : {}), sure: candidate.marked && !!candidate.share })
    return true
  }
  let open = [...(shares ?? [])]
  // Each step looks for the shares that the surer ones left without a stream.
  const step = (find: (share: Share) => Candidate | undefined) => (open = open.filter((s) => !take(find(s), s)))
  const held = (c: Candidate, s: Share) => current.get(c.track.i)?.deviceId === s.deviceId
  step((s) => free.find((c) => c.marked && c.share?.deviceId === s.deviceId))
  step((s) => free.find((c) => c.share?.deviceId === s.deviceId))
  step((s) => free.find((c) => c.marked && !c.share && held(c, s)))
  step((s) => free.find((c) => c.marked && !c.share && c.track.receiving))
  step((s) => free.find((c) => !c.marked && !c.share && held(c, s)))
  // A share that had its own stream and lost it is paused, so no other stream is guessed for it.
  step((s) => (guessed.has(s.deviceId) ? undefined : free.find((c) => !c.marked && !c.share && c.track.receiving)))
  // A marked stream with pictures is somebody's share, even when Meet's list does not show it.
  for (const c of free.filter((c) => c.marked && c.track.receiving)) take(c, undefined)
  return out
}
