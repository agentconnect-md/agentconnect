// organization-knowledge.md §17: an agent reads all the knowledge it may, or only the entries chosen for it.
import { describe, it, expect, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

type Scope = { knowledgeScope: 'all' | 'selected'; knowledgeEntryIds: string[] }

describe('knowledgeScope on the agent routes (§17)', () => {
  it('reads all by default, keeps only ids of the organization, and keeps the list under all', async () => {
    const app = buildHttpApp(prisma)
    opened.push(app)
    const created = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: `reader-${randomUUID().slice(0, 8)}`, runtime: 'claude' }
    })
    expect(created.statusCode).toBe(201)
    const { id, ...scope } = created.json() as Scope & { id: string }
    expect(scope).toMatchObject({ knowledgeScope: 'all', knowledgeEntryIds: [] })

    const faq = await prisma.organizationKnowledge.create({ data: { orgId: DEFAULT_ORG_ID, title: 'FAQ' } })
    const patch = async (payload: Partial<Scope>) => {
      const reply = await app.app.inject({ method: 'PATCH', url: `${ORG}/agents/${id}`, payload })
      expect(reply.statusCode).toBe(200)
      const { knowledgeScope, knowledgeEntryIds } = reply.json() as Scope
      return { knowledgeScope, knowledgeEntryIds }
    }

    expect(await patch({ knowledgeScope: 'selected', knowledgeEntryIds: [faq.id, randomUUID(), faq.id] })).toEqual({
      knowledgeScope: 'selected',
      knowledgeEntryIds: [faq.id]
    })
    // The list alone keeps the scope, and an empty one reads no entry chosen.
    expect(await patch({ knowledgeEntryIds: [] })).toEqual({ knowledgeScope: 'selected', knowledgeEntryIds: [] })
    // Under all the list is kept, so choosing entries again restores it.
    expect(await patch({ knowledgeScope: 'all', knowledgeEntryIds: [faq.id] })).toEqual({
      knowledgeScope: 'all',
      knowledgeEntryIds: [faq.id]
    })
    expect(await patch({ knowledgeScope: 'selected' })).toEqual({
      knowledgeScope: 'selected',
      knowledgeEntryIds: [faq.id]
    })
  })
})
