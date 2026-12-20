// organization-handbook.md §10: the per-agent switch is no longer offered; its column stays for the deprecation window.
import { describe, it, expect, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`

let running: HttpApp | undefined
afterEach(async () => {
  await running?.close()
  running = undefined
})

const stored = async (id: string) =>
  (await prisma.agent.findUniqueOrThrow({ where: { id }, select: { autoPublishKnowledge: true } })).autoPublishKnowledge

describe('autoPublishKnowledge on the agent routes', () => {
  it('is neither shown nor set, and a save that names it is refused, not accepted in silence', async () => {
    running = buildHttpApp(prisma)
    const { app } = running
    const created = await app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: `writer-${randomUUID().slice(0, 8)}`, runtime: 'claude', autoPublishKnowledge: true }
    })
    expect(created.statusCode).toBe(201)
    expect(created.json()).not.toHaveProperty('autoPublishKnowledge')
    const { id } = created.json() as { id: string }
    expect(await stored(id)).toBe(false)

    for (const on of [true, false]) {
      const refused = await app.inject({
        method: 'PATCH',
        url: `${ORG}/agents/${id}`,
        payload: { autoPublishKnowledge: on, description: 'kept out too' }
      })
      expect(refused.statusCode).toBe(400)
    }
    expect((await prisma.agent.findUniqueOrThrow({ where: { id } })).description).toBeNull()
  })

  it('leaves a value stored earlier as it was when the agent is edited', async () => {
    running = buildHttpApp(prisma)
    const { app } = running
    const created = await app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: `writer-${randomUUID().slice(0, 8)}`, runtime: 'claude' }
    })
    const { id } = created.json() as { id: string }
    await prisma.agent.update({ where: { id }, data: { autoPublishKnowledge: true } })
    const saved = await app.inject({ method: 'PATCH', url: `${ORG}/agents/${id}`, payload: { description: 'new' } })
    expect(saved.statusCode).toBe(200)
    expect(await stored(id)).toBe(true)
  })
})
