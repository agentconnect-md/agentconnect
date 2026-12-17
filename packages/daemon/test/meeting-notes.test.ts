// A meeting's notes (meeting-notetaker.md §6): the run's prompt and source, its history read, the sweep, the link turn and the transcript read.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NotesSourceMeetingPage, type AgentMeetingsSpec } from '@agentconnect.md/protocol'
import { readMeetingTranscript } from '../src/cp/control/notes-source.js'
import { MeetingNotes, MEETING_NOTES_RETRY_MS, type MeetingNotesDeps } from '../src/meetings/notes.js'
import { executeTool, type OpsDeps } from '../src/mcp/ops.js'
import { readMeetingHistory } from '../src/notes/history.js'
import {
  MEETING_NO_RECORDING_LINE,
  MEETING_NO_TRANSCRIPT_LINE,
  MEETING_NOTES_MAX_SEGMENTS,
  meetingNotesPrompt,
  meetingNotesRunMessage,
  meetingNotesTitle,
  notesMeetingRequester,
  readMeetingForNotes,
  type MeetingNotesJob
} from '../src/notes/meeting.js'
import { NotesRuns } from '../src/notes/run.js'
import { NotesWatch, type NotesRunResult } from '../src/notes/watch.js'
import type { LocalStore } from '../src/store/local-store.js'
import type { MeetingRecord, MeetingTranscriptRow } from '../src/store/meetings.js'
import { openTestStore } from './store-support.js'

const AGENT = '00000000-0000-4000-8000-0000000000a1'
const INT = '00000000-0000-4000-8000-0000000000b1'
const MEETING_ID = '00000000-0000-4000-8000-0000000000c1'
const T0 = Date.parse('2026-12-15T10:00:00.000Z')
const SPEC: AgentMeetingsSpec = {
  location: { kind: 'computer', computerId: '11111111-1111-4111-8111-111111111111' },
  displayName: 'Notetaker',
  notes: true
}

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

function meeting(overrides: Partial<MeetingRecord> = {}): MeetingRecord {
  return {
    meetingId: MEETING_ID,
    agentId: AGENT,
    orgId: 'org-1',
    code: 'abc-defg-hij',
    requester: { kind: 'member', platform: 'slack', integrationId: INT, userId: 'U0ALICE' },
    requesterName: 'Alice',
    sessionKey: 'slack:C1:1700000000.000100:agent',
    sessionId: 'session-1',
    location: SPEC.location,
    displayName: 'Notetaker',
    instructions: 'focus on the release plan',
    title: null,
    attendees: null,
    state: 'ended',
    reason: null,
    detail: null,
    attempts: 1,
    knockedAt: T0,
    joinedAt: T0 + 30_000,
    endedAt: T0 + 3_600_000,
    notifiedAt: null,
    ownerId: null,
    createdAt: T0,
    updatedAt: T0 + 3_600_000,
    ...overrides
  }
}

const row = (seq: number, text: string | null, speaker: string | null = 'Alice'): MeetingTranscriptRow => ({
  meetingId: MEETING_ID,
  seq,
  startedAt: T0 + seq * 10_000,
  endedAt: T0 + seq * 10_000 + 10_000,
  speaker: text === null ? null : speaker,
  text
})

// A transcript reader over rows held in memory, newest first as the store answers.
function reader(rows: MeetingTranscriptRow[]) {
  return {
    transcript: async (_meetingId: string, before: number | undefined, limit: number) =>
      [...rows]
        .sort((a, b) => b.seq - a.seq)
        .filter((r) => before === undefined || r.seq < before)
        .slice(0, limit)
  }
}

const job = (overrides: Partial<MeetingNotesJob> = {}): MeetingNotesJob => ({
  agentId: AGENT,
  meeting: meeting(),
  title: 'Meeting abc-defg-hij · 2026-12-15',
  ...overrides
})

describe('a meeting notes run', () => {
  it('quotes the transcript between nonce markers, with the asks, the gaps and the title', async () => {
    const reading = await readMeetingForNotes(
      reader([row(1, 'We ship on Friday.'), row(2, null), row(3, 'Bob owes the changelog.', null)]),
      MEETING_ID
    )
    expect(reading.segments.map((s) => s.seq)).toEqual([1, 3])
    const prompt = meetingNotesPrompt(job(), reading, 'n0nce')
    expect(prompt).toContain('<<<MEETING-TRANSCRIPT n0nce')
    expect(prompt).toContain('MEETING-TRANSCRIPT n0nce>>>')
    expect(prompt).toContain(
      JSON.stringify({ time: new Date(T0 + 10_000).toISOString(), speaker: 'Alice', text: 'We ship on Friday.' })
    )
    expect(prompt).toContain('"speaker":"unknown","text":"Bob owes the changelog."')
    expect(prompt).toContain('"focus on the release plan"')
    expect(prompt).toContain('titled "Meeting abc-defg-hij · 2026-12-15"')
    expect(prompt).toContain(
      `Audio was lost or not transcribed from ${new Date(T0 + 20_000).toISOString()} to ${new Date(T0 + 30_000).toISOString()}.`
    )
    expect(prompt).toContain('Action items')
    expect(prompt).toContain('in the language the meeting was held in')
    expect(prompt).not.toContain('Only the newest')
    const again = meetingNotesPrompt(job({ artifactId: 'art-1' }), reading, 'n0nce')
    expect(again).toContain('fetchArtifact` (artifactId "art-1")')
    expect(again).toContain('publishArtifact` (artifactId "art-1")')
  })

  it('keeps the newest segments past the cap and says so', async () => {
    const rows = Array.from({ length: MEETING_NOTES_MAX_SEGMENTS + 5 }, (_, i) => row(i + 1, `line ${i + 1}`))
    const reading = await readMeetingForNotes(reader(rows), MEETING_ID)
    expect(reading.dropped).toBe(true)
    expect(reading.segments.length).toBe(MEETING_NOTES_MAX_SEGMENTS)
    expect(reading.segments[0]!.seq).toBe(6)
    expect(reading.segments.at(-1)!.seq).toBe(MEETING_NOTES_MAX_SEGMENTS + 5)
    expect(meetingNotesPrompt(job(), reading, 'n')).toContain(
      `Only the newest ${MEETING_NOTES_MAX_SEGMENTS} segments are included`
    )
  })

  it('starts on a fresh notes coordinate, headless, carrying the meeting source and its requester', () => {
    const msg = meetingNotesRunMessage(job(), 'slack', 'run-1', 'the prompt')
    expect(msg).toMatchObject({
      msgId: 'notes:run-1',
      source: 'system',
      platform: 'slack',
      channel: 'notes:meeting',
      thread: 'notes:run-1',
      headless: true,
      syntheticChannel: true,
      initialSessionTitle: 'Meeting abc-defg-hij · 2026-12-15',
      notesSource: {
        kind: 'meeting',
        meetingId: MEETING_ID,
        requester: { kind: 'member', platform: 'slack', integrationId: INT, userId: 'U0ALICE' }
      }
    })
    const console = meetingNotesRunMessage(
      job({ meeting: meeting({ requester: { kind: 'console', userId: 'user-1' } }) }),
      'slack',
      'run-2',
      'p'
    )
    expect(console.notesSource).toEqual({
      kind: 'meeting',
      meetingId: MEETING_ID,
      requester: { kind: 'console', userId: 'user-1' }
    })
    // A chat identity whose bot id is not one the Control Plane can name is left out, not sent malformed.
    expect(notesMeetingRequester({ kind: 'member', platform: 'slack', integrationId: 'int-1', userId: 'U1' })).toBe(
      undefined
    )
  })

  it('titles the notes by code and the day in the requester’s zone', () => {
    const late = meeting({ joinedAt: Date.parse('2026-12-15T23:30:00.000Z') })
    expect(meetingNotesTitle(late)).toBe('Meeting abc-defg-hij · 2026-12-15')
    expect(meetingNotesTitle(late, 'Asia/Shanghai')).toBe('Meeting abc-defg-hij · 2026-12-16')
    expect(meetingNotesTitle(late, 'Not/AZone')).toBe('Meeting abc-defg-hij · 2026-12-15')
    expect(meetingNotesTitle({ ...late, title: 'Release planning' }, 'Asia/Shanghai')).toBe('Release planning')
  })

  it('carries an invite’s attendees when the job has them, and no requester when the invite had none (§7)', () => {
    const invited = meetingNotesRunMessage(
      job({
        meeting: meeting({ requester: null, title: 'Release planning' }),
        title: 'Release planning',
        attendees: ['alice@corp.example.test', 'bob@corp.example.test']
      }),
      'email',
      'run-3',
      'p'
    )
    expect(invited.notesSource).toEqual({
      kind: 'meeting',
      meetingId: MEETING_ID,
      attendees: ['alice@corp.example.test', 'bob@corp.example.test']
    })
    expect(invited.initialSessionTitle).toBe('Release planning')
    // The frame takes at most 200 entries, so they are lower-cased, deduplicated and capped before sending.
    const many = Array.from({ length: 250 }, (_, i) => `P${i}@Corp.Example.Test`)
    const capped = meetingNotesRunMessage(job({ attendees: [...many, 'p0@corp.example.test'] }), 'email', 'run-4', 'p')
    const sent = capped.notesSource?.kind === 'meeting' ? capped.notesSource.attendees : undefined
    expect(sent).toHaveLength(200)
    expect(sent?.[0]).toBe('p0@corp.example.test')
    expect(new Set(sent).size).toBe(200)
  })

  it('reads earlier segments of its own meeting in pages through readConversationHistory', async () => {
    const read = reader([row(1, 'one'), row(2, null), row(3, 'three'), row(4, 'four'), row(5, 'five')])
    const first = await readMeetingHistory(read, job(), { limit: 2 }, 'n')
    expect(first).toContain('Segments: 2')
    expect(first).toContain('"text":"four"')
    expect(first).toContain('"text":"five"')
    expect(first).toContain('pass cursor "4.0"')
    const second = await readMeetingHistory(read, job(), { limit: 2, cursor: '4.0' }, 'n')
    expect(second).toContain('"text":"one"')
    expect(second).toContain('"text":"three"')
    expect(second).toContain('Audio was lost or not transcribed')
    expect(second).toContain('holds no earlier segments')
    const before = await readMeetingHistory(read, job(), { before: new Date(T0 + 40_000).toISOString() }, 'n')
    expect(before).toContain('"text":"three"')
    expect(before).not.toContain('"text":"four"')

    const ctx = { agentId: AGENT, platform: 'slack', channel: 'notes:meeting', thread: 'notes:run-1', tools: [] }
    const live = { notesRun: async () => ({ kind: 'meeting', job: job(), read }) } as unknown as OpsDeps
    await expect(executeTool(ctx as never, 'readConversationHistory', { limit: 1 }, live)).resolves.toMatch(
      /"text":"five"/
    )
  })

  it('runs over the stored transcript and keeps the run while its session is live; nothing transcribed runs nothing', async () => {
    let during: unknown
    const sent: unknown[] = []
    const read = reader([row(1, 'hello')])
    const runs = new NotesRuns({
      platformOf: () => undefined,
      meetingPlatform: async () => 'slack',
      meetingTranscript: read,
      dispatch: async (_agentId, msg, onSessionReady) => {
        sent.push(msg)
        onSessionReady('session-9')
        during = runs.runOf('session-9')
        runs.notePublished('session-9', 'art-9')
        return 'session-9'
      },
      newId: () => 'run-9'
    })
    expect(await runs.runMeeting(job())).toEqual({ artifactId: 'art-9' })
    expect(during).toMatchObject({ kind: 'meeting', job: job(), read })
    expect(runs.runOf('session-9')).toBeUndefined()
    expect(sent[0]).toMatchObject({ thread: 'notes:run-9', notesSource: { kind: 'meeting' } })
    const empty = new NotesRuns({
      platformOf: () => undefined,
      meetingPlatform: async () => 'slack',
      meetingTranscript: reader([row(1, null)]),
      dispatch: async () => Promise.reject(new Error('no run expected')),
      newId: () => 'run-x'
    })
    expect(await empty.runMeeting(job())).toEqual({})
  })

  it('files only the recording’s line when nothing was transcribed but the call was recorded and the CP files it', async () => {
    for (const recorded of [true, false]) {
      const sent: { text: string }[] = []
      const asked: string[] = []
      const runs = new NotesRuns({
        platformOf: () => undefined,
        meetingPlatform: async () => 'slack',
        meetingTranscript: reader([row(1, null)]),
        meetingRecording: (j) => {
          asked.push(j.meeting.meetingId)
          return recorded
        },
        dispatch: async (_agentId, msg, onSessionReady) => {
          sent.push(msg)
          onSessionReady('session-r')
          runs.notePublished('session-r', 'art-r')
          return 'session-r'
        },
        newId: () => 'run-r'
      })
      expect(await runs.runMeeting(job())).toEqual(recorded ? { artifactId: 'art-r' } : {})
      expect(asked).toEqual([MEETING_ID])
      expect(sent).toHaveLength(recorded ? 1 : 0)
      if (!recorded) continue
      const text = sent[0]!.text
      expect(text).toContain(`   ${MEETING_NO_TRANSCRIPT_LINE}`)
      // If the publish went out without the recording, the line is replaced so it never promises audio that is not there.
      expect(text).toContain('the recording could not be attached')
      expect(text).toContain(`   ${MEETING_NO_RECORDING_LINE}`)
      expect(text).toContain('exactly this one line and nothing else')
      expect(text).toContain('titled "Meeting abc-defg-hij · 2026-12-15"')
      expect(text).not.toContain('MEETING-TRANSCRIPT')
      expect(text).not.toContain('readConversationHistory')
    }
    // A transcript wins: the recording does not change what a run over speech writes.
    const spoken: { text: string }[] = []
    const runs = new NotesRuns({
      platformOf: () => undefined,
      meetingPlatform: async () => 'slack',
      meetingTranscript: reader([row(1, 'hello')]),
      meetingRecording: () => true,
      dispatch: async (_agentId, msg) => {
        spoken.push(msg)
        return 'session-s'
      },
      newId: () => 'run-s'
    })
    await runs.runMeeting(job({ artifactId: 'art-0' }))
    expect(spoken[0]!.text).toContain('MEETING-TRANSCRIPT')
    expect(spoken[0]!.text).not.toContain(MEETING_NO_TRANSCRIPT_LINE)
  })

  it('counts a publish only once its revision is ready, and retries a run whose upload never completed', async () => {
    const outcome = async (publish: (runs: NotesRuns) => void) => {
      const runs: NotesRuns = new NotesRuns({
        platformOf: () => undefined,
        meetingPlatform: async () => 'slack',
        meetingTranscript: reader([row(1, 'hello')]),
        dispatch: async (_agentId, _msg, onSessionReady) => {
          onSessionReady('session-p')
          publish(runs)
          return 'session-p'
        },
        newId: () => 'run-p'
      })
      return await runs.runMeeting(job())
    }
    // Begun and never completed: the run is retried, so the recording it carried is kept.
    expect(await outcome((runs) => runs.notePending('session-p', 'art-p', 2))).toBe(false)
    expect(
      await outcome((runs) => {
        runs.notePending('session-p', 'art-p', 2)
        runs.noteCompleted('art-p', 2)
      })
    ).toEqual({ artifactId: 'art-p' })
    // A failed upload the agent published again, as a new revision that completed, is superseded.
    expect(
      await outcome((runs) => {
        runs.notePending('session-p', 'art-p', 2)
        runs.notePending('session-p', 'art-p', 3)
        runs.noteCompleted('art-p', 3)
      })
    ).toEqual({ artifactId: 'art-p' })
    // A completion of a revision no live run began changes nothing.
    expect(await outcome((runs) => runs.noteCompleted('art-x', 1))).toEqual({})
  })

  it('fetches existing notes first when the recording-only run updates them', async () => {
    const sent: { text: string }[] = []
    const runs = new NotesRuns({
      platformOf: () => undefined,
      meetingPlatform: async () => 'slack',
      meetingTranscript: reader([]),
      meetingRecording: () => true,
      dispatch: async (_agentId, msg) => {
        sent.push(msg)
        return 'session-u'
      },
      newId: () => 'run-u'
    })
    await runs.runMeeting(job({ artifactId: 'art-0' }))
    expect(sent[0]!.text).toContain('Fetch the current notes with `fetchArtifact` (artifactId "art-0")')
    expect(sent[0]!.text).toContain('with `publishArtifact` (artifactId "art-0")')
  })
})

describe('the meeting notes sweep', () => {
  async function sweeper(opts: {
    run?: (job: MeetingNotesJob) => Promise<NotesRunResult>
    notify?: () => boolean
    spec?: AgentMeetingsSpec | undefined
    available?: boolean
    attendeesServed?: boolean
    record?: Partial<MeetingRecord>
  }) {
    store = await openTestStore()
    const ended: string[] = []
    const s = store
    const clock = { now: T0 + 4_000_000 }
    const jobs: MeetingNotesJob[] = []
    const told: string[] = []
    const watch = new NotesWatch({
      now: () => clock.now,
      agents: () => [],
      mayRun: () => true,
      available: () => true,
      connection: () => undefined,
      records: s.notesRecords,
      run: async () => false,
      log: { warn: () => undefined }
    })
    const deps: MeetingNotesDeps = {
      records: () => s.meetings,
      agents: () => [{ id: AGENT }],
      mayRun: () => true,
      available: () => opts.available ?? true,
      spec: () => ('spec' in opts ? opts.spec : SPEC),
      exclusive: (agentId, work) => watch.exclusive(agentId, work),
      run: async (j) => {
        jobs.push(j)
        return (await opts.run?.(j)) ?? { artifactId: 'art-1' }
      },
      zoneOf: async () => 'Asia/Shanghai',
      attendeesServed: () => opts.attendeesServed ?? false,
      notify: async (_meeting, text) => {
        told.push(text)
        return opts.notify?.() ?? true
      },
      notesLink: (_agentId, artifactId) => `https://console.example.test/example-org/notes/${artifactId}`,
      notesEnded: (meetingId) => ended.push(meetingId),
      now: () => clock.now,
      log: { info: () => undefined, warn: () => undefined }
    }
    const record = meeting(opts.record)
    await s.meetings.insert(record)
    await s.meetings.transcriptComplete(record, clock.now)
    return { notes: new MeetingNotes(deps), jobs, told, clock, watch, s, ended }
  }

  it('runs one notes run per meeting and gives the requester’s conversation the link', async () => {
    const { notes, jobs, told, s, ended } = await sweeper({})
    await notes.sweep()
    await vi.waitFor(() => expect(told.length).toBe(1))
    expect(jobs.map((j) => [j.meeting.meetingId, j.title, j.artifactId])).toEqual([
      [MEETING_ID, 'Meeting abc-defg-hij · 2026-12-15', undefined]
    ])
    expect(told[0]).toContain('https://console.example.test/example-org/notes/art-1')
    expect(told[0]).toContain('Organization owners and the members who attended can read them')
    expect(await s.meetings.notes(MEETING_ID)).toMatchObject({ artifactId: 'art-1', notifiedAt: T0 + 4_000_000 })
    await notes.sweep()
    expect(jobs.length).toBe(1)
    expect(told.length).toBe(1)
    // Written notes carry the recording by now, so it goes.
    expect(ended).toEqual([MEETING_ID])
  })

  it('names an invite’s notes by its event and gives its attendees only to a CP that takes them (§7)', async () => {
    const attendees = ['alice@corp.example.test', 'bob@corp.example.test']
    const record = { title: 'Release planning', attendees }
    for (const attendeesServed of [true, false]) {
      const { notes, jobs } = await sweeper({ record, attendeesServed })
      await notes.sweep()
      await vi.waitFor(() => expect(jobs.length).toBe(1))
      expect(jobs[0]!.title).toBe('Release planning')
      expect(jobs[0]!.attendees).toEqual(attendeesServed ? attendees : undefined)
      await store?.close()
      store = undefined
    }
  })

  it('waits while an archive run of the agent is under way', async () => {
    const { notes, jobs, watch } = await sweeper({})
    let release: () => void = () => undefined
    const busy = watch.exclusive(AGENT, () => new Promise<void>((resolve) => (release = resolve)))
    await notes.sweep()
    expect(jobs).toEqual([])
    release()
    await busy
    await notes.sweep()
    await vi.waitFor(() => expect(jobs.length).toBe(1))
  })

  it('retries a failed run after a while, at most three times, keeping the recording until the last', async () => {
    const { notes, jobs, clock, s, ended } = await sweeper({ run: async () => false })
    for (let i = 0; i < 5; i++) {
      await notes.sweep()
      await vi.waitFor(() => expect(jobs.length).toBe(Math.min(i + 1, 3)))
      await notes.sweep()
      expect(jobs.length).toBe(Math.min(i + 1, 3))
      expect(ended).toEqual(i < 2 ? [] : [MEETING_ID])
      clock.now += MEETING_NOTES_RETRY_MS
    }
    expect(await s.meetings.notes(MEETING_ID)).toMatchObject({ attempts: 3, coveredAt: null })
  })

  it('lets the recording go with notes refused for their format, and keeps it for deleted notes rerun', async () => {
    const refused = await sweeper({ run: async () => 'refused' })
    await refused.notes.sweep()
    await vi.waitFor(() => expect(refused.ended).toEqual([MEETING_ID]))
    await store?.close()
    const gone = await sweeper({ run: async () => 'gone' })
    await gone.notes.sweep()
    await vi.waitFor(async () => expect((await gone.s.meetings.notes(MEETING_ID))?.attempts).toBe(1))
    expect(gone.ended).toEqual([])
  })

  it('retries the link while the conversation cannot take it', async () => {
    let accept = false
    const { notes, told, s } = await sweeper({ notify: () => accept })
    await notes.sweep()
    await vi.waitFor(() => expect(told.length).toBe(1))
    expect((await s.meetings.notes(MEETING_ID))?.notifiedAt).toBeNull()
    accept = true
    await notes.sweep()
    expect(told.length).toBe(2)
    expect((await s.meetings.notes(MEETING_ID))?.notifiedAt).not.toBeNull()
  })

  it('writes no notes when they are turned off, and none while the Control Plane does not file them', async () => {
    const off = await sweeper({ spec: { ...SPEC, notes: false } })
    await off.notes.sweep()
    await vi.waitFor(async () => expect((await off.s.meetings.notes(MEETING_ID))?.attempts).toBe(3))
    expect(off.jobs).toEqual([])
    // Notes switched off end the row without notes, and the recording with it.
    expect(off.ended).toEqual([MEETING_ID])
    const unfiled = await sweeper({ available: false })
    await unfiled.notes.sweep()
    expect(unfiled.jobs).toEqual([])
    expect((await unfiled.s.meetings.notes(MEETING_ID))?.attempts).toBe(0)
    expect(unfiled.ended).toEqual([])
  })
})

describe('the transcript read', () => {
  const source = (rows: MeetingTranscriptRow[]) => ({
    meetingTranscriptSource: async (agentId: string, meetingId: string) =>
      agentId === AGENT && meetingId === MEETING_ID
        ? {
            state: 'ended' as const,
            title: 'Meeting abc-defg-hij · 2026-12-15',
            read: reader(rows).transcript.bind(null, meetingId)
          }
        : undefined
  })

  it('pages the stored transcript newest first with its gaps, state and title', async () => {
    const deps = source([row(1, 'one'), row(2, null), row(3, 'three', null), row(4, 'four')])
    const first = await readMeetingTranscript(deps, { agentId: AGENT, meetingId: MEETING_ID, limit: 2 })
    expect(NotesSourceMeetingPage.safeParse(first).success).toBe(true)
    expect(first).toEqual({
      segments: [
        {
          seq: 4,
          at: new Date(T0 + 40_000).toISOString(),
          endAt: new Date(T0 + 50_000).toISOString(),
          speaker: 'Alice',
          text: 'four'
        },
        { seq: 3, at: new Date(T0 + 30_000).toISOString(), endAt: new Date(T0 + 40_000).toISOString(), text: 'three' }
      ],
      nextCursor: '3',
      state: 'ended',
      title: 'Meeting abc-defg-hij · 2026-12-15'
    })
    const second = await readMeetingTranscript(deps, { agentId: AGENT, meetingId: MEETING_ID, cursor: '3', limit: 2 })
    expect(second).toMatchObject({
      segments: [{ seq: 1, text: 'one' }],
      gaps: [{ from: new Date(T0 + 20_000).toISOString(), to: new Date(T0 + 30_000).toISOString() }]
    })
    expect(second).not.toHaveProperty('nextCursor')
  })

  it('refuses a meeting this daemon does not hold, and a cursor it did not give', async () => {
    const deps = source([row(1, 'one')])
    expect(
      await readMeetingTranscript(deps, { agentId: AGENT, meetingId: '00000000-0000-4000-8000-0000000000c2' })
    ).toEqual({ refused: 'not_found' })
    expect(await readMeetingTranscript({}, { agentId: AGENT, meetingId: MEETING_ID })).toEqual({ refused: 'not_found' })
    expect(await readMeetingTranscript(deps, { agentId: AGENT, meetingId: MEETING_ID, cursor: 'x' })).toEqual({
      refused: 'bad_cursor'
    })
  })
})
