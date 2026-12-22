// The organization's Handbook learning switch (organization-handbook.md §6.4): any member reads it, an owner turns it, and it is documented.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp } from '../fakes/build-http.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const URL = `/api/v1/orgs/${DEFAULT_ORG_ID}/handbook/learning`

type HttpApp = ReturnType<typeof buildHttpApp>
const opened: HttpApp[] = []
afterEach(async () => {
  for (const a of opened.splice(0)) await a.close()
})
function open(over?: Parameters<typeof buildHttpApp>[1]): HttpApp {
  const a = buildHttpApp(prisma, over)
  opened.push(a)
  return a
}

async function makeUser(sub: string, role: 'collaborator' | 'viewer'): Promise<string> {
  const users = new PgUserRepo(prisma)
  const email = `${sub}@example.test`
  const { userId } = await users.provisionOidcUser({ oidcSubject: sub, email, emailVerified: true })
  await users.addMemberByEmail(DEFAULT_ORG_ID, email, role)
  return userId
}

const get = (a: HttpApp, url = URL) => a.app.inject({ method: 'GET', url })
const put = (a: HttpApp, payload: object, url = URL) => a.app.inject({ method: 'PUT', url, payload })

describe('the Handbook learning switch', () => {
  it('reads on for a new organization, and records who turned it and when', async () => {
    const a = open()
    expect((await get(a)).json()).toEqual({ enabled: true, changedAt: null, changedByUserId: null })

    const off = await put(a, { enabled: false })
    expect(off.statusCode).toBe(200)
    const body = off.json() as { enabled: boolean; changedAt: string; changedByUserId: string }
    expect(body).toMatchObject({ enabled: false, changedByUserId: DEFAULT_OWNER_ID })
    expect(Number.isNaN(Date.parse(body.changedAt))).toBe(false)
    expect((await get(a)).json()).toEqual(body)
    expect(await prisma.org.findUniqueOrThrow({ where: { id: DEFAULT_ORG_ID } })).toMatchObject({
      handbookLearning: false,
      handbookLearningChangedByUserId: DEFAULT_OWNER_ID
    })

    expect((await put(a, { enabled: true })).json()).toMatchObject({ enabled: true, changedByUserId: DEFAULT_OWNER_ID })
  })

  it('reads off for an organization the migration found, until an owner turns it on', async () => {
    await prisma.org.update({ where: { id: DEFAULT_ORG_ID }, data: { handbookLearning: false } })
    const a = open()
    expect((await get(a)).json()).toEqual({ enabled: false, changedAt: null, changedByUserId: null })
    expect((await put(a, { enabled: true })).json()).toMatchObject({ enabled: true })
  })

  it('lets every member read it and only an owner change it', async () => {
    const collaborator = await makeUser(`learning-${randomUUID().slice(0, 8)}`, 'collaborator')
    const viewer = await makeUser(`learning-${randomUUID().slice(0, 8)}`, 'viewer')
    for (const userId of [collaborator, viewer]) {
      const a = open({ DEFAULT_OWNER_ID: userId })
      expect((await get(a)).statusCode).toBe(200)
      expect((await put(a, { enabled: false })).statusCode).toBe(403)
    }
    expect((await get(open())).json()).toMatchObject({ enabled: true, changedByUserId: null })
  })

  it('refuses a body that is no switch, and an organization the caller is not in', async () => {
    const a = open()
    for (const payload of [{}, { enabled: 'yes' }, { enabled: null }])
      expect((await put(a, payload)).statusCode).toBe(400)
    const other = await prisma.org.create({ data: { slug: `other-${randomUUID().slice(0, 8)}` } })
    const elsewhere = `/api/v1/orgs/${other.id}/handbook/learning`
    expect((await get(a, elsewhere)).statusCode).toBeGreaterThanOrEqual(403)
    expect((await put(a, { enabled: false }, elsewhere)).statusCode).toBeGreaterThanOrEqual(403)
    expect((await prisma.org.findUniqueOrThrow({ where: { id: other.id } })).handbookLearning).toBe(true)
  })

  it('is documented with a tag, a summary, a description and its own operation ids', async () => {
    const reply = await open().app.inject({ method: 'GET', url: '/api/v1/openapi.json' })
    const doc = reply.json() as {
      paths: Record<
        string,
        Record<string, { operationId?: string; tags?: string[]; summary?: string; description?: string }>
      >
    }
    const path = Object.entries(doc.paths).find(([key]) => key.endsWith('/orgs/{orgId}/handbook/learning'))?.[1]
    for (const [method, operationId] of [
      ['get', 'getHandbookLearning'],
      ['put', 'setHandbookLearning']
    ] as const) {
      const op = path?.[method]
      expect(op, method).toMatchObject({ operationId, tags: ['Organization knowledge'] })
      expect(op?.summary).toBeTruthy()
      expect(op?.description).toBeTruthy()
    }
    const ids = Object.values(doc.paths).flatMap((methods) => Object.values(methods).map((op) => op.operationId))
    for (const id of ['getHandbookLearning', 'setHandbookLearning'])
      expect(ids.filter((seen) => seen === id)).toHaveLength(1)
  })
})
