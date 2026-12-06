/** Only a start-failure reason is judged, a pause re-converges the pool, and a failing check never fails the report. */
import { describe, expect, it, vi } from 'vitest'
import { HookId } from '../domain/ids.js'
import type { HookRecord } from '../persistence/ports.js'
import { HOOK_PAUSE_MIN_SPAN_MS, HOOK_PAUSE_STREAK, HookAutoPause } from './hook-auto-pause.js'

const HOOK = HookId('11111111-1111-4111-8111-111111111111')
const NOW = Date.parse('2026-12-06T12:00:00.000Z')

function make(paused: HookRecord | null | Error) {
  const pauseAfterFailureStreak = vi.fn(async () => {
    if (paused instanceof Error) throw paused
    return paused
  })
  const broadcast = vi.fn(async () => {})
  const append = vi.fn(async () => {})
  const svc = new HookAutoPause({
    hooks: { pauseAfterFailureStreak },
    broadcast,
    audit: { append } as never,
    clock: { now: () => NOW } as never
  })
  return { svc, pauseAfterFailureStreak, broadcast, append }
}

const pausedHook = {
  id: HOOK,
  orgId: 'org-1',
  agentId: 'agent-1',
  kind: 'webhook',
  paused: { at: new Date(NOW), reason: 'session_start_failed', streak: HOOK_PAUSE_STREAK, deliveries: 0 }
} as unknown as HookRecord

describe('HookAutoPause', () => {
  it('judges a session-start failure with the streak rule and re-converges the pool when it pauses', async () => {
    const { svc, pauseAfterFailureStreak, broadcast, append } = make(pausedHook)

    expect(await svc.afterFailedRun(HOOK, 'session_start_failed')).toBe(true)

    expect(pauseAfterFailureStreak).toHaveBeenCalledWith(HOOK, {
      reason: 'session_start_failed',
      threshold: HOOK_PAUSE_STREAK,
      minSpanMs: HOOK_PAUSE_MIN_SPAN_MS,
      at: new Date(NOW)
    })
    expect(broadcast).toHaveBeenCalledWith(pausedHook)
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'hook_change', message: expect.stringContaining('paused after 20 consecutive') })
    )
  })

  it('does nothing while the streak rule does not hold', async () => {
    const { svc, broadcast, append } = make(null)
    expect(await svc.afterFailedRun(HOOK, 'session_start_failed')).toBe(false)
    expect(broadcast).not.toHaveBeenCalled()
    expect(append).not.toHaveBeenCalled()
  })

  it.each(['daemon_offline', 'session_limit_reached', 'cancelled', undefined])(
    'never judges a %s failure, which can clear without anyone resuming the hook',
    async (reason) => {
      const { svc, pauseAfterFailureStreak } = make(pausedHook)
      expect(await svc.afterFailedRun(HOOK, reason)).toBe(false)
      expect(pauseAfterFailureStreak).not.toHaveBeenCalled()
    }
  )

  it('swallows a failing check so the completion report is still acknowledged', async () => {
    const { svc, broadcast } = make(new Error('db down'))
    expect(await svc.afterFailedRun(HOOK, 'session_start_failed')).toBe(false)
    expect(broadcast).not.toHaveBeenCalled()
  })
})
