// Meet's live captions, read only for speaker names (meeting-notetaker.md §2.5, §4.3): turned on once, observed in a world of the join's own.
import type { Clock } from './input.js'
import { CHAT, CHAT_FIELD, find, type Matcher } from './meet-ui.js'
import type { MeetPage, PageSnapshot } from './page.js'

/** One settled caption block: who spoke from `at` to about `until`, and what Meet heard. */
export interface Caption {
  at: string
  until?: string
  speaker: string
  text: string
}

/** What one read of the page's captions returns; blocks starting before `settledBefore` have all been delivered. */
export interface CaptionBatch {
  captions: Caption[]
  settledBefore: string
}

export const CAPTION_SETTLE_MS = 1500
export const CAPTION_SPEAKER_MAX = 128
export const CAPTION_TEXT_MAX = 2000
// Settled blocks the page holds between reads; the oldest go first.
const QUEUE_MAX = 500

const button = (name: RegExp): Matcher => ({ role: 'button', name })
export const CAPTIONS_ON = button(/^Turn on captions/i)
export const CAPTIONS_OFF = button(/^Turn off captions/i)

// In-page source text, not a serialised function, for the same reason as page.ts; captions.js of the prototype, ported.
export const CAPTIONS_SCRIPT = String.raw`(() => {
  if (globalThis.__acCaptions) return true;
  const SETTLE_MS = ${CAPTION_SETTLE_MS}, SPEAKER_MAX = ${CAPTION_SPEAKER_MAX}, TEXT_MAX = ${CAPTION_TEXT_MAX}, QUEUE_MAX = ${QUEUE_MAX};
  const blocks = new Map();
  const queue = [];
  let region = null;
  // Meet's class names are obfuscated; the caption region is found by role and label instead.
  const findRegion = () =>
    document.querySelector('[role="region"][aria-label*="aption" i]') || document.querySelector('[aria-label="Captions"]');
  // A block is the highest ancestor of an avatar image that still holds only that one image.
  const blockElements = () => {
    const imgs = region.querySelectorAll('img');
    if (!imgs.length) return [...region.children];
    const out = new Set();
    for (const img of imgs) {
      let el = img;
      while (el.parentElement && el.parentElement !== region && el.parentElement.querySelectorAll('img').length === 1) el = el.parentElement;
      out.add(el);
    }
    return [...out];
  };
  // The speaker is a block's first line, the words the rest.
  const parse = (el) => {
    const lines = (el.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
    return lines.length < 2 ? null : { speaker: lines[0], text: lines.slice(1).join(' ') };
  };
  // Queues what a block said since it was last emitted, from when that part began.
  const emit = (b) => {
    if (b.text === b.emitted) return;
    const fresh = b.emitted && b.text.startsWith(b.emitted) ? b.text.slice(b.emitted.length).trim() : b.text;
    b.emitted = b.text;
    if (fresh) {
      queue.push({ at: b.since, until: b.changedAt, speaker: b.speaker.slice(0, SPEAKER_MAX), text: fresh.slice(0, TEXT_MAX) });
      if (queue.length > QUEUE_MAX) queue.shift();
    }
    b.since = undefined;
  };
  // One look at the blocks on screen: a block is emitted once it stops changing, or when it leaves the screen.
  const step = (now, current, flush) => {
    const seen = new Set(current.map(([key]) => key));
    for (const [key, parsed] of current) {
      let b = blocks.get(key);
      if (!b) {
        // The element wrapping an utterance can change as speakers come and go; keep the block when its text continues.
        const head = parsed.text.slice(0, 16);
        const prior = [...blocks].find(([k, x]) => !seen.has(k) && x.speaker === parsed.speaker && x.text.startsWith(head));
        if (prior) {
          blocks.delete(prior[0]);
          b = prior[1];
        } else b = { speaker: parsed.speaker, text: '', emitted: '', since: undefined, changedAt: now };
        blocks.set(key, b);
      }
      if (parsed.speaker !== b.speaker) {
        emit(b);
        b.speaker = parsed.speaker;
        b.text = '';
        b.emitted = '';
      }
      if (parsed.text !== b.text) {
        if (b.since === undefined) b.since = now;
        b.text = parsed.text;
        b.changedAt = now;
      }
    }
    for (const [key, b] of blocks) {
      if (!seen.has(key)) {
        emit(b);
        blocks.delete(key);
      } else if (flush || now - b.changedAt >= SETTLE_MS) emit(b);
    }
  };
  const scan = (flush) => {
    if (!region || !region.isConnected) region = findRegion();
    const current = region ? blockElements().map((el) => [el, parse(el)]).filter(([, p]) => p) : [];
    step(Date.now(), current, flush);
  };
  const take = (flush) => {
    scan(flush);
    let pending;
    for (const b of blocks.values()) if (b.since !== undefined && (pending === undefined || b.since < pending)) pending = b.since;
    return { region: !!region, captions: queue.splice(0), settledBefore: pending === undefined ? Date.now() : pending, pending: pending !== undefined };
  };
  globalThis.__acCaptions = { take, step };
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      scan(false);
    }, 100);
  };
  new MutationObserver(schedule).observe(document, { subtree: true, childList: true, characterData: true });
  setInterval(() => scan(false), 500);
  return true;
})()`

/** Reads and clears the settled blocks; `flush` settles every block still on screen first. */
export const captionsTake = (flush: boolean): string =>
  `(() => { const c = globalThis.__acCaptions; return c ? c.take(${flush}) : null })()`

interface Taken {
  region: boolean
  captions: { at: number; until?: number; speaker: string; text: string }[]
  settledBefore: number
  pending: boolean
}

const iso = (ms: number): string => new Date(ms).toISOString()

/** What the page answered, checked and clipped, and whether words still change on screen; null when the observer is not there. */
export function readTaken(value: unknown): { region: boolean; batch: CaptionBatch; pending: boolean } | null {
  const taken = value as Partial<Taken> | null
  if (!taken || typeof taken !== 'object' || !Array.isArray(taken.captions)) return null
  const settled = Number.isFinite(taken.settledBefore) ? taken.settledBefore! : Date.now()
  const captions = taken.captions.flatMap((caption) =>
    caption && Number.isFinite(caption.at) && typeof caption.speaker === 'string' && typeof caption.text === 'string'
      ? [
          {
            at: iso(caption.at),
            ...(Number.isFinite(caption.until) && caption.until! >= caption.at ? { until: iso(caption.until!) } : {}),
            speaker: caption.speaker.slice(0, CAPTION_SPEAKER_MAX),
            text: caption.text.slice(0, CAPTION_TEXT_MAX)
          }
        ]
      : []
  )
  return {
    region: taken.region === true,
    batch: { captions, settledBefore: iso(settled) },
    pending: taken.pending === true
  }
}

// How long after asking the captions must show before the ask counts as failed.
const CONFIRM_MS = 15_000
// Asks before the captions count as unavailable, and the wait between them.
export const CAPTION_ASKS = 3
const RETRY_MS = 20_000

/** What the watch needs of the join: its human-like click and the captions shortcut. */
export interface CaptionHands {
  click(matcher: Matcher): Promise<boolean>
  shortcut(): Promise<void>
}

/** Turns captions on in the call, asking again when an ask shows nothing, then hands the settled blocks over at each tick; its failures are logged only. */
export class CaptionWatch {
  private state: 'off' | 'asked' | 'on' | 'unavailable' = 'off'
  private askedAt = 0
  private asks = 0
  private nextAskAt: number
  private blocked = false
  private injected = false
  // When a caption last carried or changed words, and since when captions have been readable without a break.
  private heardAt: number | undefined
  private readableSince: number | undefined

  constructor(
    private readonly page: MeetPage,
    private readonly options: {
      clock: Clock
      // When to ask: a person turns captions on a few seconds into the call, not at once.
      askAt: number
      deliver: (batch: CaptionBatch) => void
      log: (event: string, fields?: Record<string, unknown>) => void
    }
  ) {
    this.nextAskAt = options.askAt
  }

  /** One in-call tick, inside the join's exclusive page work; a failure here is logged and never ends the call. */
  async tick(snapshot: PageSnapshot, hands: CaptionHands): Promise<void> {
    let readable = false
    try {
      readable = await this.step(snapshot, hands)
    } catch (error) {
      this.options.log('captions-error', { message: error instanceof Error ? error.message : String(error) })
    }
    // A read that failed, or captions that went off, restart the quiet window, so unread time never counts as silence.
    readable &&= this.state === 'on'
    if (!readable) this.readableSince = undefined
    else this.readableSince ??= this.options.clock.now()
  }

  /** Since when the captions have read no words, or undefined while they cannot be read now; silence is read only from here. */
  quietSince(): number | undefined {
    if (this.readableSince === undefined) return undefined
    return Math.max(this.readableSince, this.heardAt ?? this.readableSince)
  }

  // One look; true when this tick read the captions and they show.
  private async step(snapshot: PageSnapshot, hands: CaptionHands): Promise<boolean> {
    const now = this.options.clock.now()
    if (!this.injected) this.injected = (await this.page.evaluateIsolated(CAPTIONS_SCRIPT)) === true
    const read = this.injected ? await this.take(false) : null
    const shown = !!find(snapshot, CAPTIONS_OFF) || !!read?.region
    const readable = !!read && shown && !find(snapshot, CAPTIONS_ON)
    await this.ask(now, shown, snapshot, hands)
    return readable
  }

  private async ask(now: number, shown: boolean, snapshot: PageSnapshot, hands: CaptionHands): Promise<void> {
    if (this.state === 'off' && now >= this.nextAskAt) {
      if (shown) return this.turnedOn('already-on')
      const clicked = !!find(snapshot, CAPTIONS_ON) && (await hands.click(CAPTIONS_ON))
      if (!clicked && find(snapshot, CHAT_FIELD)) {
        // The shortcut would type into an open chat field, so the chat is closed first and the ask waits for it.
        if (!this.blocked) this.options.log('captions-blocked', { why: 'the chat field is open' })
        this.blocked = true
        if (find(snapshot, CHAT)) await hands.click(CHAT)
        return
      }
      const how = clicked ? 'button' : 'shortcut'
      if (!clicked) await hands.shortcut()
      this.state = 'asked'
      this.askedAt = now
      this.asks++
      this.options.log('captions-asked', { how, ask: this.asks })
    } else if (this.state === 'asked') {
      if (shown) this.turnedOn('asked')
      else if (now - this.askedAt > CONFIRM_MS) {
        if (this.asks >= CAPTION_ASKS) return this.unavailable('no caption region appeared')
        this.state = 'off'
        this.nextAskAt = now + RETRY_MS
      }
    }
  }

  /** The last read as the call ends: every block on screen is settled and handed over. */
  async finish(): Promise<void> {
    if (this.injected) await this.take(true)
  }

  private unavailable(why: string): void {
    this.state = 'unavailable'
    this.options.log('captions-unavailable', { why, injected: this.injected })
  }

  private turnedOn(how: string): void {
    this.state = 'on'
    this.options.log('captions-on', { how })
  }

  private async take(flush: boolean): Promise<{ region: boolean } | null> {
    const read = readTaken(await this.page.evaluateIsolated(captionsTake(flush)))
    if (!read) {
      // The world went with a reload; the next tick injects again.
      this.injected = false
      return null
    }
    if (read.pending || read.batch.captions.some((caption) => caption.text.trim()))
      this.heardAt = this.options.clock.now()
    try {
      this.options.deliver(read.batch)
    } catch {
      // A listener's failure is its own.
    }
    return read
  }
}
