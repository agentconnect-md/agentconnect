import { describe, it, expect } from 'vitest'
import { AgentSpec, RegisterOk } from '@agentconnect.md/protocol'
import {
  otherHostSkillSource,
  parseSkillRef,
  redactSourceCredentials,
  resolveAgentSkillEntries,
  resolveInstanceSkillSourceRepos,
  resolvePrivateSkillSourceRepos
} from './skillSource.js'
import type { SkillSourceRecord, SkillSourceRepo } from '../persistence/ports.js'
import { OrgId } from '../domain/ids.js'

const ORG = OrgId('org-1')

function source(over: Partial<SkillSourceRecord>): SkillSourceRecord {
  return {
    id: 'id',
    orgId: ORG,
    name: 'platform',
    source: 'acme/platform-skills',
    githubRepoId: 123n,
    ref: null,
    subDir: null,
    skills: [],
    private: false,
    credential:
      over.private && over.githubRepoId !== null ? { provider: 'github', repoId: over.githubRepoId ?? 123n } : null,
    visibility: 'org',
    sharedWith: [],
    createdByUserId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over
  }
}

function repoWith(rows: SkillSourceRecord[]): SkillSourceRepo {
  const byName = new Map(rows.map((r) => [r.name, r]))
  return {
    create: async () => rows[0]!,
    get: async () => null,
    listForOrg: async () => rows,
    getByName: async (_org, name) => byName.get(name) ?? null,
    setSharing: async () => rows[0]!,
    update: async () => rows[0]!,
    delete: async () => 'deleted' as const
  }
}

describe('parseSkillRef', () => {
  it('splits <source>/<skill>', () => {
    expect(parseSkillRef('platform/review-pr')).toEqual({ source: 'platform', skill: 'review-pr' })
  })
  it('treats <source>/* and bare <source> as whole-source', () => {
    expect(parseSkillRef('platform/*')).toEqual({ source: 'platform', skill: null })
    expect(parseSkillRef('platform')).toEqual({ source: 'platform', skill: null })
  })
})

describe('otherHostSkillSource (source-cache.md §11)', () => {
  it('admits an HTTPS address on any host other than github.com, normalized', () => {
    expect(otherHostSkillSource('https://git.example.test/team/skills.git/')).toBe(
      'https://git.example.test/team/skills.git'
    )
    expect(otherHostSkillSource('https://git.example.test:8443/team/skills')).toBe(
      'https://git.example.test:8443/team/skills'
    )
    expect(otherHostSkillSource('git.example.test/team/skills')).toBe('https://git.example.test/team/skills')
  })

  it('leaves github.com to GitHub admission', () => {
    expect(otherHostSkillSource('example-org/example-repo')).toBeNull()
    expect(otherHostSkillSource('https://github.com/example-org/example-repo')).toBeNull()
  })

  it('refuses what is not a plain credential-free HTTPS address', () => {
    for (const bad of [
      'ssh://git@git.example.test/team/skills',
      'git@git.example.test:team/skills',
      'https://user:pw@git.example.test/team/skills',
      'https://git.example.test/team/../skills',
      'https://git.example.test/team/skills?x=1',
      'http://git.example.test/team/skills',
      'file:///srv/skills'
    ]) {
      expect(otherHostSkillSource(bad), bad).toBeNull()
    }
  })
})

describe('resolveAgentSkillEntries', () => {
  it('returns [] with no repo or no enable-list', async () => {
    expect(await resolveAgentSkillEntries({ orgId: ORG, skills: ['a/b'] }, undefined)).toEqual([])
    expect(await resolveAgentSkillEntries({ orgId: ORG, skills: [] }, repoWith([source({})]))).toEqual([])
  })

  it('resolves a whole-source wildcard to an entry with all skills', async () => {
    const repo = repoWith([source({ name: 'platform', source: 'acme/platform-skills', ref: 'v1' })])
    const out = await resolveAgentSkillEntries({ orgId: ORG, skills: ['platform/*'] }, repo)
    expect(out).toEqual([
      { name: 'platform', source: 'acme/platform-skills', githubRepoId: '123', ref: 'v1', skills: [] }
    ])
  })

  it('collects specific skills per source', async () => {
    const repo = repoWith([source({ name: 'platform' })])
    const out = await resolveAgentSkillEntries(
      { orgId: ORG, skills: ['platform/review-pr', 'platform/safe-deploy'] },
      repo
    )
    expect(out[0]!.skills.sort()).toEqual(['review-pr', 'safe-deploy'])
  })

  it('whole-source wins over specific picks for the same source', async () => {
    const repo = repoWith([source({ name: 'platform' })])
    const out = await resolveAgentSkillEntries({ orgId: ORG, skills: ['platform/review-pr', 'platform/*'] }, repo)
    expect(out[0]!.skills).toEqual([])
  })

  it('a wildcard honors the source own filter instead of broadening to all', async () => {
    const repo = repoWith([source({ name: 'platform', skills: ['review-pr'] })])
    const out = await resolveAgentSkillEntries({ orgId: ORG, skills: ['platform/*'] }, repo)
    // NOT [] — that would mean "install every skill", broadening the restriction.
    expect(out[0]!.skills).toEqual(['review-pr'])
  })

  it('intersects picks with the source own filter when the source scopes a subset', async () => {
    const repo = repoWith([source({ name: 'platform', skills: ['review-pr'] })])
    const out = await resolveAgentSkillEntries(
      { orgId: ORG, skills: ['platform/review-pr', 'platform/not-allowed'] },
      repo
    )
    expect(out[0]!.skills).toEqual(['review-pr'])
  })

  it('omits a source when specific picks intersect the source filter to nothing', async () => {
    const repo = repoWith([source({ name: 'platform', skills: ['review-pr'] })])
    // The agent enabled only a skill the source no longer offers → omit, never fall back to all.
    const out = await resolveAgentSkillEntries({ orgId: ORG, skills: ['platform/gone'] }, repo)
    expect(out).toEqual([])
  })

  it('drops enable-list entries whose source no longer exists', async () => {
    const repo = repoWith([source({ name: 'platform' })])
    const out = await resolveAgentSkillEntries({ orgId: ORG, skills: ['gone/x', 'platform/*'] }, repo)
    expect(out.map((e) => e.name)).toEqual(['platform'])
  })

  it('projects the durable numeric repository identity and omits an unbound historical row', async () => {
    const invalid: Array<{ sourceId: string; sourceName: string; path: string }> = []
    const out = await resolveAgentSkillEntries(
      { orgId: ORG, skills: ['bound/*', 'unbound/*'] },
      repoWith([
        source({ id: 'bound-id', name: 'bound', githubRepoId: 9_007_199_254_740_993n }),
        source({ id: 'unbound-id', name: 'unbound', githubRepoId: null })
      ]),
      (entry) =>
        invalid.push({
          sourceId: entry.sourceId,
          sourceName: entry.sourceName,
          path: entry.issues[0]?.path ?? ''
        })
    )

    expect(out).toEqual([
      { name: 'bound', source: 'acme/platform-skills', githubRepoId: '9007199254740993', skills: [] }
    ])
    expect(invalid).toEqual([{ sourceId: 'unbound-id', sourceName: 'unbound', path: 'githubRepoId' }])
  })

  it('omits only an invalid historical source so one row cannot poison a daemon roster', async () => {
    const invalid: Array<{ sourceId: string; sourceName: string }> = []
    const repo = repoWith([
      source({ id: 'legacy-id', name: 'legacy', source: 'https://gitlab.com/acme/legacy' }),
      source({ id: 'valid-id', name: 'platform', source: 'acme/platform-skills' })
    ])
    const out = await resolveAgentSkillEntries({ orgId: ORG, skills: ['legacy/*', 'platform/*'] }, repo, (entry) =>
      invalid.push({ sourceId: entry.sourceId, sourceName: entry.sourceName })
    )

    expect(out.map((entry) => entry.name)).toEqual(['platform'])
    expect(invalid).toEqual([{ sourceId: 'legacy-id', sourceName: 'legacy' }])
    expect(AgentSpec.safeParse({ name: 'agent', skills: out }).success).toBe(true)
    expect(
      RegisterOk.safeParse({
        routingEpoch: 1,
        assignments: [],
        agents: [{ agentId: '77777777-7777-4777-8777-777777777777', name: 'agent', skills: out }],
        crons: [],
        leases: [],
        drop: { assignments: [], crons: [] }
      }).success
    ).toBe(true)
  })

  it('deterministically caps historical enablement beyond the current wire projection limit', async () => {
    const rows = Array.from({ length: 65 }, (_, index) =>
      source({ id: `id-${index}`, name: `source-${index}`, source: `acme/repo-${index}` })
    )
    const omitted: string[] = []
    const out = await resolveAgentSkillEntries(
      { orgId: ORG, skills: rows.map((row) => `${row.name}/*`) },
      repoWith(rows),
      (entry) => omitted.push(entry.sourceName)
    )

    expect(out).toHaveLength(64)
    expect(out.at(-1)?.name).toBe('source-63')
    expect(omitted).toEqual(['source-64'])
    expect(AgentSpec.safeParse({ name: 'agent', skills: out }).success).toBe(true)
    expect(
      RegisterOk.safeParse({
        routingEpoch: 1,
        assignments: [],
        agents: [{ agentId: '77777777-7777-4777-8777-777777777777', name: 'agent', skills: out }],
        crons: [],
        leases: [],
        drop: { assignments: [], crons: [] }
      }).success
    ).toBe(true)
  })
})

describe('redactSourceCredentials', () => {
  // The agent-scoped resolution shows a source to callers the source itself is
  // shared away from, so anything that could be a secret must not survive.
  it('strips userinfo from a scheme URL, whether it looks like a password or a token', () => {
    expect(redactSourceCredentials('https://user:pw@git.example.test/ops/skills.git')).toBe(
      'https://git.example.test/ops/skills.git'
    )
    expect(redactSourceCredentials('https://ghp_TOKEN@github.com/example-org/kit')).toBe(
      'https://github.com/example-org/kit'
    )
    // ssh keeps its role username (it isn't a secret and the URL stays cloneable)
    // but loses a password — the protocol codec's rule, inherited here.
    expect(redactSourceCredentials('ssh://git:secret@git.example.test/ops/skills.git')).toBe(
      'ssh://git@git.example.test/ops/skills.git'
    )
  })

  it('handles the forms a naive regex gets wrong (bypasses caught in review)', () => {
    // Minimal-match userinfo would stop at the FIRST `@` and echo `ss@host…`.
    expect(redactSourceCredentials('https://user:p@ss@git.example.test/ops/skills.git')).toBe(
      'https://git.example.test/ops/skills.git'
    )
    // A token can hide in a query or fragment instead of the authority.
    for (const s of [
      'https://git.example.test/ops/skills.git?access_token=visible-secret',
      'https://git.example.test/ops/skills.git#fragment-secret',
      'https://git.example.test/ops/skills.git?access_token=visible-secret#fragment-secret'
    ]) {
      const out = redactSourceCredentials(s)
      expect(out).toBe('https://git.example.test/ops/skills.git')
      expect(out).not.toContain('secret')
    }
  })

  it('never throws on a malformed historical value, and never echoes its secret', () => {
    for (const s of ['', 'not a url', 'https://user:secret@', 'https://good.example\\user:token@127.0.0.1/repo']) {
      expect(() => redactSourceCredentials(s)).not.toThrow()
      expect(redactSourceCredentials(s)).not.toMatch(/secret|token/)
    }
  })

  it('leaves credential-free forms untouched', () => {
    for (const s of [
      'example-org/example-ai-kit',
      'https://github.com/example-org/example-kit/tree/main/skills',
      'git@github.com:example-org/example-kit.git' // scp-like: no scheme, so no userinfo
    ]) {
      expect(redactSourceCredentials(s)).toBe(s)
    }
  })

  it('drops a query wholesale rather than guessing which parameter is a secret', () => {
    // `?ref=v1@2` is innocuous, but the query is stripped anyway — `SkillSourceArg`
    // no longer accepts one, so nothing legitimate depends on it surviving.
    expect(redactSourceCredentials('https://git.example.test/ops/skills.git?ref=v1@2')).toBe(
      'https://git.example.test/ops/skills.git'
    )
  })
})

describe('private skill sources (shared-skills.md §3)', () => {
  it('projects `private: true` inline so the daemon acquires through the App credential', async () => {
    const repo = repoWith([source({ name: 'platform', private: true }), source({ name: 'public', id: 'id-2' })])
    const entries = await resolveAgentSkillEntries({ orgId: ORG, skills: ['platform/*', 'public/*'] }, repo)
    expect(entries).toEqual([
      expect.objectContaining({ name: 'platform', private: true, credential: { provider: 'github' } }),
      expect.not.objectContaining({ private: expect.anything(), credential: expect.anything() })
    ])
  })

  it('projects a GitLab credential by project id, without the GitHub-only legacy flag or identity', async () => {
    const repo = repoWith([
      source({
        name: 'gitlab',
        source: 'https://gitlab.example.test/group/sub/project',
        githubRepoId: null,
        credential: { provider: 'gitlab', repoId: 42n }
      })
    ])
    const entries = await resolveAgentSkillEntries({ orgId: ORG, skills: ['gitlab/*'] }, repo)
    expect(entries).toEqual([
      {
        name: 'gitlab',
        source: 'https://gitlab.example.test/group/sub/project',
        skills: [],
        credential: { provider: 'gitlab', projectId: '42' }
      }
    ])
  })

  it('projects an anonymous source on another host with neither credential nor GitHub identity', async () => {
    const repo = repoWith([
      source({ name: 'elsewhere', source: 'https://git.example.test/team/skills', githubRepoId: null })
    ])
    const entries = await resolveAgentSkillEntries({ orgId: ORG, skills: ['elsewhere/*'] }, repo)
    expect(entries).toEqual([{ name: 'elsewhere', source: 'https://git.example.test/team/skills', skills: [] }])
  })

  it('derives the read-grant set from enabled PRIVATE, bound sources only', async () => {
    const repo = repoWith([
      source({ name: 'platform', private: true, githubRepoId: 555n, source: 'Acme/Platform-Skills' }),
      source({
        name: 'tree',
        private: true,
        githubRepoId: 556n,
        source: 'https://github.com/acme/mono/tree/main/plugins/x'
      }),
      source({ name: 'public', private: false, githubRepoId: 557n }),
      source({ name: 'unbound', private: true, githubRepoId: null }),
      source({
        name: 'gitlab',
        source: 'https://gitlab.example.test/group/project',
        githubRepoId: null,
        credential: { provider: 'gitlab', repoId: 9n }
      })
    ])
    const grants = await resolvePrivateSkillSourceRepos(
      { orgId: ORG, skills: ['platform/review', 'tree/*', 'public/*', 'unbound/*', 'gitlab/*', 'missing/*'] },
      repo
    )
    expect(grants).toEqual([
      { repoId: 555n, repoFullName: 'Acme/Platform-Skills' },
      { repoId: 556n, repoFullName: 'acme/mono' }
    ])
  })

  it('derives the GitLab read-grant set from enabled credentialed GitLab sources only, once per project', async () => {
    const gitlab = (name: string, repoId: bigint) =>
      source({
        name,
        id: name,
        source: `https://gitlab.example.test/group/${name}`,
        githubRepoId: null,
        credential: { provider: 'gitlab', repoId }
      })
    const repo = repoWith([
      gitlab('one', 9n),
      gitlab('same-project', 9n),
      gitlab('two', 10n),
      gitlab('not-enabled', 11n),
      source({ name: 'anon', source: 'https://gitlab.example.test/group/anon', githubRepoId: null }),
      source({ name: 'platform', private: true, githubRepoId: 555n })
    ])
    const projects = await resolveInstanceSkillSourceRepos(
      'gitlab',
      { orgId: ORG, skills: ['one/review', 'one/*', 'same-project', 'two/*', 'anon/*', 'platform/*'] },
      repo
    )
    expect(projects).toEqual([9n, 10n])
  })
})
