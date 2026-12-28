// The owner session's notes of a meeting (google-meeting-service.md §8.4, §9.3): filed in Meeting Notes, checked by the service, linked from the console.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MEETING_SERVICE_NOTES_PATH,
  MEETING_SESSION_FEATURE,
  type MeetingRecordingRead,
  type MeetingTranscriptRead
} from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { seedSessionMeta } from '../fixtures/seed.js'
import { agentAndSession, harness, makeUser, manifestOf, publish } from '../fixtures/artifacts.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { ArtifactRefusal } from '../../src/artifacts/service.js'
import type { HttpDeps } from '../../src/http/deps.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const notesDoc = (text = '# Notes\n\n[Recording](https://console.example.test/acme/meetings/x/recording)') =>
  manifestOf(['notes.md', text, 'text/markdown'])
const withMeetings = () => harness(undefined, undefined, { meetingIntegration: async () => true })

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

describe("the owner session's meeting notes", () => {
  it('files them in Meeting Notes for owners and the requester, and a second save revises the same notes', async () => {
    const h = withMeetings()
    const alice = await makeUser(`notes-alice-${randomUUID()}`, 'collaborator')
    const { agent, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${alice}` })
    const meetingId = randomUUID()
    const first = await publish(h, agent, sessionId, {
      manifest: notesDoc(),
      meetingNotes: { meetingId },
      initiator: { kind: 'console', userId: alice }
    })
    const row = await prisma.artifact.findUniqueOrThrow({
      where: { id: first.artifactId },
      include: { notesMembers: true }
    })
    const folder = await prisma.artifactFolder.findFirstOrThrow({
      where: { orgId: DEFAULT_ORG_ID, kind: 'meeting-notes' }
    })
    expect(row).toMatchObject({
      folderId: folder.id,
      ownerIdentity: null,
      notesKind: 'meeting',
      notesAgentId: agent.id,
      notesConversationId: meetingId
    })
    expect(row.notesMembers.map((m) => m.userId)).toEqual([alice])
    const second = await publish(h, agent, sessionId, {
      manifest: notesDoc('# Notes, revised\n\n[Recording](x)'),
      meetingNotes: { meetingId },
      initiator: { kind: 'console', userId: alice }
    })
    expect(second).toMatchObject({ artifactId: first.artifactId, revision: 2 })
    // A later save gives the notes its title, and one without a title leaves it.
    const save = (body: string, title: string | null) =>
      publish(h, agent, sessionId, { manifest: notesDoc(body), meetingNotes: { meetingId }, title })
    expect(await save('# Launch', 'Launch plan')).toMatchObject({ revision: 3, title: 'Launch plan' })
    expect(await save('# Launch, revised', null)).toMatchObject({ revision: 4, title: 'Launch plan' })

    const service = h.service
    expect(await service.meetingNotesPresent([{ orgId: DEFAULT_ORG_ID, agentId: agent.id, meetingId }])).toEqual([
      meetingId
    ])
    expect(
      await service.meetingNotesPresent([{ orgId: DEFAULT_ORG_ID, agentId: agent.id, meetingId: randomUUID() }])
    ).toEqual([])
    const bob = await makeUser(`notes-bob-${randomUUID()}`, 'collaborator')
    const view = (userId: string, role: 'owner' | 'collaborator') =>
      service.viewableMeetingNotes(DEFAULT_ORG_ID, { userId, role }, agent.id, meetingId)
    expect(await view(alice, 'collaborator')).toEqual({ artifactId: first.artifactId, title: 'Launch plan' })
    expect(await view(DEFAULT_OWNER_ID, 'owner')).toEqual({ artifactId: first.artifactId, title: 'Launch plan' })
    expect(await view(bob, 'collaborator')).toBeNull()
  })

  it('opens those of a daemon with the meeting session to every member who has the link, and lists them for owners and the requester (§8.4)', async () => {
    const h = withMeetings()
    const alice = await makeUser(`notes-alice-${randomUUID()}`, 'collaborator')
    const bob = await makeUser(`notes-bob-${randomUUID()}`, 'viewer')
    const { agent, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${alice}` })
    const meetingId = randomUUID()
    const { artifactId } = await publish(h, agent, sessionId, {
      manifest: notesDoc(),
      meetingNotes: { meetingId },
      initiator: { kind: 'console', userId: alice },
      features: [MEETING_SESSION_FEATURE]
    })
    const as = (userId: string) => {
      const config = { DEFAULT_OWNER_ID: userId, MEETINGS_ENABLED: true }
      const app = buildHttpApp(prisma, config, undefined, undefined, { artifacts: h.service })
      opened.push(app)
      return async (path: string) => app.app.inject({ method: 'GET', url: `${ORG}${path}` })
    }
    const listed = async (userId: string) =>
      (await as(userId)('/notes')).json().notes.some((n: { artifactId: string }) => n.artifactId === artifactId)
    const opens = await as(bob)(`/artifacts/${artifactId}`)
    expect(opens.statusCode).toBe(200)
    expect(opens.json()).toMatchObject({
      sharing: { generalAccess: { tier: 'organization', role: 'viewer', listed: false } },
      permissions: { share: false, delete: false }
    })
    expect((await as(DEFAULT_OWNER_ID)(`/artifacts/${artifactId}`)).json()).toMatchObject({
      permissions: { share: false, transferOwnership: false, delete: true }
    })
    expect([await listed(bob), await listed(alice), await listed(DEFAULT_OWNER_ID)]).toEqual([false, true, true])

    // Bob's own turn finds none in its list, and the organization as no person neither lists nor opens them.
    const session = { agentId: agent.id, sessionId }
    const bobs = await h.service.list(DEFAULT_ORG_ID, { ...session, initiator: { kind: 'console', userId: bob } })
    const organization = await h.service.list(DEFAULT_ORG_ID, { ...session, as: 'organization' })
    for (const page of [bobs, organization])
      expect(page.artifacts.map((entry) => entry.artifactId)).not.toContain(artifactId)
    const read = { ...session, artifactId, network: 'cluster' as const, as: 'organization' as const }
    await expect(h.service.fetch(DEFAULT_ORG_ID, read)).rejects.toMatchObject({ reason: 'not-found' })

    const agentOf = (userId: string, role: 'owner' | 'viewer', meeting = meetingId) =>
      h.service.meetingNotesAgent(DEFAULT_ORG_ID, { userId, role }, meeting)
    expect(await agentOf(bob, 'viewer')).toEqual({ agentId: agent.id, memberUserIds: [alice] })
    expect(await agentOf(bob, 'viewer', randomUUID())).toBeNull()
  })

  it('is refused without a meeting service, for anything but one Markdown file, and from a notes run', async () => {
    const { agent, sessionId } = await agentAndSession()
    const refusal = async (p: Promise<unknown>) => {
      const err = await p.catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ArtifactRefusal)
      return (err as ArtifactRefusal).reason
    }
    const meetingNotes = { meetingId: randomUUID() }
    expect(await refusal(publish(harness(), agent, sessionId, { manifest: notesDoc(), meetingNotes }))).toBe(
      'notes-format'
    )
    expect(
      await refusal(
        publish(withMeetings(), agent, sessionId, { manifest: manifestOf(['index.html', '<p>x</p>']), meetingNotes })
      )
    ).toBe('notes-format')
  })
})

describe('GET /meetings/:meetingId/recording', () => {
  type Read = NonNullable<HttpDeps['meetingRecording']>
  type Notes = NonNullable<HttpDeps['artifacts']>['viewableMeetingNotes']
  function appAs(userId: string, read?: Read, notes?: Notes): HttpApp {
    const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, {
      ...(read ? { meetingRecording: read } : {}),
      ...(notes ? { artifacts: { viewableMeetingNotes: notes, meetingNotesPresent: async () => [] } as never } : {})
    })
    opened.push(app)
    return app
  }
  const recording = (agentId: string, sessionId: string, gone = false): MeetingRecordingRead => ({
    meetingId: randomUUID(),
    agentId,
    sessionId,
    state: 'ended',
    code: 'abc-defg-hij',
    kept: true,
    partial: false,
    gone,
    files: gone
      ? []
      : [
          {
            part: 1,
            contentType: 'audio/ogg',
            bytes: 4,
            url: 'https://meetings.example.test/v1/files/f?exp=1&sig=s',
            expiresAt: '2026-12-21T03:00:00.000Z'
          }
        ]
  })

  it('answers whoever can see the owner session or the notes, with fresh URLs, and nobody else', async () => {
    const dana = await makeUser(`rec-dana-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`rec-erin-${randomUUID()}`, 'collaborator')
    const { agentId, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
    // Meet's own name for the meeting is never passed on.
    const found = { ...recording(agentId, sessionId), title: 'Name in Meet' }
    const url = `${ORG}/meetings/${found.meetingId}/recording`
    const asked: unknown[][] = []
    const read: Read = async (...args) => (asked.push(args), found)
    const res = await appAs(dana, read).app.inject({ method: 'GET', url })
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.json()).toEqual({
      meetingId: found.meetingId,
      state: 'ended',
      code: 'abc-defg-hij',
      kept: true,
      partial: false,
      files: found.files,
      sessionId
    })
    expect(asked).toEqual([[DEFAULT_ORG_ID, found.meetingId]])
    expect((await appAs(erin, read).app.inject({ method: 'GET', url })).statusCode).toBe(404)
    const notesId = randomUUID()
    const viaNotes = await appAs(erin, read, async (_org, principal, agent, meeting) =>
      principal.userId === erin && agent === agentId && meeting === found.meetingId
        ? { artifactId: notesId, title: 'Launch plan' }
        : null
    ).app.inject({ method: 'GET', url })
    expect(viaNotes.statusCode).toBe(200)
    expect(viaNotes.json()).toMatchObject({ notesArtifactId: notesId, title: 'Launch plan' })
    expect(viaNotes.json()).not.toHaveProperty('sessionId')
    const unnamed = await appAs(erin, read, async () => ({ artifactId: notesId })).app.inject({ method: 'GET', url })
    expect(unnamed.json()).not.toHaveProperty('title')
  })

  it('passes on the shared screens, with one that is lost (§7.6)', async () => {
    const dana = await makeUser(`rec-dana-${randomUUID()}`, 'collaborator')
    const { agentId, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
    const file = { part: 1, contentType: 'video/webm', bytes: 9, expiresAt: '2026-12-21T03:00:00.000Z' }
    const screens = {
      partial: true,
      files: [
        { ...file, share: 1, presenter: 'Ada', startMs: 10_000, endMs: 610_000, url: 'https://meetings.example.test/v' }
      ]
    }
    const found = { ...recording(agentId, sessionId), screens }
    const res = await appAs(dana, async () => found).app.inject({
      method: 'GET',
      url: `${ORG}/meetings/${found.meetingId}/recording`
    })
    expect(res.json()).toMatchObject({ screens })
  })

  it('says a recording is gone only after the access check, and is absent without a meeting service', async () => {
    const dana = await makeUser(`rec-dana-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`rec-erin-${randomUUID()}`, 'collaborator')
    const { agentId, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
    const gone = recording(agentId, sessionId, true)
    const url = `${ORG}/meetings/${gone.meetingId}/recording`
    expect((await appAs(dana, async () => gone).app.inject({ method: 'GET', url })).statusCode).toBe(410)
    expect((await appAs(erin, async () => gone).app.inject({ method: 'GET', url })).statusCode).toBe(404)
    expect((await appAs(dana, async () => null).app.inject({ method: 'GET', url })).statusCode).toBe(404)
    // A meeting that was transcribed only has no audio to miss (google-meeting-service.md §7.5).
    const never = await appAs(dana, async () => ({ ...gone, record: 'none' as const })).app.inject({
      method: 'GET',
      url
    })
    expect(never.statusCode).toBe(200)
    expect(never.json()).toMatchObject({ record: 'none', files: [] })
    // With the switch it is what was recorded that counts, shared screens alone included.
    for (const [audioKept, screensKept, status] of [
      [true, false, 410],
      [false, true, 410],
      [false, false, 200]
    ] as const) {
      const kept = appAs(dana, async () => ({ ...gone, record: 'none' as const, audioKept, screensKept }))
      expect((await kept.app.inject({ method: 'GET', url })).statusCode).toBe(status)
    }
    const early = { ...gone, gone: false, preparing: true }
    const waiting = await appAs(dana, async () => early).app.inject({ method: 'GET', url })
    expect(waiting.statusCode).toBe(200)
    expect(waiting.json()).toMatchObject({ preparing: true, files: [] })
    const failing = appAs(dana, async () => {
      throw new Error('down')
    })
    expect((await failing.app.inject({ method: 'GET', url })).statusCode).toBe(503)
    const off = await appAs(dana).app.inject({ method: 'GET', url })
    expect(off.statusCode).toBe(404)
    expect(off.json()).toMatchObject({ code: 'MEETINGS_NOT_ENABLED' })
  })
})

describe('GET /meetings/:meetingId/transcript', () => {
  type Read = NonNullable<HttpDeps['meetingTranscript']>
  type Notes = NonNullable<HttpDeps['artifacts']>['viewableMeetingNotes']
  // The caller is `userId`; `viewer` is who can view the meeting's notes.
  function appAs(userId: string, read?: Read, viewer?: string): HttpApp {
    const viewableMeetingNotes: Notes = async (_org, principal) =>
      principal.userId === viewer ? { artifactId: randomUUID(), title: 'Notes' } : null
    const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, {
      ...(read ? { meetingTranscript: read } : {}),
      artifacts: { viewableMeetingNotes, meetingNotesPresent: async () => [] } as never
    })
    opened.push(app)
    return app
  }
  const transcript = (over: Partial<MeetingTranscriptRead> = {}) => ({
    meetingId: randomUUID(),
    agentId: randomUUID(),
    sessionId: randomUUID(),
    gone: false,
    startedAt: '2026-12-21T02:00:00.000Z',
    file: { url: 'https://meetings.example.test/v1/files/f?exp=1&sig=s', expiresAt: '2026-12-21T03:00:00.000Z' },
    ...over
  })
  const get = (app: HttpApp, meetingId: string) =>
    app.app.inject({ method: 'GET', url: `${ORG}/meetings/${meetingId}/transcript` })
  const answers =
    (found: MeetingTranscriptRead | null): Read =>
    async () =>
      found

  it("answers whoever can view the meeting's notes, in the owner session or not, and nobody else", async () => {
    const dana = await makeUser(`tr-dana-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`tr-erin-${randomUUID()}`, 'collaborator')
    const { agentId, sessionId } = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${dana}` })
    const found = transcript({ agentId, sessionId })
    const res = await get(appAs(erin, answers(found), erin), found.meetingId)
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.json()).toEqual({ meetingId: found.meetingId, startedAt: found.startedAt, ...found.file })
    expect((await get(appAs(erin, answers(found)), found.meetingId)).statusCode).toBe(404)
  })

  it('says a transcript was deleted only after the access check, and is absent without one or a meeting service', async () => {
    const dana = await makeUser(`tr-dana-${randomUUID()}`, 'collaborator')
    const gone = transcript({ gone: true, file: undefined })
    expect((await get(appAs(dana, answers(gone), dana), gone.meetingId)).statusCode).toBe(410)
    expect((await get(appAs(dana, answers(gone)), gone.meetingId)).statusCode).toBe(404)
    const early = transcript({ file: undefined })
    expect((await get(appAs(dana, answers(early), dana), early.meetingId)).statusCode).toBe(404)
    expect((await get(appAs(dana, answers(null), dana), early.meetingId)).statusCode).toBe(404)
    const failing: Read = async () => {
      throw new Error('down')
    }
    expect((await get(appAs(dana, failing, dana), early.meetingId)).statusCode).toBe(503)
    const off = await get(appAs(dana), early.meetingId)
    expect(off.statusCode).toBe(404)
    expect(off.json()).toMatchObject({ code: 'MEETINGS_NOT_ENABLED' })
  })

  it('names the live transcript until the final one is ready, behind the same check (§8.5)', async () => {
    const dana = await makeUser(`tr-dana-${randomUUID()}`, 'collaborator')
    const live = { url: 'https://meetings.example.test/v1/live/m?exp=1&sig=s', expiresAt: '2026-12-21T03:00:00.000Z' }
    const during = transcript({ file: undefined, live })
    const res = await get(appAs(dana, answers(during), dana), during.meetingId)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ meetingId: during.meetingId, startedAt: during.startedAt, live })
    expect((await get(appAs(dana, answers(during)), during.meetingId)).statusCode).toBe(404)
  })
})

describe("the title of a meeting's session", () => {
  /** A meeting's session everyone in the organization sees, and its title as each caller reads it. */
  async function meetingSession(features?: string[]) {
    const h = withMeetings()
    const alice = await makeUser(`title-alice-${randomUUID()}`, 'collaborator')
    const bob = await makeUser(`title-bob-${randomUUID()}`, 'collaborator')
    const { agent, sessionId } = await agentAndSession()
    await prisma.sessionMeta.update({
      where: { id: sessionId },
      data: { meeting: true, title: 'Google Meet abc-defg-hij', visibility: 'org' }
    })
    const meetingId = randomUUID()
    const save = (title: string) =>
      publish(h, agent, sessionId, {
        manifest: notesDoc(`# ${randomUUID()}`),
        meetingNotes: { meetingId },
        initiator: { kind: 'console', userId: alice },
        title,
        ...(features ? { features } : {})
      })
    const as = (userId: string) => {
      const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, { artifacts: h.service })
      opened.push(app)
      const get = async (path: string) => (await app.app.inject({ method: 'GET', url: `${ORG}${path}` })).json()
      const rename = async (title: string) =>
        (
          await app.app.inject({ method: 'PUT', url: `${ORG}/sessions/${sessionId}/title`, payload: { title } })
        ).json() as { title: string }
      const titles = async () => {
        const flat = (await get('/sessions?view=flat')).sessions as { sessionId: string; title: string }[]
        const grouped = (await get('/sessions')).conversations as { sessions: typeof flat }[]
        const mine = (rows: typeof flat) => rows.find((row) => row.sessionId === sessionId)?.title
        return [mine(flat), mine(grouped.flatMap((c) => c.sessions)), (await get(`/sessions/${sessionId}`)).title]
      }
      return { titles, rename }
    }
    return { save, alice: as(alice), bob: as(bob), owner: as(DEFAULT_OWNER_ID) }
  }
  const all = (title: string) => [title, title, title]

  it('is its notes’ title once they have one, in every list and on its page, and a name given by hand stays', async () => {
    const h = await meetingSession([MEETING_SESSION_FEATURE])
    expect(await h.bob.titles()).toEqual(all('Google Meet abc-defg-hij'))
    await h.save('Meeting')
    expect(await h.bob.titles()).toEqual(all('Google Meet abc-defg-hij'))
    await h.save('Launch plan')
    expect(await h.bob.titles()).toEqual(all('Launch plan'))
    await h.save('Launch on January 15')
    expect(await h.bob.titles()).toEqual(all('Launch on January 15'))
    expect(await h.owner.rename('Our launch call')).toMatchObject({ title: 'Our launch call' })
    await h.save('Launch moved')
    expect(await h.bob.titles()).toEqual(all('Our launch call'))
    expect(await h.owner.rename('')).toMatchObject({ title: 'Launch moved' })
  })

  it('is not shown to someone who sees the session but may not open the notes', async () => {
    const h = await meetingSession()
    await h.save('Launch plan')
    expect(await h.alice.titles()).toEqual(all('Launch plan'))
    expect(await h.owner.titles()).toEqual(all('Launch plan'))
    expect(await h.bob.titles()).toEqual(all('Google Meet abc-defg-hij'))
  })
})

describe('the notes the service asks about, and recent meetings linking to them', () => {
  const SECRET = 'meeting-service-secret-0123456789abcdef'

  it('answers the service which kept meetings still have notes, behind its credential', async () => {
    const asked: unknown[] = []
    const present = async (meetings: { meetingId: string }[]) => (asked.push(meetings), [meetings[0]!.meetingId])
    const app = buildHttpApp(prisma, {}, undefined, undefined, {
      meetingEventRelay: { relay: async () => [] } as never,
      meetingServiceSecret: async () => SECRET,
      artifacts: { meetingNotesPresent: present, viewableMeetingNotes: async () => null } as never
    })
    opened.push(app)
    const meetings = [
      { orgId: DEFAULT_ORG_ID, agentId: randomUUID(), meetingId: randomUUID() },
      { orgId: DEFAULT_ORG_ID, agentId: randomUUID(), meetingId: randomUUID() }
    ]
    const post = (authorization?: string) =>
      app.app.inject({
        method: 'POST',
        url: MEETING_SERVICE_NOTES_PATH,
        payload: { meetings },
        ...(authorization ? { headers: { authorization } } : {})
      })
    expect((await post()).statusCode).toBe(401)
    expect((await post('Bearer wrong-secret-0123456789abcdefghijkl')).statusCode).toBe(401)
    const res = await post(`Bearer ${SECRET}`)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ present: [meetings[0]!.meetingId] })
    expect(asked).toEqual([meetings])
  })

  it('links and names a meeting by its notes as soon as they exist, also during the call, for who can view them', async () => {
    const { agentId, sessionId } = await agentAndSession()
    const other = await seedSessionMeta(prisma, randomUUID(), agentId, { visibility: 'org' })
    // Meet's own name for a meeting is never passed on.
    const ready = { meetingId: randomUUID(), sessionId, state: 'ended' as const, title: 'Name in Meet' }
    const live = { meetingId: randomUUID(), sessionId: other, state: 'in_call' as const, title: 'Other name in Meet' }
    const notesOf = new Map<string, { artifactId: string; title?: string }>([
      [ready.meetingId, { artifactId: randomUUID(), title: 'Launch plan' }],
      [live.meetingId, { artifactId: randomUUID() }]
    ])
    const app = buildHttpApp(prisma, {}, undefined, undefined, {
      meetingAgentMeetings: async () => ({
        meetings: [
          { ...ready, createdAt: '2026-12-21T02:02:00.000Z', readyAt: '2026-12-21T02:30:00.000Z' },
          { ...live, createdAt: '2026-12-21T02:01:00.000Z' }
        ]
      }),
      artifacts: {
        meetingNotesPresent: async () => [],
        viewableMeetingNotes: async (_org: string, _who: unknown, _agent: string, meetingId: string) =>
          notesOf.get(meetingId) ?? null
      } as never
    })
    opened.push(app)
    const shown = async () => {
      const res = await app.app.inject({ method: 'GET', url: `${ORG}/agents/${agentId}/meetings` })
      expect(res.statusCode).toBe(200)
      return (res.json().meetings as { notesArtifactId?: string; title?: string }[]).map((m) => [
        m.notesArtifactId,
        m.title
      ])
    }
    const finished = [notesOf.get(ready.meetingId)!.artifactId, 'Launch plan']
    const page = notesOf.get(live.meetingId)!.artifactId
    expect(await shown()).toEqual([finished, [page, undefined]])
    notesOf.set(live.meetingId, { artifactId: page, title: 'Weekly planning' })
    expect(await shown()).toEqual([finished, [page, 'Weekly planning']])
    notesOf.delete(live.meetingId)
    expect(await shown()).toEqual([finished, [undefined, undefined]])
  })
})

describe('the daemon transcript read of notes a session saved', () => {
  it('is absent for a meeting the meeting service holds, whose transcript is read there', async () => {
    const h = withMeetings()
    const { agent, sessionId } = await agentAndSession()
    const meetingId = randomUUID()
    const notes = await publish(h, agent, sessionId, {
      manifest: notesDoc(),
      meetingNotes: { meetingId },
      initiator: { kind: 'console', userId: DEFAULT_OWNER_ID }
    })
    const asked: string[] = []
    const held = (yes: boolean) =>
      buildHttpApp(prisma, { MEETINGS_ENABLED: true }, undefined, undefined, {
        artifacts: h.service,
        meetingRecording: async (_org, id) => {
          asked.push(id)
          if (!yes) return null
          return {
            meetingId: id,
            agentId: agent.id,
            sessionId,
            state: 'ended',
            kept: true,
            partial: false,
            gone: false,
            files: []
          }
        }
      })
    const url = `${ORG}/notes/${notes.artifactId}/source/transcript`
    const service = held(true)
    const other = held(false)
    opened.push(service, other)
    expect((await service.app.inject({ method: 'GET', url })).statusCode).toBe(404)
    // A meeting the service does not hold is read through the daemon as before.
    expect((await other.app.inject({ method: 'GET', url })).statusCode).toBe(503)
    expect(asked).toEqual([meetingId, meetingId])
  })
})
