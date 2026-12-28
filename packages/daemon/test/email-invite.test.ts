// A calendar invite in an admitted mail (meeting-notetaker.md §7): consumed without a turn when the meetings path takes it, ordinary mail otherwise.
import { describe, expect, it, vi } from 'vitest'
import type { RdMsgIm, WireEmailAdapterExt } from '@agentconnect.md/protocol'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import type { EmailConnection } from '../src/platforms/email/connection.js'
import { EmailMembers } from '../src/platforms/email/members.js'
import { emailRelayIngress, type EmailInvite } from '../src/platforms/email/module.js'

const AGENT = 'helper@mail.example.test'
const AGENT_ID = '00000000-0000-4000-8000-0000000000a1'
const ALICE = 'alice@corp.example.test'
const CALENDAR = { method: 'REQUEST', text: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n' }

function delivery(ext: WireEmailAdapterExt): { msg: RdMsgIm; normalized: NormalizedMessage } {
  const normalized = {
    msgId: `email:${AGENT}:${ext.messageId}`,
    platform: 'email',
    channel: `dm:${ext.from.address}`,
    thread: ext.messageId,
    sender: { id: ext.from.address, isBot: false },
    text: 'Invitation',
    mentionedBots: [],
    isDm: true,
    source: 'user',
    adapterExt: { email: ext }
  } as unknown as NormalizedMessage
  return { msg: { msgId: normalized.msgId, agentId: AGENT_ID, integrationId: 'int-email' } as RdMsgIm, normalized }
}

function mail(over: Record<string, unknown> = {}): WireEmailAdapterExt {
  return {
    from: { address: ALICE, name: 'Alice' },
    to: [{ address: AGENT }],
    cc: [],
    subject: 'Invitation: Release planning',
    messageId: 'invite@corp.example.test',
    references: [],
    attachments: [],
    calendar: CALENDAR,
    ...over
  } as WireEmailAdapterExt
}

function ingress(
  invite: (mail: EmailInvite) => Promise<'consumed' | 'ordinary'>,
  whoMayWrite: 'members' | 'anyone' = 'anyone',
  ask?: () => Promise<undefined>
) {
  const conn = { address: AGENT } as unknown as EmailConnection
  const members = new EmailMembers({
    ask:
      ask ??
      (async (_agent: string, addresses: string[]) => ({
        members: addresses.filter((a) => a === ALICE).map((address) => ({ address, consoleUserId: 'user-alice' })),
        outsiders: addresses.filter((a) => a !== ALICE),
        outsideSenders: 'admitted' as const
      })),
    now: () => 0
  })
  const rows = new Map<string, { direction: string }>()
  const record = vi.fn(async (row: { messageId: string; direction: string }) => {
    if (rows.has(row.messageId)) return false
    rows.set(row.messageId, row)
    return true
  })
  const get = vi.fn(async (_address: string, messageId: string) => rows.get(messageId))
  const received = vi.fn(invite)
  const strategy = emailRelayIngress({
    connection: () => conn,
    members,
    placeExternal: () => {},
    whoMayWrite: () => whoMayWrite,
    store: () => ({ emailMessages: { record, get } as never }),
    invite: received,
    now: () => 5,
    warn: () => {}
  })
  return { strategy, record, received }
}

describe('an invite in an admitted mail', () => {
  it('is consumed without a turn and acked as admitted once the meetings path takes it, its row kept without the calendar text', async () => {
    const { strategy, record, received } = ingress(async () => 'consumed')
    const { msg, normalized } = delivery(mail())
    const trace = { stage: '' }
    expect(await strategy.prepare(msg, normalized, trace)).toBe('admitted')
    expect(trace.stage).toBe('email:invite')
    expect(received).toHaveBeenCalledWith({
      agentId: AGENT_ID,
      integrationId: 'int-email',
      message: normalized,
      messageId: 'invite@corp.example.test',
      subject: 'Invitation: Release planning',
      calendar: CALENDAR,
      requester: { kind: 'console', userId: 'user-alice' },
      requesterName: 'Alice'
    })
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'invite@corp.example.test', direction: 'received' })
    )
    const stored = JSON.parse((record.mock.calls[0] as unknown as [{ mail: string }])[0].mail)
    expect(stored.calendar).toBeUndefined()
    expect(stored.participants).toEqual([ALICE])
  })

  it('asks as no one for a sender outside the organization', async () => {
    const { strategy, received } = ingress(async () => 'consumed')
    const { msg, normalized } = delivery(mail({ outsider: true }))
    expect(await strategy.prepare(msg, normalized, { stage: '' })).toBe('admitted')
    expect(received.mock.calls[0]![0]).toMatchObject({ requester: null, requesterName: undefined })
  })

  it('is acked as admitted again on a redelivery of the same Message-ID, without being read a second time', async () => {
    const { strategy, record, received } = ingress(async () => 'consumed')
    const first = delivery(mail())
    expect(await strategy.prepare(first.msg, first.normalized, { stage: '' })).toBe('admitted')
    const again = delivery(mail())
    expect(await strategy.prepare(again.msg, again.normalized, { stage: '' })).toBe('admitted')
    expect(received).toHaveBeenCalledTimes(1)
    expect(record).toHaveBeenCalledTimes(1)
  })

  it('goes to the agent as ordinary mail when the meetings path leaves it, or when there is no calendar part', async () => {
    const ordinary = ingress(async () => 'ordinary')
    const one = delivery(mail())
    expect(await ordinary.strategy.prepare(one.msg, one.normalized, { stage: '' })).toBe('dispatch')
    expect(ordinary.record).not.toHaveBeenCalled()
    const plain = ingress(async () => 'consumed')
    const bare = delivery(mail({ calendar: undefined }))
    expect(await plain.strategy.prepare(bare.msg, bare.normalized, { stage: '' })).toBe('dispatch')
    expect(plain.received).not.toHaveBeenCalled()
  })

  it('is refused, so redelivered, when the invite could not be handled', async () => {
    const { strategy } = ingress(async () => {
      throw new Error('store unavailable')
    })
    const { msg, normalized } = delivery(mail())
    expect(await strategy.prepare(msg, normalized, { stage: '' })).toBe('refused')
  })

  it('keeps the calendar text out of an ordinary mail’s index row too', async () => {
    const { strategy, record } = ingress(async () => 'ordinary')
    const { msg, normalized } = delivery(mail())
    await strategy.onAdmitted!(msg, normalized, false, false)
    const stored = JSON.parse((record.mock.calls[0] as unknown as [{ mail: string }])[0].mail)
    expect(stored.calendar).toBeUndefined()
    expect(stored.subject).toBe('Invitation: Release planning')
  })
})

describe('an automatic mail that cancels an event', () => {
  const CANCEL = { method: 'CANCEL', text: 'BEGIN:VCALENDAR\r\nMETHOD:CANCEL\r\nEND:VCALENDAR\r\n' }
  const automatic = (over: Record<string, unknown> = {}) =>
    delivery(mail({ automatic: true, calendar: CANCEL, ...over }))

  it.each(['consumed', 'ordinary'] as const)(
    'is settled with no record when the meetings path finds it %s',
    async (found) => {
      const { strategy, record, received } = ingress(async () => found)
      const { msg, normalized } = automatic()
      expect(await strategy.admit!(msg, normalized)).toBe('settled')
      expect(received.mock.calls[0]![0]).toMatchObject({
        calendar: CANCEL,
        cancelOnly: true,
        requester: { kind: 'console', userId: 'user-alice' }
      })
      expect(record).not.toHaveBeenCalled()
    }
  )

  it('passes the same member check as any mail', async () => {
    const stranger = { from: { address: 'eve@outside.example.test' }, inReplyTo: 'm1@corp.example.test' }
    const members = ingress(async () => 'consumed', 'members')
    const refused = automatic(stranger)
    expect(await members.strategy.admit!(refused.msg, refused.normalized)).toBe('rejected')
    expect(members.received).not.toHaveBeenCalled()
    const anyone = ingress(async () => 'consumed')
    const taken = automatic(stranger)
    expect(await anyone.strategy.admit!(taken.msg, taken.normalized)).toBe('settled')
    expect(anyone.received.mock.calls[0]![0]).toMatchObject({ requester: null })
  })

  it('schedules nothing, whatever else its calendar part says', async () => {
    const { strategy, received } = ingress(async () => 'consumed')
    for (const calendar of [{ method: 'CANCEL', text: 'BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\n' }, undefined]) {
      const { msg, normalized } = automatic({ calendar })
      expect(await strategy.admit!(msg, normalized)).toBe('settled')
    }
    expect(received).not.toHaveBeenCalled()
  })

  it('comes again when nobody can say whether its sender is a member, and is not read meanwhile', async () => {
    const { strategy, received } = ingress(
      async () => 'consumed',
      'anyone',
      async () => undefined
    )
    for (const ext of [mail({ automatic: true, calendar: CANCEL }), mail()]) {
      const { msg, normalized } = delivery(ext)
      expect(await strategy.admit!(msg, normalized)).toBe('retry')
    }
    expect(received).not.toHaveBeenCalled()
  })

  it('comes again when the cancellation could not be kept', async () => {
    const { strategy } = ingress(async () => {
      throw new Error('store unavailable')
    })
    const { msg, normalized } = automatic()
    expect(await strategy.admit!(msg, normalized)).toBe('retry')
  })
})
