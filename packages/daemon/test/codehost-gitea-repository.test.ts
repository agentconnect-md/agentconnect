import { describe, expect, it } from 'vitest'
import type { ProviderAnswer, ProviderResolveInput } from '../src/codehost/repository.js'
import { giteaRepository } from '../src/gitea/repository.js'

const SHA = 'C'.repeat(40)
const TAG_OBJECT = 'd'.repeat(40)

function harness(replies: Array<Response | Error>, giteaHost?: string) {
  const seen: Array<{ url: string; headers: Record<string, string> }> = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) } })
    const next = replies.shift()
    if (next === undefined) throw new Error(`unexpected request ${String(input)}`)
    if (next instanceof Error) throw next
    return next
  }) as typeof globalThis.fetch
  const run = (input: Partial<ProviderResolveInput> = {}): Promise<ProviderAnswer> =>
    giteaRepository.resolve(
      {
        apiBaseUrl: giteaRepository.apiBaseUrl(giteaHost !== undefined ? { giteaHost } : {}),
        repository: {
          provider: 'gitea',
          externalId: '77',
          cloneUrl: 'https://gitea.com/example-org/kit.git',
          path: 'example-org/kit'
        },
        ref: { kind: 'branch', name: 'release/1.0' },
        token: 'bot_token',
        ...input
      },
      { fetch, signal: new AbortController().signal, now: () => 0 }
    )
  return { seen, run }
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })
const repository = (id = 77, fullName = 'Example-Org/Kit') =>
  json({ id, full_name: fullName, default_branch: 'main', private: true })
const branch = () => json({ name: 'release/1.0', commit: { id: SHA } })
const status = (code: number, headers: Record<string, string> = {}) => new Response('x', { status: code, headers })

describe('giteaRepository.resolve', () => {
  it('reads the repository by id then the branch head with the bot token', async () => {
    const h = harness([repository(), branch()])
    expect(await h.run()).toEqual({
      ok: true,
      commit: SHA.toLowerCase(),
      ref: 'refs/heads/release/1.0',
      validators: {}
    })
    expect(h.seen.map((s) => s.url)).toEqual([
      'https://gitea.com/api/v1/repositories/77',
      'https://gitea.com/api/v1/repos/Example-Org/Kit/branches/release%2F1.0'
    ])
    expect(h.seen.every((s) => s.headers.authorization === 'token bot_token')).toBe(true)
  })

  it('keeps a self-hosted instance path prefix', async () => {
    const h = harness([repository(), branch()], 'https://git.example.test/forge/')
    expect(await h.run()).toMatchObject({ ok: true })
    expect(h.seen[0]!.url).toBe('https://git.example.test/forge/api/v1/repositories/77')
  })

  it('peels an annotated tag to its commit, and follows the default branch for HEAD', async () => {
    const tag = harness([repository(), json({ name: 'v2', id: TAG_OBJECT, commit: { sha: SHA } })])
    expect(await tag.run({ ref: { kind: 'tag', name: 'v2' } })).toMatchObject({
      ok: true,
      commit: SHA.toLowerCase(),
      ref: 'refs/tags/v2'
    })
    expect(tag.seen[1]!.url).toBe('https://gitea.com/api/v1/repos/Example-Org/Kit/tags/v2')
    const head = harness([repository(), branch()])
    expect(await head.run({ ref: { kind: 'default' } })).toMatchObject({ ok: true, ref: 'refs/heads/main' })
    expect(head.seen[1]!.url).toBe('https://gitea.com/api/v1/repos/Example-Org/Kit/branches/main')
  })

  it('takes a pinned commit once the identity read proves access', async () => {
    const h = harness([repository()])
    const sha = SHA.toLowerCase()
    expect(await h.run({ ref: { kind: 'commit', sha } })).toEqual({ ok: true, commit: sha, validators: {} })
    expect(h.seen).toHaveLength(1)
    expect(await harness([status(404)]).run({ ref: { kind: 'commit', sha } })).toMatchObject({ reason: 'not_found' })
  })

  it('refuses a replaced or renamed repository before any read by name', async () => {
    const replaced = harness([repository(78)])
    expect(await replaced.run()).toMatchObject({ reason: 'replaced', detail: 'id_mismatch' })
    expect(replaced.seen).toHaveLength(1)
    expect(await harness([repository(77, 'example-org/other')]).run()).toMatchObject({
      reason: 'replaced',
      detail: 'renamed'
    })
  })

  it('classifies failures', async () => {
    expect(await harness([status(401)]).run()).toMatchObject({ reason: 'access_denied', tokenRejected: true })
    expect(await harness([status(403)]).run()).toMatchObject({ reason: 'access_denied' })
    expect(await harness([status(429, { 'retry-after': '7' })]).run()).toMatchObject({
      reason: 'unavailable',
      retryAfterMs: 7000
    })
    expect(await harness([repository(), status(404)]).run()).toMatchObject({ reason: 'ref_not_found' })
    expect(await harness([repository(), json({ commit: {} })]).run()).toMatchObject({ detail: 'invalid_sha' })
    expect(await harness([json([])]).run()).toMatchObject({ detail: 'invalid_metadata' })
  })
})
