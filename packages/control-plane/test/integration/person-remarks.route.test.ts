// Person remarks over the REST surface: owners set and clear them, and each change re-delivers the platform's integrations.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { IntegrationUpsert } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { makeUser } from '../fixtures/artifacts.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import type { ControlSender } from '../../src/orchestrator/outbound.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { PgPersonRemarkRepo } from '../../src/persistence/index.js'
import { OrgId } from '../../src/domain/ids.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DAEMON = 'd2d2d2d2-dddd-4ddd-8ddd-dddddddddddd'
const SLACK = { botToken: 'xoxb-example-1', appToken: 'xapp-1-example-2' }
const remarkUrl = (platform: string, personId: string) =>
  `${ORG}/person-remarks/${platform}/${encodeURIComponent(personId)}`

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

/** A ControlSender spy recording the integration pushes. */
class SpyControl {
  readonly upserts: IntegrationUpsert[] = []
  async integrationUpsert(_daemonId: string, u: IntegrationUpsert): Promise<void> {
    this.upserts.push(u)
  }
  async integrationRemove(): Promise<void> {}
}

function appAs(spy: SpyControl, userId?: string): HttpApp {
  const app = buildHttpApp(
    prisma,
    userId ? { DEFAULT_OWNER_ID: userId } : {},
    undefined,
    spy as unknown as ControlSender
  )
  opened.push(app)
  return app
}

/** A placed agent with one Slack install, whose first push is already recorded. */
async function installedSlack(app: HttpApp, spy: SpyControl): Promise<string> {
  await seedDaemon(prisma, DAEMON, {
    capabilities: { platforms: ['slack'], runtimes: ['claude'], acp: true, features: [] }
  })
  const agentId = randomUUID()
  await seedAgent(prisma, agentId, { daemonId: DAEMON })
  const res = await app.app.inject({
    method: 'POST',
    url: `${ORG}/integrations`,
    payload: { name: 'example-bot', platform: 'slack', agentId, slack: SLACK }
  })
  expect(res.statusCode, res.body).toBe(201)
  expect(spy.upserts).toHaveLength(1)
  return (res.json() as { id: string }).id
}

describe('person remarks (notes.md §7.4)', () => {
  it('lets an owner set, rename and clear a remark, re-delivering the platform’s installs each time', async () => {
    const spy = new SpyControl()
    const app = appAs(spy)
    const integrationId = await installedSlack(app, spy)
    expect(spy.upserts[0]!.core).not.toHaveProperty('personRemarks')

    const put = async (name: string) => {
      const pushed = spy.upserts.length
      const res = await app.app.inject({ method: 'PUT', url: remarkUrl('slack', 'U01:ALEX'), payload: { name } })
      expect(res.statusCode, res.body).toBe(200)
      await vi.waitFor(() => expect(spy.upserts.length).toBeGreaterThan(pushed))
      return res.json()
    }
    expect(await put('  Alex (finance)  ')).toEqual({ platform: 'slack', personId: 'U01:ALEX', name: 'Alex (finance)' })
    expect(spy.upserts.at(-1)).toMatchObject({
      integrationId,
      core: { personRemarks: [{ id: 'U01:ALEX', name: 'Alex (finance)' }] }
    })
    await put('Alex')
    expect(spy.upserts.at(-1)!.core.personRemarks).toEqual([{ id: 'U01:ALEX', name: 'Alex' }])
    expect(await prisma.personRemark.count()).toBe(1)

    const pushed = spy.upserts.length
    const cleared = await app.app.inject({ method: 'DELETE', url: remarkUrl('slack', 'U01:ALEX') })
    expect(cleared.statusCode).toBe(204)
    await vi.waitFor(() => expect(spy.upserts.length).toBeGreaterThan(pushed))
    expect(spy.upserts.at(-1)!.core).not.toHaveProperty('personRemarks')
    expect(await prisma.personRemark.count()).toBe(0)
    // Clearing what is not there succeeds and pushes nothing.
    const again = await app.app.inject({ method: 'DELETE', url: remarkUrl('slack', 'U01:ALEX') })
    expect(again.statusCode).toBe(204)
  })

  it('refuses an empty, multi-line or overlong name and an unknown platform', async () => {
    const app = appAs(new SpyControl())
    for (const name of ['   ', 'two\nlines', 'x'.repeat(65)]) {
      const res = await app.app.inject({ method: 'PUT', url: remarkUrl('wecom', 'user-a'), payload: { name } })
      expect(res.statusCode, name).toBe(400)
    }
    const unknown = await app.app.inject({
      method: 'PUT',
      url: remarkUrl('no-such-platform', 'user-a'),
      payload: { name: 'A' }
    })
    expect(unknown.statusCode).toBe(400)
    expect(await prisma.personRemark.count()).toBe(0)
  })

  it('refuses everyone who is not an organization owner', async () => {
    await prisma.personRemark.create({
      data: { orgId: DEFAULT_ORG_ID, platform: 'wecom', personId: 'user-a', name: 'Kept' }
    })
    for (const role of ['collaborator', 'viewer'] as const) {
      const spy = new SpyControl()
      const app = appAs(spy, await makeUser(`remark-${role}-${randomUUID()}`, role))
      const put = await app.app.inject({ method: 'PUT', url: remarkUrl('wecom', 'user-a'), payload: { name: 'X' } })
      const del = await app.app.inject({ method: 'DELETE', url: remarkUrl('wecom', 'user-a') })
      for (const res of [put, del]) {
        expect(res.statusCode).toBe(403)
        expect(res.json()).toMatchObject({ message: 'only an organization owner can do this' })
      }
      expect(spy.upserts).toHaveLength(0)
    }
    expect(await prisma.personRemark.findMany({ select: { name: true } })).toEqual([{ name: 'Kept' }])
  })

  it('reads as not found outside the caller’s organization', async () => {
    const app = appAs(new SpyControl())
    const res = await app.app.inject({
      method: 'PUT',
      url: `/api/v1/orgs/another-org/person-remarks/wecom/user-a`,
      payload: { name: 'A' }
    })
    expect(res.statusCode).toBe(404)
  })

  it('admits new remarks one at a time, so concurrent saves never pass the cap', async () => {
    const repo = new PgPersonRemarkRepo(prisma)
    const save = (personId: string) =>
      repo.set({ orgId: OrgId(DEFAULT_ORG_ID), platform: 'slack', personId, name: personId, updatedBy: 'u-1' }, 2)
    const results = await Promise.all(['U-A', 'U-B', 'U-C', 'U-D'].map(save))
    expect(results.filter((r) => r === 'saved')).toHaveLength(2)
    expect(await prisma.personRemark.count({ where: { orgId: DEFAULT_ORG_ID, platform: 'slack' } })).toBe(2)
  })
})
