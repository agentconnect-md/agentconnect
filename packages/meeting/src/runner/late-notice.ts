// The joining line for people who join later (google-meeting-service.md §6): when to post it again; a pure function of timed reads of Meet's list.

/** How long somebody new is in the call before the line is posted, so people joining together get one. */
export const LATE_SETTLE_MS = 30_000
/** The least time between two posts of the line, the first included. */
export const LATE_EVERY_MS = 5 * 60_000

type Count = Map<string, number>

/** Counts people by the name Meet shows: one who comes back is no more people of that name than before, so not new. */
export class LateNotice {
  // The most people of each name in the call at once who had the line; unset until the list is first read after a post.
  private told: Count | undefined
  // Since when each name has been shown by more people than had the line.
  private readonly newSince = new Map<string, number>()
  private postedAt: number | undefined
  private off = false

  /** The line is in the chat: everyone in the call now has it. */
  posted(names: string[] | null, now: number): void {
    this.postedAt = now
    this.newSince.clear()
    if (names) this.tell(count(names))
  }

  /** The line could not be posted: tried again after the usual wait, or never where chat is off. */
  failed(forGood: boolean): void {
    this.off ||= forGood
  }

  /** Whether to post the line now; `names` is everyone else in the call, null when the list is not known. */
  due(names: string[] | null, now: number): boolean {
    if (this.off || this.postedAt === undefined || !names) return false
    const here = count(names)
    // The first list after the post says who had it.
    if (!this.told) this.tell(here)
    const isNew = (name: string) => (here.get(name) ?? 0) > (this.told!.get(name) ?? 0)
    for (const name of this.newSince.keys()) if (!isNew(name)) this.newSince.delete(name)
    for (const name of here.keys()) if (isNew(name) && !this.newSince.has(name)) this.newSince.set(name, now)
    const settled = [...this.newSince.values()].some((since) => now - since >= LATE_SETTLE_MS)
    if (!settled || now - this.postedAt < LATE_EVERY_MS) return false
    // A post under way or refused counts for the wait, not as told.
    this.postedAt = now
    return true
  }

  private tell(here: Count): void {
    this.told ??= new Map()
    for (const [name, n] of here) this.told.set(name, Math.max(n, this.told.get(name) ?? 0))
  }
}

function count(names: string[]): Count {
  const out: Count = new Map()
  for (const name of names) out.set(name, (out.get(name) ?? 0) + 1)
  return out
}
