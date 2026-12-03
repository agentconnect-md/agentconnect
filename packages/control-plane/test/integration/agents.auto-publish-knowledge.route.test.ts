// organization-knowledge.md §16.2: only an owner turns autoPublishKnowledge on, judged against the row the save writes.
import { describe, it, expect, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import type { OrgMemberRole } from '../../src/persistence/ports.js'
import { AUTO_PUBLISH_KNOWLEDGE_OWNER_ONLY } from '../../src/organization-knowledge/auto-publish-switch.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

/** An app whose devAuth principal is a member of the given role; absent ⇒ the seeded owner. */
async function as(role?: OrgMemberRole): Promise<HttpApp> {
  let userId: string | undefined
  if (role) {
    const sub = `switch-${randomUUID()}`
    const users = new PgUserRepo(prisma)
    userId = (await users.provisionOidcUser({ oidcSubject: sub, email: `${sub}@example.test`, emailVerified: true }))
      .userId
    await users.addMemberByEmail(DEFAULT_ORG_ID, `${sub}@example.test`, role)
  }
  const app = buildHttpApp(prisma, userId ? { DEFAULT_OWNER_ID: userId } : undefined)
  opened.push(app)
  return app
}

async function create(app: HttpApp, autoPublishKnowledge?: boolean) {
  return app.app.inject({
    method: 'POST',
    url: `${ORG}/agents`,
    payload: {
      name: `writer-${randomUUID().slice(0, 8)}`,
      runtime: 'claude',
      ...(autoPublishKnowledge !== undefined ? { autoPublishKnowledge } : {})
    }
  })
}

const patch = (app: HttpApp, id: string, payload: Record<string, unknown>) =>
  app.app.inject({ method: 'PATCH', url: `${ORG}/agents/${id}`, payload })

const stored = async (id: string) =>
  (await prisma.agent.findUniqueOrThrow({ where: { id }, select: { autoPublishKnowledge: true } })).autoPublishKnowledge

describe('autoPublishKnowledge on the agent routes (§16.2)', () => {
  it('is off by default, and only an owner may create an agent with it on', async () => {
    const owner = await as()
    const editor = await as('collaborator')
    const plain = await create(editor)
    expect(plain.statusCode).toBe(201)
    expect((plain.json() as { autoPublishKnowledge: boolean }).autoPublishKnowledge).toBe(false)

    const refused = await create(editor, true)
    expect(refused.statusCode).toBe(403)
    expect((refused.json() as { message: string }).message).toBe(AUTO_PUBLISH_KNOWLEDGE_OWNER_ONLY)
    expect(await prisma.agent.count({ where: { autoPublishKnowledge: true } })).toBe(0)

    const created = await create(owner, true)
    expect(created.statusCode).toBe(201)
    expect((created.json() as { autoPublishKnowledge: boolean }).autoPublishKnowledge).toBe(true)
  })

  it('refuses an editor turning it on, and lets them save it on and turn it off', async () => {
    const owner = await as()
    const editor = await as('collaborator')
    const { id } = (await create(owner)).json() as { id: string }

    const refused = await patch(editor, id, { autoPublishKnowledge: true, description: 'kept out too' })
    expect(refused.statusCode).toBe(403)
    expect((refused.json() as { message: string }).message).toBe(AUTO_PUBLISH_KNOWLEDGE_OWNER_ONLY)
    expect(await stored(id)).toBe(false)
    expect((await prisma.agent.findUniqueOrThrow({ where: { id } })).description).toBeNull()

    expect((await patch(owner, id, { autoPublishKnowledge: true })).statusCode).toBe(200)
    // A save that leaves it on is an editor's to make, as is turning it off.
    const saved = await patch(editor, id, { autoPublishKnowledge: true, description: 'keeps the switch' })
    expect(saved.statusCode).toBe(200)
    expect((saved.json() as { autoPublishKnowledge: boolean }).autoPublishKnowledge).toBe(true)
    expect((await patch(editor, id, { autoPublishKnowledge: false })).statusCode).toBe(200)
    expect(await stored(id)).toBe(false)
  })

  it("keeps an editor's stale save from restoring a switch an owner just turned off", async () => {
    const owner = await as()
    const editor = await as('collaborator')
    const { id } = (await create(owner, true)).json() as { id: string }
    // The editor loaded the agent while the switch was on; the owner turns it off before they save.
    const loaded = (await editor.app.inject({ method: 'GET', url: `${ORG}/agents/${id}` })).json() as {
      autoPublishKnowledge: boolean
    }
    expect(loaded.autoPublishKnowledge).toBe(true)
    expect((await patch(owner, id, { autoPublishKnowledge: false })).statusCode).toBe(200)

    const stale = await patch(editor, id, { autoPublishKnowledge: loaded.autoPublishKnowledge })
    expect(stale.statusCode).toBe(403)
    expect(await stored(id)).toBe(false)
  })
})
