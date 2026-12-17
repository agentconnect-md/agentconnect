import { describe, expect, it } from 'vitest'
import { Accounts, AccountError, BOT_DISPLAY_NAME } from '../src/accounts/accounts.js'
import { prisma } from './setup.db.js'

const clock = { now: () => new Date('2026-12-17T10:00:00Z') }

describe('Accounts', () => {
  it('adds an account lowercased under the shared display name and refuses a duplicate', async () => {
    const accounts = new Accounts(prisma, clock)
    const row = await accounts.add({ email: 'Notetaker@Bots.Example.Test' })
    expect(row).toMatchObject({
      email: 'notetaker@bots.example.test',
      domain: 'bots.example.test',
      displayName: BOT_DISPLAY_NAME,
      state: 'healthy'
    })
    await expect(accounts.add({ email: 'notetaker@bots.example.test' })).rejects.toBeInstanceOf(AccountError)
  })

  it('marks an account unhealthy with its reason, and healthy again', async () => {
    const accounts = new Accounts(prisma, clock)
    const row = await accounts.add({ email: 'notetaker@bots.example.test', maxMeetings: 5 })
    await accounts.markUnhealthy(row.id, 'no Google session after sign-in')
    expect(await accounts.list()).toEqual([
      expect.objectContaining({
        state: 'unhealthy',
        unhealthyReason: 'no Google session after sign-in',
        maxMeetings: 5,
        liveMeetings: 0
      })
    ])
    const healthy = await accounts.markHealthy('NOTETAKER@bots.example.test')
    expect(healthy).toMatchObject({ state: 'healthy', unhealthyReason: null, consecutiveFailures: 0 })
    expect((await accounts.disable('notetaker@bots.example.test')).state).toBe('disabled')
    await expect(accounts.disable('nobody@bots.example.test')).rejects.toBeInstanceOf(AccountError)
  })
})

describe('the live-row indexes (§10.1)', () => {
  async function meeting(state: 'joining' | 'ended', code = 'abc-defg-hij', org = 'org-1') {
    return prisma.meeting.create({
      data: {
        orgId: org,
        agentId: '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11',
        sessionId: 'session-1',
        requesterUserId: 'user-1',
        agentName: 'Helper',
        routeTicket: 'amrt1.x.y',
        meetingCode: code,
        state
      }
    })
  }

  it('allows one live meeting per organization and code, any number of ended ones, and other organizations', async () => {
    await meeting('ended')
    await meeting('ended')
    await meeting('joining')
    await meeting('joining', 'abc-defg-hij', 'org-2')
    await expect(meeting('joining')).rejects.toThrow()
  })

  it('allows one live attempt per account and code, and per pod slot', async () => {
    const account = await prisma.botAccount.create({
      data: { email: 'a@bots.example.test', domain: 'bots.example.test', displayName: BOT_DISPLAY_NAME }
    })
    const pod = await prisma.pod.create({ data: { claimName: 'claim-1', state: 'ready', slots: 4 } })
    const first = await meeting('joining')
    const second = await meeting('joining', 'xyz-abcd-efg')
    const attempt = (meetingId: string, part: number, slot: number, code: string) =>
      prisma.meetingAttempt.create({
        data: { meetingId, part, meetingCode: code, podId: pod.id, slot, accountId: account.id, state: 'assigned' }
      })
    await attempt(first.id, 1, 0, 'abc-defg-hij')
    await expect(attempt(first.id, 2, 1, 'abc-defg-hij')).rejects.toThrow()
    await expect(attempt(second.id, 1, 0, 'xyz-abcd-efg')).rejects.toThrow()
    await attempt(second.id, 1, 1, 'xyz-abcd-efg')
  })
})
