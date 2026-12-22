/**
 * Gitea skill sources (source-cache.md §11): admission records a managed private repository's numeric
 * id as the credential and a public one as anonymous, the preview scans through the Gitea API, enabling
 * a private source is the agent's read-only grant, and the source keeps its repository bound.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { prisma } from '../setup.db.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { buildGiteaSeam, type GiteaSeam } from '../fakes/gitea-seam.js'
import { trackedTestClock } from '../fakes/tracked-clock.js'
import { makeSecretCipher } from '../../src/secrets/cipher.js'
import { GiteaGitcredService } from '../../src/gitea/gitcred.service.js'
import { GitCredDeniedError } from '../../src/github/service.js'
import { GiteaBindingUnavailable } from '../../src/persistence/errors.js'
import { resolveAgentSkillEntries, resolveInstanceSkillSourceRepos } from '../../src/orchestrator/skillSource.js'
import {
  PgAgentRepo,
  PgAgentRepoAuthorizationRepo,
  PgCodeHostRepositoryRepo,
  PgSkillSourceRepo
} from '../../src/persistence/index.js'
import { PgGiteaConnectionSecretStore } from '../../src/persistence/repositories/gitea.repo.js'
import { AgentId, OrgId } from '../../src/domain/ids.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
// A path-prefixed self-hosted instance, so the prefix is part of every address.
const BASE = 'https://git.example.test/gitea'
const REPO = 556677n
const PRIVATE_URL = `${BASE}/example-org/private-kit`
const PUBLIC_URL = `${BASE}/example-org/public-kit`
const UNMANAGED_URL = `${BASE}/example-org/unmanaged`
const clock = trackedTestClock()
const cipher = makeSecretCipher({ SECRET_CIPHER: 'none' } as never)

let running: HttpApp | undefined
let seam: GiteaSeam | undefined
afterEach(async () => {
  await seam?.settled()
  await running?.close()
  running = undefined
  seam = undefined
})

async function harness() {
  const built = buildGiteaSeam(prisma, cipher, clock, {
    fake: {
      baseUrl: BASE,
      repositories: [
        {
          id: Number(REPO),
          full_name: 'example-org/private-kit',
          private: true,
          admin: true,
          files: ['README.md', 'skills/lint/SKILL.md', 'skills/deploy/SKILL.md'],
          tags: ['v1']
        },
        {
          id: 556678,
          full_name: 'example-org/public-kit',
          private: false,
          admin: false,
          files: ['skills/review/SKILL.md']
        },
        { id: 556679, full_name: 'example-org/unmanaged', private: true, admin: true }
      ]
    }
  })
  seam = built
  running = buildHttpApp(prisma, {}, undefined, undefined, { gitea: built.httpDeps })
  await built.connections.connect(DEFAULT_ORG_ID, built.fake.token)
  const { binding } = await built.bindingService.ensureBound(DEFAULT_ORG_ID, REPO)
  const gitcred = new GiteaGitcredService({
    connections: built.connectionRepo,
    secrets: new PgGiteaConnectionSecretStore(prisma, cipher),
    bindings: built.bindings,
    repoAuths: new PgAgentRepoAuthorizationRepo(prisma),
    skillSourceRepositories: (agent) => resolveInstanceSkillSourceRepos('gitea', agent, new PgSkillSourceRepo(prisma)),
    clock,
    baseUrl: BASE
  })
  built.fake.requests.length = 0
  return { a: running, fake: built.fake, bindings: built.bindings, binding, gitcred }
}
type Harness = Awaited<ReturnType<typeof harness>>

const create = (h: Harness, payload: Record<string, unknown>) =>
  h.a.app.inject({ method: 'POST', url: `${ORG}/skill-sources`, payload })
const preview = (h: Harness, payload: Record<string, unknown>) =>
  h.a.app.inject({ method: 'POST', url: `${ORG}/skill-sources/preview`, payload })
const agentOf = async (id: string) => (await new PgAgentRepo(prisma).get(OrgId(DEFAULT_ORG_ID), AgentId(id)))!

describe('Gitea skill-source admission', () => {
  it('records a managed private repository by numeric id', async () => {
    const h = await harness()
    const res = await create(h, { name: 'kit', source: `${PRIVATE_URL}.git`, subDir: 'skills' })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({
      source: PRIVATE_URL,
      githubRepoId: null,
      ref: 'main',
      subDir: 'skills',
      private: false,
      credential: { provider: 'gitea', repoId: String(REPO) }
    })
    const catalog = await new PgCodeHostRepositoryRepo(prisma).byExternalId(DEFAULT_ORG_ID, 'gitea', REPO)
    expect(catalog).toMatchObject({ displayPath: 'example-org/private-kit' })
    const entries = await resolveAgentSkillEntries(
      { orgId: OrgId(DEFAULT_ORG_ID), skills: ['kit/*'] },
      new PgSkillSourceRepo(prisma)
    )
    expect(entries).toEqual([
      {
        name: 'kit',
        source: PRIVATE_URL,
        ref: 'main',
        subDir: 'skills',
        skills: [],
        credential: { provider: 'gitea', repoId: String(REPO) }
      }
    ])
  })

  it('admits a public repository anonymously, without presenting the bot token', async () => {
    const h = await harness()
    const res = await create(h, { name: 'pub', source: PUBLIC_URL })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({ source: PUBLIC_URL, credential: null })
    expect(h.fake.requests.every((request) => request.token === null)).toBe(true)
  })

  it('refuses what cannot be acquired, and binds nothing on the way', async () => {
    const h = await harness()
    const refused = async (payload: Record<string, unknown>) => {
      const res = await create(h, { name: 'x', ...payload })
      expect(res.statusCode, JSON.stringify(payload)).toBe(400)
      return res.json().message as string
    }
    expect(await refused({ source: UNMANAGED_URL })).toMatch(/managed repository/)
    expect(await refused({ source: `${PUBLIC_URL}/src/branch/main/skills` })).toMatch(/ref and subdirectory separately/)
    expect(await refused({ source: PRIVATE_URL, githubRepoId: '42' })).toMatch(/only to a GitHub source/)
    expect(await h.bindings.listForOrg(DEFAULT_ORG_ID)).toHaveLength(1)
  })

  it('re-resolves on edit, and keeps an unchanged source while Gitea is unreachable', async () => {
    const h = await harness()
    const id = (await create(h, { name: 'kit', source: PRIVATE_URL })).json().id as string
    const patch = (payload: Record<string, unknown>) =>
      h.a.app.inject({ method: 'PATCH', url: `${ORG}/skill-sources/${id}`, payload })
    h.fake.opts.intercept = () => Response.json({ message: 'down' }, { status: 502 })
    const kept = await patch({ skills: ['lint'] })
    expect(kept.statusCode).toBe(200)
    expect(kept.json()).toMatchObject({ skills: ['lint'], credential: { provider: 'gitea', repoId: String(REPO) } })
    delete h.fake.opts.intercept
    const moved = await patch({ source: PUBLIC_URL })
    expect(moved.statusCode).toBe(200)
    expect(moved.json()).toMatchObject({ source: PUBLIC_URL, credential: null })
  })

  it('refuses to edit a source whose address now names a different repository, and allows the same one turned public', async () => {
    const h = await harness()
    const id = (await create(h, { name: 'kit', source: PRIVATE_URL })).json().id as string
    const patch = (payload: Record<string, unknown>) =>
      h.a.app.inject({ method: 'PATCH', url: `${ORG}/skill-sources/${id}`, payload })
    // The recorded repository moves away and a public one takes its path.
    h.fake.repo(Number(REPO)).full_name = 'example-org/moved-kit'
    h.fake.repositories.push({ id: 990001, full_name: 'example-org/private-kit', private: false, admin: false })
    const replaced = await patch({ skills: ['lint'] })
    expect(replaced.statusCode).toBe(400)
    expect(replaced.json().message).toMatch(/different repository/)
    const stored = await h.a.app.inject({ method: 'GET', url: `${ORG}/skill-sources/${id}` })
    expect(stored.json()).toMatchObject({ skills: [], credential: { provider: 'gitea', repoId: String(REPO) } })
    h.fake.repositories.pop()
    Object.assign(h.fake.repo(Number(REPO)), { full_name: 'example-org/private-kit', private: false })
    const opened = await patch({ skills: ['lint'] })
    expect(opened.statusCode).toBe(200)
    expect(opened.json()).toMatchObject({ skills: ['lint'], credential: null })
  })
})

describe('Gitea skill-source preview', () => {
  it('scans a public repository anonymously and a managed private one as the bot', async () => {
    const h = await harness()
    const pub = await preview(h, { source: PUBLIC_URL })
    expect(pub.statusCode).toBe(200)
    expect(pub.json()).toEqual({
      resolvable: true,
      branches: ['main'],
      tags: [],
      skills: [{ name: 'review', dirPath: 'skills/review' }]
    })
    expect(h.fake.requests.every((request) => request.token === null)).toBe(true)
    const priv = await preview(h, { source: PRIVATE_URL, ref: 'release/1.0' })
    expect(priv.json()).toMatchObject({
      resolvable: true,
      tags: ['v1'],
      skills: [
        { name: 'lint', dirPath: 'skills/lint' },
        { name: 'deploy', dirPath: 'skills/deploy' }
      ]
    })
    expect(h.fake.requests.some((request) => request.url.includes('/git/trees/release%2F1.0?'))).toBe(true)
    expect((await preview(h, { source: UNMANAGED_URL })).statusCode).toBe(400)
  })

  it("lists a stored private source's skills, honoring its filter", async () => {
    const h = await harness()
    const id = (await create(h, { name: 'kit', source: PRIVATE_URL, skills: ['deploy'] })).json().id as string
    const res = await h.a.app.inject({ method: 'GET', url: `${ORG}/skill-sources/${id}/skills` })
    expect(res.json()).toEqual({ resolvable: true, skills: [{ name: 'deploy', dirPath: 'skills/deploy' }] })
  })
})

describe('Gitea skill-source read grant', () => {
  it('serves an enabling agent read-only and withdraws the grant when it is unselected', async () => {
    const h = await harness()
    expect((await create(h, { name: 'kit', source: PRIVATE_URL })).statusCode).toBe(201)
    const made = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'skill-reader', runtime: 'claude', skills: ['kit/*'] }
    })
    expect(made.statusCode).toBe(201)
    const id = made.json().id as string
    expect(await h.gitcred.grantForAgent(await agentOf(id), REPO)).toMatchObject({
      access: 'read',
      provider: 'gitea',
      externalRepoId: String(REPO)
    })
    // A skill source never earns more than read, whatever the ask, and never a broker effect.
    expect((await h.gitcred.grantForAgent(await agentOf(id), REPO, 'write')).access).toBe('read')
    await expect(h.gitcred.grantForBrokerEffect(await agentOf(id), REPO, false)).rejects.toBeInstanceOf(
      GitCredDeniedError
    )
    const off = await h.a.app.inject({ method: 'PATCH', url: `${ORG}/agents/${id}`, payload: { skills: [] } })
    expect(off.statusCode).toBe(200)
    await expect(h.gitcred.grantForAgent(await agentOf(id), REPO)).rejects.toBeInstanceOf(GitCredDeniedError)
  })
})

describe('Gitea skill source as a binding reference', () => {
  it('refuses to remove the repository until the source is gone', async () => {
    const h = await harness()
    const id = (await create(h, { name: 'kit', source: PRIVATE_URL })).json().id as string
    const remove = () => h.a.app.inject({ method: 'DELETE', url: `${ORG}/gitea/repositories/${h.binding.id}` })
    const refused = await remove()
    expect(refused.statusCode).toBe(409)
    expect(refused.json().message).toContain('skill source “kit”')
    expect((await h.a.app.inject({ method: 'DELETE', url: `${ORG}/skill-sources/${id}` })).statusCode).toBe(204)
    expect((await remove()).json()).toMatchObject({ removed: true })
  })

  it('refuses a write whose repository was parked while it was in flight', async () => {
    const h = await harness()
    await h.bindings.beginCleanup(DEFAULT_ORG_ID, h.binding.id, REPO, new Date())
    await expect(
      new PgSkillSourceRepo(prisma).create({
        orgId: OrgId(DEFAULT_ORG_ID),
        name: 'late',
        source: PRIVATE_URL,
        credential: { provider: 'gitea', repoId: REPO }
      })
    ).rejects.toBeInstanceOf(GiteaBindingUnavailable)
  })
})
