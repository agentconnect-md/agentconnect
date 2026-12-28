// The meeting service's events (google-meeting-service.md §8.3, §8.5, §9.3): dedupe per ticket, the bound per kind, and what each kind does.
import { afterEach, describe, expect, it } from 'vitest'
import { type MeetingEventKind, type SessionMeetingEvent } from '@agentconnect.md/protocol'
import {
  joinFailedText,
  judgeMeetingEvent,
  MEETING_TICKET_RETENTION_MS,
  MeetingEvents,
  notesFinishedText,
  notesLine,
  type MeetingEventDelivery
} from '../src/meetings/service-events.js'
import type { LocalStore } from '../src/store/local-store.js'
import { openTestStore } from './store-support.js'

const AGENT = '00000000-0000-4000-8000-0000000000a1'
const MEETING = '00000000-0000-4000-8000-0000000000b1'
const TICKET = '00000000-0000-4000-8000-0000000000c1'
const T0 = Date.parse('2026-12-17T10:00:00Z')

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

let ids = 0
const event = (seq: number, kind: MeetingEventKind, over: Partial<SessionMeetingEvent> = {}): SessionMeetingEvent => ({
  eventId: `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
  ticketId: TICKET,
  sessionId: 'session-1',
  agentId: AGENT,
  meetingId: MEETING,
  seq,
  kind,
  requesterUserId: 'user-1',
  at: new Date(T0).toISOString(),
  ...over
})

async function harness(deliveries: MeetingEventDelivery[] = []) {
  store = await openTestStore()
  const s = store
  const h = {
    now: T0,
    done: [] as string[],
    session: 'ok' as MeetingEventDelivery,
    fresh: true
  }
  const take = (what: string) => async (event: SessionMeetingEvent) => {
    const answer = deliveries.shift() ?? 'ok'
    if (answer === 'ok') h.done.push(`${event.seq}:${what}`)
    return answer
  }
  const make = () =>
    new MeetingEvents({
      state: () => s.meetingService,
      session: async () => h.session,
      admitted: take('admitted'),
      notAdmitted: take('not admitted'),
      over: async (event) => void h.done.push(`${event.seq}:over`),
      last: take('last'),
      note: async (event) => {
        // The row a round is kept on is there, and the event is not taken as handled yet.
        expect((await s.meetingService.ticket(event.ticketId))!.highestSeq).toBeLessThan(event.seq)
        return h.fresh
      },
      start: (ticketId) => void h.done.push(`round:${ticketId}`),
      now: () => h.now,
      log: { info: () => undefined, warn: () => undefined }
    })
  const events = make()
  return { h, events, make }
}

describe('judging an event against its ticket', () => {
  it('drops a seq not above the highest delivered, and wakes each once-kind once', () => {
    const first = judgeMeetingEvent(undefined, event(1, 'admitted'), T0)
    expect(first.verdict).toBe('wake')
    expect(first.next).toMatchObject({ highestSeq: 1, woken: ['admitted'] })
    expect(judgeMeetingEvent(first.next, event(1, 'admitted'), T0).verdict).toBe('duplicate')
    expect(judgeMeetingEvent(first.next, event(1, 'ended'), T0).verdict).toBe('duplicate')
    const again = judgeMeetingEvent(first.next, event(2, 'admitted'), T0)
    expect(again).toMatchObject({ verdict: 'bounded', next: { highestSeq: 1, woken: ['admitted'] } })
  })

  it('takes every new stretch of speech, using up no once-kind', () => {
    const one = judgeMeetingEvent(undefined, event(1, 'speech'), T0)
    expect(one).toMatchObject({ verdict: 'wake', next: { highestSeq: 1, woken: [] } })
    expect(judgeMeetingEvent(one.next, event(1, 'speech'), T0).verdict).toBe('duplicate')
    expect(judgeMeetingEvent(one.next, event(2, 'speech'), T0 + 1).verdict).toBe('wake')
    expect(judgeMeetingEvent(one.next, event(2, 'ready'), T0 + 1).verdict).toBe('wake')
  })
})

describe('answering session/meeting-event', () => {
  it('opens the session, ends the rounds and gives the last turn, each once whatever is sent again', async () => {
    const { h, events } = await harness()
    const admitted = event(1, 'admitted')
    expect(await events.handle(admitted)).toEqual({ eventId: admitted.eventId, ok: true })
    expect(await events.handle({ ...admitted, eventId: event(1, 'admitted').eventId })).toMatchObject({ ok: true })
    await events.handle(event(2, 'ended'))
    await events.handle(event(4, 'ready'))
    expect(await events.handle(event(3, 'ended'))).toMatchObject({ ok: true })
    expect(h.done).toEqual(['1:admitted', '2:over', '4:last'])
  })

  it('starts a round for each stretch of speech', async () => {
    const { h, events } = await harness()
    expect(await events.handle(event(1, 'speech'))).toMatchObject({ ok: true })
    expect(await events.handle(event(2, 'speech'))).toMatchObject({ ok: true })
    expect(await events.handle(event(2, 'speech'))).toMatchObject({ ok: true })
    expect(h.done).toEqual([`round:${TICKET}`, `round:${TICKET}`])
    expect(await store!.meetingService.ticket(TICKET)).toMatchObject({ highestSeq: 2, woken: [] })
  })

  it('drops speech whose moment has passed, and starts nothing', async () => {
    const { h, events } = await harness()
    h.fresh = false
    expect(await events.handle(event(1, 'speech'))).toMatchObject({ ok: true })
    expect(h.done).toEqual([])
  })

  it('answers session_gone, whatever the kind, for a meeting whose session is gone', async () => {
    const { h, events } = await harness()
    h.session = 'session_gone'
    for (const kind of ['speech', 'admitted', 'ready'] as const)
      expect(await events.handle(event(1, kind))).toMatchObject({ ok: false, code: 'session_gone' })
    expect([h.done, await store!.meetingService.ticket(TICKET)]).toEqual([[], undefined])
  })

  it('does nothing for a mentioned event', async () => {
    const { h, events } = await harness()
    expect(await events.handle(event(1, 'mentioned'))).toMatchObject({ ok: true })
    expect(h.done).toEqual([])
  })

  it('tells the conversation that asked of a failure only when the bot never got in', async () => {
    const { h, events } = await harness()
    await events.handle(event(1, 'failed'))
    expect(h.done).toEqual(['1:over', '1:not admitted'])
    const ticketId = '00000000-0000-4000-8000-0000000000c2'
    await events.handle(event(1, 'admitted', { ticketId }))
    await events.handle(event(2, 'failed', { ticketId }))
    expect(h.done.slice(2)).toEqual(['1:admitted', '2:over'])
  })

  it('never lets an event dropped by its bound hide an earlier one still to come', async () => {
    const { h, events } = await harness()
    await events.handle(event(1, 'admitted'))
    await events.handle(event(3, 'admitted'))
    await events.handle(event(2, 'ended'))
    expect(h.done).toEqual(['1:admitted', '2:over'])
  })

  it('records nothing for an event it could not take on, so the retry does; and passes session_gone on', async () => {
    const { h, events } = await harness(['unavailable', 'ok', 'session_gone'])
    const ready = event(1, 'ready')
    expect(await events.handle(ready)).toEqual({ eventId: ready.eventId, ok: false, code: 'unavailable' })
    expect(await events.handle(ready)).toEqual({ eventId: ready.eventId, ok: true })
    expect(h.done).toEqual(['1:last'])
    const gone = event(1, 'admitted', { ticketId: '00000000-0000-4000-8000-0000000000c2' })
    expect(await events.handle(gone)).toEqual({ eventId: gone.eventId, ok: false, code: 'session_gone' })
  })

  it('refuses a frame that names another agent than its ticket', async () => {
    const { h, events } = await harness()
    await events.handle(event(1, 'admitted'))
    const other = event(2, 'ready', { agentId: '00000000-0000-4000-8000-0000000000a2' })
    expect(await events.handle(other)).toMatchObject({ ok: false, code: 'session_gone' })
    expect(h.done).toEqual(['1:admitted'])
  })

  it('serializes one ticket’s events, so two at once never pass the same bound', async () => {
    const { h, events } = await harness()
    await Promise.all([events.handle(event(1, 'admitted')), events.handle(event(2, 'admitted'))])
    expect(h.done).toEqual(['1:admitted'])
  })

  it('keeps the bound across a restart, and forgets a ticket past its lifetime', async () => {
    const { h, events, make } = await harness()
    await events.handle(event(1, 'ready'))
    expect(await make().handle(event(2, 'ready'))).toMatchObject({ ok: true })
    expect(h.done).toEqual(['1:last'])
    expect(await store!.meetingService.ticket(TICKET)).toMatchObject({ highestSeq: 1, woken: ['ready'] })
    h.now += MEETING_TICKET_RETENTION_MS + 1
    await events.prune(0)
    expect(await store!.meetingService.ticket(TICKET)).toBeUndefined()
  })
})

describe('what the daemon says itself', () => {
  const link = 'https://console.example.test/acme/artifacts/notes-1'

  it('says where the notes are, and in a console join’s conversation whose meeting it is (§14)', () => {
    expect(notesLine(link, false)).toBe(`The notetaker is in the call. The notes, live: ${link}`)
    expect(notesLine(link, true)).toContain('from the console')
    expect(notesLine(link, true)).toContain(link)
  })

  it('asks for the reason of a failed join, and for one sentence with the link in a mail conversation', () => {
    expect(joinFailedText(MEETING, false)).toContain('Call getMeeting for the reason')
    expect(joinFailedText(MEETING, false)).not.toContain('from the console')
    expect(joinFailedText(MEETING, false)).toContain('asked to join and nobody let it in')
    expect(joinFailedText(MEETING, true)).toContain('from the console')
    expect(notesFinishedText(MEETING, link)).toContain(link)
  })

  it('never says that a meeting is recorded, since one that is transcribed only gets the same lines (§7.5)', () => {
    for (const text of [
      notesLine(link, false),
      notesLine(link, true),
      joinFailedText(MEETING, true),
      notesFinishedText(MEETING, link)
    ])
      expect(text).not.toMatch(/record/)
  })
})
