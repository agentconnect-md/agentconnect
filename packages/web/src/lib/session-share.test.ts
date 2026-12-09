import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import { applyPendingShare, memberCanUseAgent, stagePendingShare } from '@/lib/session-share'

const noWait = async () => undefined

describe('memberCanUseAgent', () => {
  it('lets owners use any agent, everyone use an open one, and listed members a shared one', () => {
    const shared = { visibility: 'restricted' as const, sharedWith: ['u-ana'] }
    expect(memberCanUseAgent({ userId: 'u-sam', role: 'owner' }, shared)).toBe(true)
    expect(memberCanUseAgent({ userId: 'u-ana', role: 'collaborator' }, shared)).toBe(true)
    expect(memberCanUseAgent({ userId: 'u-sam', role: 'collaborator' }, shared)).toBe(false)
    expect(memberCanUseAgent({ userId: 'u-sam', role: 'collaborator' }, { visibility: 'org', sharedWith: [] })).toBe(
      true
    )
  })
})

describe('applyPendingShare', () => {
  it('shares each session of a staged conversation once, with the people picked', async () => {
    const put = vi.fn(async () => undefined)
    stagePendingShare('pg_once', ['u-sam', 'u-ana'])
    await applyPendingShare('pg_once', 's-1', put, noWait)
    await applyPendingShare('pg_once', 's-2', put, noWait)
    expect(applyPendingShare('pg_once', 's-1', put, noWait)).toBeUndefined()
    expect(put.mock.calls).toEqual([
      ['s-1', ['u-sam', 'u-ana']],
      ['s-2', ['u-sam', 'u-ana']]
    ])
  })

  it('leaves conversations started without people alone', () => {
    const put = vi.fn(async () => undefined)
    stagePendingShare('pg_alone', [])
    expect(applyPendingShare('pg_alone', 's-1', put, noWait)).toBeUndefined()
    expect(applyPendingShare('pg_unknown', 's-1', put, noWait)).toBeUndefined()
    expect(put).not.toHaveBeenCalled()
  })

  it('waits for the session row while it 404s, and gives up on any other refusal', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const put = vi
      .fn()
      .mockRejectedValueOnce(new ApiError('not found', 404))
      .mockRejectedValueOnce(new ApiError('not found', 404))
      .mockResolvedValueOnce(undefined)
    stagePendingShare('pg_wait', ['u-sam'])
    await applyPendingShare('pg_wait', 's-1', put, noWait)
    expect(put).toHaveBeenCalledTimes(3)

    const refused = vi.fn().mockRejectedValue(new ApiError('forbidden', 403))
    stagePendingShare('pg_refused', ['u-sam'])
    await applyPendingShare('pg_refused', 's-1', refused, noWait)
    expect(refused).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
