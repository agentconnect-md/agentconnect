// A conversation opened for a Google Meeting is a Meeting session (google-meeting-service.md §14), against real Postgres.
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { agentAndSession } from '../fixtures/artifacts.js'
import { PgSessionRepo } from '../../src/persistence/repositories/session.repo.js'
import { classifySession } from '../../src/domain/session-visibility.js'
import { AgentId, SessionId } from '../../src/domain/ids.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
let running: HttpApp | undefined
afterEach(async () => await running?.close())

it('keeps the mark of its first report, in the list and on its page, and never gains one later', async () => {
  const { agentId } = await agentAndSession()
  const report = (id: string, meeting: boolean) =>
    new PgSessionRepo(prisma).recordMilestone({
      sessionId: SessionId(id),
      agentId: AgentId(agentId),
      phase: 'start',
      platform: 'webchat',
      at: new Date(),
      ...(meeting ? { meeting: true as const } : {}),
      classification: classifySession({ platform: 'slack' })
    })
  const [opened, chat] = [`s-meeting-${randomUUID()}`, `s-chat-${randomUUID()}`]
  await report(opened, true)
  await report(opened, false)
  // A chat that sends the bot later stays a chat.
  await report(chat, false)
  await report(chat, true)

  running = buildHttpApp(prisma)
  const read = async (path: string) => (await running!.app.inject({ method: 'GET', url: `${ORG}${path}` })).json()
  expect(await read(`/sessions/${opened}`)).toMatchObject({ id: opened, meeting: true })
  expect(await read(`/sessions/${chat}`)).not.toHaveProperty('meeting')
  const { sessions } = (await read('/sessions?view=flat')) as { sessions: { sessionId: string; meeting?: true }[] }
  const marks = new Map(sessions.map((s) => [s.sessionId, s.meeting]))
  expect([marks.has(chat), marks.get(opened), marks.get(chat)]).toEqual([true, true, undefined])
})
