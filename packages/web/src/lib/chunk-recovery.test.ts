import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHUNK_RECOVERY_INIT, CHUNK_RELOAD_KEY, CHUNK_RELOAD_LIMIT, CHUNK_RELOAD_WINDOW_MS } from './chunk-recovery'

type Listener = (event: object) => void

// A window just wide enough for the script: it reads nothing else.
function boot(readyState = 'loading', stored: Record<string, string> = {}) {
  const listeners: { type: string; fn: Listener; capture: unknown }[] = []
  const store = new Map(Object.entries(stored))
  const timers: { fn: () => void; ms: number }[] = []
  const win = {
    document: { readyState },
    location: { reload: vi.fn() },
    sessionStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value)
    },
    setTimeout: (fn: () => void, ms: number) => void timers.push({ fn, ms }),
    addEventListener: (type: string, fn: Listener, capture: unknown) => void listeners.push({ type, fn, capture })
  }
  new Function('window', CHUNK_RECOVERY_INIT)(win)
  const fire = (event: object) => listeners.filter((l) => l.type === 'error').forEach((l) => l.fn(event))
  const saved = () => JSON.parse(store.get(CHUNK_RELOAD_KEY) ?? 'null') as { n: number; t: number } | null
  return { win, listeners, timers, fire, saved }
}

const chunk = (src: string) => ({ target: { tagName: 'SCRIPT', src } })

describe('CHUNK_RECOVERY_INIT', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  it('listens in the capture phase, where resource errors are visible', () => {
    const { listeners } = boot()
    expect(listeners).toEqual([{ type: 'error', fn: expect.any(Function), capture: true }])
  })

  it('reloads at once when a chunk script fails to load before the page has loaded', () => {
    const { fire, timers, win, saved } = boot()
    fire(chunk('https://console.example.test/_next/static/chunks/abc.js'))
    expect(timers.map((t) => t.ms)).toEqual([0])
    timers[0]!.fn()
    expect(win.location.reload).toHaveBeenCalledTimes(1)
    expect(saved()).toEqual({ n: 1, t: Date.now() })
  })

  it('treats a chunk that parsed as HTML the same way, behind a URL prefix too', () => {
    const { fire, timers } = boot()
    fire({
      target: {},
      error: { name: 'SyntaxError' },
      filename: 'https://example.test/console/_next/static/chunks/a.js'
    })
    expect(timers).toHaveLength(1)
  })

  it('reloads for a stylesheet from the build', () => {
    const { fire, timers } = boot()
    fire({ target: { tagName: 'LINK', rel: 'stylesheet', href: '/_next/static/chunks/a.css' } })
    expect(timers).toHaveLength(1)
  })

  it('schedules one reload however many chunks fail on the same page', () => {
    const { fire, timers } = boot()
    fire(chunk('/_next/static/chunks/a.js'))
    fire(chunk('/_next/static/chunks/b.js'))
    expect(timers).toHaveLength(1)
  })

  it('backs off across reloads and stops at the limit', () => {
    const t = Date.now() - 1000
    const second = boot('loading', { [CHUNK_RELOAD_KEY]: JSON.stringify({ n: 1, t }) })
    second.fire(chunk('/_next/static/chunks/a.js'))
    expect(second.timers.map((x) => x.ms)).toEqual([5000])
    expect(second.saved()).toEqual({ n: 2, t })
    const last = boot('loading', { [CHUNK_RELOAD_KEY]: JSON.stringify({ n: CHUNK_RELOAD_LIMIT, t }) })
    last.fire(chunk('/_next/static/chunks/a.js'))
    expect(last.timers).toHaveLength(0)
  })

  it('starts counting afresh once the window has passed', () => {
    const t = Date.now() - CHUNK_RELOAD_WINDOW_MS - 1
    const { fire, timers, saved } = boot('loading', {
      [CHUNK_RELOAD_KEY]: JSON.stringify({ n: CHUNK_RELOAD_LIMIT, t })
    })
    fire(chunk('/_next/static/chunks/a.js'))
    expect(timers.map((x) => x.ms)).toEqual([0])
    expect(saved()).toEqual({ n: 1, t: Date.now() })
  })

  it('leaves failures after load, other assets and other errors to the app', () => {
    const loaded = boot('complete')
    loaded.fire(chunk('/_next/static/chunks/a.js'))
    const other = boot()
    other.fire(chunk('https://cdn.example.test/widget.js'))
    other.fire({ target: {}, error: { name: 'TypeError' }, filename: '/_next/static/chunks/a.js' })
    other.fire({ target: { tagName: 'IMG', src: '/_next/static/media/a.png' } })
    other.fire({ target: { tagName: 'LINK', rel: 'preload', href: '/_next/static/media/a.woff2' } })
    expect([...loaded.timers, ...other.timers]).toHaveLength(0)
  })
})
