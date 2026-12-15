// HookPauseService over faked repos: the streak it asks for, what a quota pause is called, and the standing-driven resume.
import { describe, it, expect, vi } from 'vitest'
import { FakeClock } from '../../test/fakes/fake-clock.js'
import { AgentId, DaemonId, HookId, OrgId } from '../domain/ids.js'
import type { OrgStanding, OrgStandingVerdict } from '../key-server/org-standing.js'
import type { AgentRecord, HookPauseStreak, HookRecord } from '../persistence/ports.js'
import {
  HOOK_PAUSE_MIN_SPAN_MS,
  HOOK_PAUSE_THRESHOLD,
  HOOK_PAUSED_OUT_OF_CREDITS,
  HOOK_RESUME_SWEEP_INTERVAL_MS,
  HookPauseService
} from './hook-pause.js'

const NOW = Date.parse('2026-07-10T00:00:00.000Z')
const ORG = OrgId('org_hookpause000000000000000')
const HOOK = HookId('11111111-1111-4111-8111-111111111111')
const AGENT = AgentId('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
const CLOUD_SET = 'cloud-set'
const OWN_SET = 'own-set'

function hook(over: Partial<HookRecord> = {}): HookRecord {
  return { id: HOOK, orgId: ORG, agentId: AGENT, pausedReason: null, pausedAt: null, ...over } as HookRecord
}

function make(opts: { setId?: string; standing?: OrgStandingVerdict; paused?: HookRecord[] } = {}) {
  const clock = new FakeClock(NOW)
  const state = { reason: null as string | null }
  const pauseOnFailureStreak = vi.fn(async (_id: HookId, streak: HookPauseStreak, at: Date) => {
    state.reason = streak.reason
    return hook({ pausedReason: streak.reason, pausedAt: at })
  })
  const repausedAs = vi.fn(async (_id: HookId, from: string, to: string) => {
    if (state.reason !== from) return null
    state.reason = to
    return hook({ pausedReason: to, pausedAt: new Date(NOW) })
  })
  const resume = vi.fn(async (_org: OrgId, id: HookId) => hook({ id }))
  const check = vi.fn(async (_orgId: string): Promise<OrgStandingVerdict> => opts.standing ?? { allowed: true })
  const standing: OrgStanding = { check }
  const converge = vi.fn(async () => {})
  const svc = new HookPauseService({
    hooks: { pauseOnFailureStreak, repausedAs, resume, listPaused: vi.fn(async () => opts.paused ?? []) },
    agents: {
      getUnscoped: async () => ({ id: AGENT, setId: opts.setId ?? CLOUD_SET, daemonId: null }) as unknown as AgentRecord
    },
    memberSets: {
      get: async (setId: string) => ({ id: setId, orgId: setId === CLOUD_SET ? null : ORG }) as never,
      setIdOf: async (_daemonId: DaemonId) => null
    },
    standing,
    converge,
    clock
  })
  return { svc, clock, pauseOnFailureStreak, repausedAs, resume, check, converge }
}

describe('HookPauseService.afterFailedRun', () => {
  it('asks for ten failures with this reason, the first a day old, and converges a pause', async () => {
    const h = make()
    await h.svc.afterFailedRun(HOOK, 'session_start_failed')
    expect(h.pauseOnFailureStreak).toHaveBeenCalledWith(
      HOOK,
      {
        reason: 'session_start_failed',
        threshold: HOOK_PAUSE_THRESHOLD,
        startedBy: new Date(NOW - HOOK_PAUSE_MIN_SPAN_MS)
      },
      new Date(NOW)
    )
    expect(HOOK_PAUSE_THRESHOLD).toBe(10)
    expect(HOOK_PAUSE_MIN_SPAN_MS).toBe(24 * 60 * 60 * 1000)
    expect(h.converge).toHaveBeenCalledWith(expect.objectContaining({ pausedReason: 'session_start_failed' }))
    expect(h.check).not.toHaveBeenCalled()
  })

  it.each([undefined, 'daemon_offline', 'superseded', 'dispatch_timeout'])('ignores %s', async (reason) => {
    const h = make()
    await h.svc.afterFailedRun(HOOK, reason)
    expect(h.pauseOnFailureStreak).not.toHaveBeenCalled()
  })

  it('names a Cloud quota pause out of credits while the organization may not start Cloud compute', async () => {
    const h = make({ standing: { allowed: false, reason: 'suspended', status: 402, message: 'no credit' } })
    await h.svc.afterFailedRun(HOOK, 'provider_quota_exhausted')
    expect(h.repausedAs).toHaveBeenCalledWith(HOOK, 'provider_quota_exhausted', HOOK_PAUSED_OUT_OF_CREDITS)
    expect(h.converge).toHaveBeenCalledWith(expect.objectContaining({ pausedReason: HOOK_PAUSED_OUT_OF_CREDITS }))
  })

  it.each([
    [
      'a self-hosted placement',
      { setId: OWN_SET, standing: { allowed: false, reason: 'suspended', status: 402, message: 'x' } }
    ],
    ['an organization in good standing', { standing: { allowed: true } }],
    ['a standing nobody can read', { standing: { allowed: false, reason: 'unavailable', message: 'x' } }]
  ] as const)('keeps a quota pause as it is on %s', async (_label, opts) => {
    const h = make(opts as Parameters<typeof make>[0])
    await h.svc.afterFailedRun(HOOK, 'provider_quota_exhausted')
    expect(h.repausedAs).not.toHaveBeenCalled()
    expect(h.converge).toHaveBeenCalledWith(expect.objectContaining({ pausedReason: 'provider_quota_exhausted' }))
  })

  it('never throws when the check fails', async () => {
    const h = make()
    h.pauseOnFailureStreak.mockRejectedValueOnce(new Error('db down'))
    await expect(h.svc.afterFailedRun(HOOK, 'session_start_failed')).resolves.toBeUndefined()
    expect(h.converge).not.toHaveBeenCalled()
  })
})

describe('HookPauseService.sweep', () => {
  const outOfCredits = hook({ pausedReason: HOOK_PAUSED_OUT_OF_CREDITS, pausedAt: new Date(NOW - 60_000) })

  it('resumes an out-of-credits pause once the organization may start Cloud compute again', async () => {
    const h = make({ paused: [outOfCredits], standing: { allowed: true } })
    expect(await h.svc.sweep()).toBe(1)
    expect(h.resume).toHaveBeenCalledWith(ORG, HOOK, new Date(NOW), { reason: HOOK_PAUSED_OUT_OF_CREDITS })
    expect(h.converge).toHaveBeenCalledOnce()
  })

  it('keeps it paused while the organization is still refused', async () => {
    const h = make({
      paused: [outOfCredits],
      standing: { allowed: false, reason: 'suspended', status: 402, message: 'no credit' }
    })
    expect(await h.svc.sweep()).toBe(0)
    expect(h.resume).not.toHaveBeenCalled()
  })

  it('runs on its interval once started, and not after it stops', async () => {
    const h = make({ paused: [outOfCredits], standing: { allowed: true } })
    h.svc.start()
    h.clock.advance(HOOK_RESUME_SWEEP_INTERVAL_MS)
    await vi.waitFor(() => expect(h.resume).toHaveBeenCalledOnce())
    h.svc.stop()
    h.clock.advance(HOOK_RESUME_SWEEP_INTERVAL_MS)
    await Promise.resolve()
    expect(h.resume).toHaveBeenCalledOnce()
  })
})
