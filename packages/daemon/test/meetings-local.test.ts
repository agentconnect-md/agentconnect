// Meetings joined from the agent's own daemon (meeting-notetaker.md §4.2, §4.3, §5): the probe, the browser and audio it runs, and its lifetime.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ChunkStore,
  type AudioRead,
  type CaptionBatch,
  type JoinMeetingOptions,
  type JoinStatus,
  type MeetingAudioSession,
  type MeetingJoin
} from '@agentconnect.md/meeting'
import type { AgentMeetingsSpec } from '@agentconnect.md/protocol'
import type { ReadAsker } from '../src/assistant/place-access.js'
import { LocalMeetings, localMeetingSupport, type ProcessPort } from '../src/meetings/local.js'
import { Meetings, type MeetingTranscriptionPort } from '../src/meetings/service.js'
import type { LocalStore } from '../src/store/local-store.js'
import { openTestStore } from './store-support.js'

const AGENT = 'agent-a'
const ID = '0000aaaa-0000-4000-8000-00000000aaaa'
const SPEC: AgentMeetingsSpec = { location: { kind: 'daemon' }, displayName: 'Notetaker', notes: true }
const ALICE: ReadAsker = { kind: 'console', userId: 'user-alice' }
const T0 = Date.UTC(2026, 11, 15, 10)
const flush = () => new Promise((resolve) => setImmediate(resolve))

/** A join the test drives instead of a browser: `emit` reports a status, `leave` and `finish` end it. */
class FakeJoin implements MeetingJoin {
  current: JoinStatus = { state: 'joining', attempts: 1 }
  chats: string[] = []
  leaves = 0
  readonly ended: Promise<JoinStatus>
  private resolve!: (status: JoinStatus) => void

  constructor(readonly options: JoinMeetingOptions) {
    this.ended = new Promise((resolve) => (this.resolve = resolve))
    // As the module does: a failed beforeLaunch ends the join before any browser.
    options
      .beforeLaunch?.()
      .catch((error: Error) => this.finish({ state: 'failed', reason: 'internal', detail: error.message }))
  }

  status(): JoinStatus {
    return { ...this.current }
  }

  emit(patch: Partial<JoinStatus>): void {
    this.current = { ...this.current, ...patch }
    this.options.onStatus?.(this.status())
  }

  finish(patch: Partial<JoinStatus>): void {
    if (this.current.state === 'ended' || this.current.state === 'failed') return
    this.emit({ ...patch, endedAt: new Date(T0 + 600_000).toISOString() })
    this.resolve(this.status())
  }

  async sendChat(text: string): Promise<void> {
    this.chats.push(text)
  }

  async leave(): Promise<JoinStatus> {
    this.leaves++
    this.finish({ state: 'ended', detail: 'left the call' })
    return this.ended
  }
}

/** A meeting's audio that holds the chunks the test adds. */
class FakeAudio implements MeetingAudioSession {
  readonly env = { PULSE_SERVER: 'unix:/home/agent/.agentconnect/meetings/pulse/native', PULSE_SINK: 'meeting_fake' }
  readonly ready = Promise.resolve()
  readonly store = new ChunkStore()
  captures = 0
  closes = 0
  private captions: CaptionBatch['captions'] = []
  private settledBefore: string | undefined

  chunk(seq: number): void {
    while (this.store.reserve() < seq);
    this.store.add({ seq, startedAt: T0 + (seq - 1) * 10_000, durationMs: 10_000, data: Buffer.from(`chunk-${seq}`) })
  }

  startCapture(): void {
    this.captures++
  }

  addCaptions(batch: CaptionBatch): void {
    this.captions.push(...batch.captions)
    this.settledBefore = batch.settledBefore
  }

  read(after: number): AudioRead {
    const { chunks, more } = this.store.read(after)
    const captions = this.captions.splice(0)
    return { chunks, captions, ...(this.settledBefore ? { captionsAfter: this.settledBefore } : {}), more }
  }

  async close(): Promise<void> {
    this.closes++
  }
}

const dirs: string[] = []
let store: LocalStore | undefined
let meetings: Meetings | undefined
afterEach(async () => {
  await meetings?.stop()
  meetings = undefined
  await store?.close()
  store = undefined
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ac-local-meetings-'))
  dirs.push(dir)
  return dir
}

function host(options: { missing?: string; max?: number; proc?: ProcessPort; audio?: () => FakeAudio } = {}) {
  const joins: FakeJoin[] = []
  const audios: FakeAudio[] = []
  const lines: string[] = []
  const dataDir = scratch()
  const local = new LocalMeetings({
    dataDir: () => dataDir,
    pool: () => false,
    log: { info: (m) => lines.push(m), warn: (m) => lines.push(m), debug: () => undefined },
    ...(options.max ? { max: options.max } : {}),
    proc: options.proc ?? { startTime: (pid) => `start-${pid}`, killGroup: () => undefined },
    join: (joinOptions) => {
      const join = new FakeJoin(joinOptions)
      joins.push(join)
      return join
    },
    audio: () => {
      const audio = options.audio?.() ?? new FakeAudio()
      audios.push(audio)
      return audio
    }
  })
  // The probe answers as on a Linux daemon with everything installed, or with what is missing.
  ;(local as unknown as { support: unknown }).support = options.missing
    ? { missing: options.missing }
    : { chrome: '/usr/bin/google-chrome-stable' }
  return { local, joins, audios, lines, dataDir }
}

const startArgs = (meetingId = ID) => ({
  meetingId,
  code: 'abc-defg-hij',
  displayName: 'Notetaker',
  chatLine: "I'm Alice's notetaker agent, transcribing this meeting"
})

describe('the probe', () => {
  it('never offers a pool daemon or another OS', () => {
    expect(localMeetingSupport({ pool: true, platform: 'linux' })).toEqual({
      missing: 'a daemon of the managed pool joins from a Computer'
    })
    expect(localMeetingSupport({ pool: false, platform: 'darwin' })).toEqual({
      missing: 'it joins meetings on Linux only'
    })
  })

  it('says every part a Linux daemon lacks', () => {
    expect(localMeetingSupport({ pool: false, platform: 'linux', env: { PATH: scratch() } }).missing).toBe(
      'Chrome or Chromium, Xvfb, pulseaudio, pactl, parec, opusenc are not installed (packages: google-chrome-stable or chromium, xvfb, pulseaudio, pulseaudio-utils, opus-tools)'
    )
  })

  it.skipIf(process.platform === 'win32')('finds Chrome, Xvfb, the PulseAudio tools and opusenc on PATH', () => {
    const bin = scratch()
    for (const name of ['chromium', 'Xvfb', 'pulseaudio', 'pactl', 'parec']) {
      writeFileSync(join(bin, name), '#!/bin/sh\n')
      chmodSync(join(bin, name), 0o755)
    }
    expect(localMeetingSupport({ pool: false, platform: 'linux', env: { PATH: bin } }).missing).toBe(
      'opusenc is not installed (packages: google-chrome-stable or chromium, xvfb, pulseaudio, pulseaudio-utils, opus-tools)'
    )
    writeFileSync(join(bin, 'opusenc'), '#!/bin/sh\n')
    chmodSync(join(bin, 'opusenc'), 0o755)
    expect(localMeetingSupport({ pool: false, platform: 'linux', env: { PATH: bin } })).toEqual({
      chrome: join(bin, 'chromium')
    })
  })
})

describe('a join this daemon runs', () => {
  it("starts the browser on the meeting's own sink, records once in the call, posts the chat line, and closes it all on leave", async () => {
    const { local, joins, audios } = host()
    expect(local.begin(startArgs())).toMatchObject({ meetingId: ID, state: 'joining' })
    expect(local.begin(startArgs())).toMatchObject({ meetingId: ID, state: 'joining' })
    expect(joins).toHaveLength(1)
    const join = joins[0]!
    expect(join.options).toMatchObject({
      chrome: '/usr/bin/google-chrome-stable',
      code: 'abc-defg-hij',
      displayName: 'Notetaker',
      env: { PULSE_SERVER: expect.stringMatching(/^unix:/), PULSE_SINK: 'meeting_fake' }
    })
    join.emit({ state: 'in_call', joinedAt: new Date(T0).toISOString() })
    join.emit({ state: 'in_call', detail: 'still here' })
    expect(audios[0]!.captures).toBe(2)
    expect(join.chats).toEqual(["I'm Alice's notetaker agent, transcribing this meeting"])
    join.options.onCaptions?.({
      captions: [{ at: new Date(T0 + 1000).toISOString(), speaker: 'Grace', text: 'hello' }],
      settledBefore: new Date(T0 + 2000).toISOString()
    })
    audios[0]!.chunk(1)
    expect(local.read(ID, 0)).toMatchObject({
      chunks: [{ seq: 1, mime: 'audio/ogg', data: Buffer.from('chunk-1').toString('base64'), durationMs: 10_000 }],
      captions: [{ speaker: 'Grace', text: 'hello' }],
      final: false
    })
    expect(await local.leave(ID)).toMatchObject({ state: 'ended' })
    expect(audios[0]!.closes).toBe(1)
    expect(local.read(ID, 1)).toMatchObject({ chunks: [], final: true })
    await local.release(ID)
    expect(local.status(ID)).toMatchObject({ state: 'failed', reason: 'daemon_stopped' })
  })

  it('refuses a meeting past the cap of four, and one the daemon cannot join', async () => {
    const { local, joins } = host()
    const ids = [1, 2, 3, 4, 5].map((n) => `0000aaaa-0000-4000-8000-00000000000${n}`)
    for (const id of ids.slice(0, 4)) expect(local.begin(startArgs(id)).state).toBe('joining')
    expect(local.begin(startArgs(ids[4]))).toMatchObject({
      state: 'failed',
      reason: 'unsupported',
      detail: 'this daemon already runs 4 meetings'
    })
    expect(joins).toHaveLength(4)
    await local.release(ids[4]!)
    await local.leave(ids[0]!)
    expect(local.begin(startArgs(ids[4])).state).toBe('joining')

    const none = host({ missing: 'Xvfb is not installed' })
    expect(none.local.begin(startArgs())).toMatchObject({
      state: 'failed',
      reason: 'unsupported',
      detail: 'this daemon cannot join meetings: Xvfb is not installed'
    })
    expect(none.joins).toEqual([])
  })

  it('fails the join when its audio cannot be set up', async () => {
    const failing = new FakeAudio()
    ;(failing as { ready: Promise<void> }).ready = Promise.reject(new Error('the PulseAudio server exited at start'))
    const { local, joins } = host({ audio: () => failing })
    local.begin(startArgs())
    await joins[0]!.ended
    await vi.waitFor(() =>
      expect(local.status(ID)).toMatchObject({
        state: 'failed',
        detail: "the meeting's audio could not be set up: the PulseAudio server exited at start"
      })
    )
  })

  it('keeps a ledger of the browsers and displays it started, and at the next start stops only those still running', async () => {
    const killed: number[] = []
    const alive = new Map([
      [101, 'start-101'],
      [102, 'start-102']
    ])
    const proc: ProcessPort = { startTime: (pid) => alive.get(pid), killGroup: (pid) => killed.push(pid) }
    const { local, joins, dataDir } = host({ proc })
    const ledger = () => JSON.parse(readFileSync(join(dataDir, 'meetings', 'children.json'), 'utf8')) as unknown[]
    local.begin(startArgs())
    joins[0]!.options.onChild?.({ kind: 'display', pid: 101 })
    joins[0]!.options.onChild?.({ kind: 'browser', pid: 102 })
    expect(ledger()).toEqual([
      { meetingId: ID, kind: 'display', pid: 101, start: 'start-101' },
      { meetingId: ID, kind: 'browser', pid: 102, start: 'start-102' }
    ])
    // The daemon dies here: a new one reads the ledger; pid 102 now names a different process.
    alive.set(102, 'start-999')
    const next = new LocalMeetings({
      dataDir: () => dataDir,
      pool: () => false,
      log: { info: () => undefined, warn: () => undefined, debug: () => undefined },
      proc
    })
    next.sweep()
    expect(killed).toEqual([101])
    expect(ledger()).toEqual([])
    // A meeting that ends takes its entries out.
    joins[0]!.options.onChild?.({ kind: 'browser', pid: 101 })
    expect(ledger()).toHaveLength(3)
    await local.leave(ID)
    expect(ledger()).toEqual([])
  })

  it('sweeps nothing without a ledger', () => {
    const killed: number[] = []
    const { local, dataDir } = host({ proc: { startTime: () => 'x', killGroup: (pid) => killed.push(pid) } })
    local.sweep()
    expect(killed).toEqual([])
    expect(existsSync(join(dataDir, 'meetings', 'children.json'))).toBe(false)
  })
})

describe('the service over a local join', () => {
  const KEY = { apiKey: 'sk-test', endpoint: null, headers: {} }

  async function service(options: { missing?: string } = {}) {
    store = await openTestStore()
    const s = store
    const h = host(options)
    const done: string[] = []
    const notices: string[] = []
    const transcription: MeetingTranscriptionPort = {
      credentials: async () => KEY,
      transcribe: async (_key, audio) => `said ${audio.toString()}`
    }
    meetings = new Meetings({
      records: () => s.meetings,
      ownerId: () => undefined,
      served: () => true,
      spec: () => SPEC,
      agentName: () => 'Ada',
      hasCredential: async () => true,
      computer: {
        wake: async () => Promise.reject(new Error('no Computer')),
        connect: async () => Promise.reject(new Error('no Computer'))
      },
      local: h.local,
      notify: async (_record, text) => {
        notices.push(text)
        return true
      },
      transcription,
      transcriptDone: (record) => done.push(record.meetingId),
      now: () => Date.now(),
      sleep: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1))
      },
      pollMs: 1,
      audioMs: 1,
      log: { info: () => undefined, warn: () => undefined, debug: () => undefined }
    })
    const m = meetings
    const join = async () => {
      const result = await m.join({
        agentId: AGENT,
        orgId: 'org-1',
        code: 'abc-defg-hij',
        requester: ALICE,
        requesterName: 'Alice',
        session: { key: 'webchat:conv-1:conv-1:agent-a', id: 'session-1' }
      })
      return result
    }
    return { ...h, meetings: m, store: s, done, notices, join }
  }

  const transcriptOf = async (s: LocalStore, id: string) =>
    (await s.meetings.transcript(id, undefined, 100)).reverse().map((r) => [r.seq, r.speaker, r.text])

  it('joins from the daemon and feeds its audio and captions into the same transcript and notes', async () => {
    const t = await service()
    const result = await t.join()
    if (!('meetingId' in result)) throw new Error(result.message)
    expect(result.message).toMatch(/from the agent's own daemon/)
    const id = result.meetingId
    await vi.waitFor(() => expect(t.joins).toHaveLength(1))
    const join = t.joins[0]!
    expect(join.options).toMatchObject({ displayName: 'Notetaker', code: 'abc-defg-hij' })
    join.emit({ state: 'waiting', knockedAt: new Date(T0 - 5000).toISOString() })
    join.emit({ state: 'in_call', joinedAt: new Date(T0).toISOString() })
    await vi.waitFor(async () => expect((await t.store.meetings.get(AGENT, id))?.state).toBe('in_call'))
    expect(join.chats).toEqual(["I'm Alice's notetaker agent, transcribing this meeting"])
    join.options.onCaptions?.({
      captions: [{ at: new Date(T0 + 1000).toISOString(), speaker: 'Grace', text: 'the release is on Friday' }],
      settledBefore: new Date(T0 + 30_000).toISOString()
    })
    t.audios[0]!.chunk(1)
    t.audios[0]!.chunk(3)
    await vi.waitFor(async () =>
      expect(await transcriptOf(t.store, id)).toEqual([
        [1, 'Grace', 'said chunk-1'],
        [2, null, null],
        [3, null, 'said chunk-3']
      ])
    )
    const left = await t.meetings.leave((await t.store.meetings.get(AGENT, id))!)
    expect(left.state).toBe('ended')
    expect(join.leaves).toBeGreaterThan(0)
    expect(t.audios[0]!.closes).toBe(1)
    expect(t.local.live).toBe(0)
    expect(t.done).toEqual([id])
    expect(await t.store.meetings.notes(id)).toMatchObject({ attempts: 0, coveredAt: null })
  })

  it('records a meeting the browser reports failed and tells the conversation', async () => {
    const t = await service()
    const result = await t.join()
    if (!('meetingId' in result)) throw new Error(result.message)
    await vi.waitFor(() => expect(t.joins).toHaveLength(1))
    t.joins[0]!.finish({ state: 'failed', reason: 'no_guests', detail: 'the meeting admits no guests' })
    await vi.waitFor(async () =>
      expect(await t.store.meetings.get(AGENT, result.meetingId)).toMatchObject({
        state: 'failed',
        reason: 'no_guests'
      })
    )
    await vi.waitFor(() => expect(t.notices).toHaveLength(1))
    expect(t.notices[0]).toMatch(/no_guests/)
  })

  it('ends a live local meeting with the daemon: browser left, audio closed, recorded daemon_stopped', async () => {
    const t = await service()
    const result = await t.join()
    if (!('meetingId' in result)) throw new Error(result.message)
    await vi.waitFor(() => expect(t.joins).toHaveLength(1))
    t.joins[0]!.emit({ state: 'in_call', joinedAt: new Date(T0).toISOString() })
    await vi.waitFor(async () => expect((await t.store.meetings.get(AGENT, result.meetingId))?.state).toBe('in_call'))
    await t.meetings.stop()
    meetings = undefined
    await t.local.close()
    expect(t.joins[0]!.leaves).toBeGreaterThan(0)
    expect(t.audios[0]!.closes).toBe(1)
    expect(await t.store.meetings.get(AGENT, result.meetingId)).toMatchObject({
      state: 'failed',
      reason: 'daemon_stopped'
    })
    await flush()
  })

  it('refuses at once, naming what is missing, when this daemon cannot join', async () => {
    const t = await service({ missing: 'Xvfb is not installed' })
    expect(await t.join()).toEqual({
      state: 'failed',
      reason: 'unsupported',
      message:
        "This agent is set to join meetings from its own daemon, which cannot join: Xvfb is not installed. An owner can install what is missing or pick a Computer in the agent's Meetings settings."
    })
    expect(await t.store.meetings.live()).toEqual([])
  })
})
