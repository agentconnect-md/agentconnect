/**
 * Unit tests for the github module (no Docker, no network): config decoding,
 * App JWT claims, install-state HMAC round-trip, installation-token cache
 * thresholds + single-flight + error mapping, and the mint-path token bucket.
 */
import { generateKeyPairSync } from 'node:crypto'
import { describe, it, expect, vi } from 'vitest'
import { jwtVerify } from 'jose'
import type { GitCredCapability } from '@agentconnect.md/protocol'
import { FakeClock } from '../../test/fakes/fake-clock.js'
import type {
  AgentInstallationAuthorizationRecord,
  AgentRepoAuthorizationRecord,
  GithubInstallationRecord,
  RepoAccess,
  SkillSourceRecord
} from '../persistence/ports.js'
import { OrgId } from '../domain/ids.js'
import { githubAppBotIdentity, resolveGithubAppConfig, type GithubAppConfig } from './config.js'
import { GithubApiError, githubRequest, githubRetryAfterMs, mintAppJwt, type FetchLike } from './api.js'
import { InstallationTokenInvalidatedError, InstallationTokenService } from './installation-token.service.js'
import { deriveInstallStateKey, mintInstallState, verifyInstallState, INSTALL_STATE_TTL_MS } from './install-state.js'
import { GithubService, requestCapabilityPointer } from './service.js'
import { TokenBucket } from './rate-limit.js'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const PEM_B64 = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' }) as string).toString('base64')
// GitHub downloads keys as PKCS#1 — the config loader must accept that form too.
const PKCS1_B64 = Buffer.from(privateKey.export({ type: 'pkcs1', format: 'pem' }) as string).toString('base64')

function cfg(overrides: Partial<GithubAppConfig> = {}): GithubAppConfig {
  return { appId: 2345678, slug: 'example-login-app', jwtIssuer: '2345678', privateKey, ...overrides }
}

describe('resolveGithubAppConfig', () => {
  it('returns undefined when nothing is set (feature off)', () => {
    expect(resolveGithubAppConfig({})).toBeUndefined()
  })

  it('fails fast on a partial trio, naming the missing vars', () => {
    expect(() => resolveGithubAppConfig({ GITHUB_APP_ID: 1 })).toThrow(/missing GITHUB_APP_PRIVATE_KEY_B64/)
  })

  it('decodes both PKCS#8 and PKCS#1 (GitHub download format) keys', () => {
    for (const b64 of [PEM_B64, PKCS1_B64]) {
      const c = resolveGithubAppConfig({
        GITHUB_APP_ID: 2345678,
        GITHUB_APP_PRIVATE_KEY_B64: b64,
        GITHUB_APP_SLUG: 'example-login-app'
      })
      expect(c?.appId).toBe(2345678)
      expect(c?.privateKey.asymmetricKeyType).toBe('rsa')
    }
  })

  it('uses the client id as JWT issuer when configured, else the app id', () => {
    const base = { GITHUB_APP_ID: 7, GITHUB_APP_PRIVATE_KEY_B64: PEM_B64, GITHUB_APP_SLUG: 's' }
    expect(resolveGithubAppConfig(base)?.jwtIssuer).toBe('7')
    expect(resolveGithubAppConfig({ ...base, GITHUB_APP_CLIENT_ID: 'Iv23liX' })?.jwtIssuer).toBe('Iv23liX')
  })

  it('rejects garbage keys with a clear error', () => {
    expect(() =>
      resolveGithubAppConfig({
        GITHUB_APP_ID: 1,
        GITHUB_APP_PRIVATE_KEY_B64: Buffer.from('not a pem').toString('base64'),
        GITHUB_APP_SLUG: 's'
      })
    ).toThrow(/does not decode to a parsable private key/)
  })
})

describe('githubAppBotIdentity', () => {
  it('derives each deployment bot identity from its configured App slug', () => {
    expect(githubAppBotIdentity('agentconnect-example-alpha', 101)).toEqual({
      name: 'agentconnect-example-alpha[bot]',
      email: '101+agentconnect-example-alpha[bot]@users.noreply.github.com'
    })
    expect(githubAppBotIdentity('agentconnect-example-beta', 202)).toEqual({
      name: 'agentconnect-example-beta[bot]',
      email: '202+agentconnect-example-beta[bot]@users.noreply.github.com'
    })
  })
})

describe('GithubService.getGitCommitIdentity', () => {
  it('resolves the numeric bot user id once and omits auth on the public lookup', async () => {
    let calls = 0
    const service = new GithubService({
      cfg: cfg(),
      clock: new FakeClock(1_700_000_000_000),
      installations: {} as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      fetchImpl: async (url, init) => {
        calls += 1
        expect(url).toContain('/users/example-login-app%5Bbot%5D')
        expect(new Headers(init?.headers).has('authorization')).toBe(false)
        return Response.json({ id: 345_678_901, login: 'example-login-app[bot]', type: 'Bot' })
      }
    })

    const expected = {
      name: 'example-login-app[bot]',
      email: '345678901+example-login-app[bot]@users.noreply.github.com'
    }
    await expect(service.getGitCommitIdentity()).resolves.toEqual(expected)
    await expect(service.getGitCommitIdentity()).resolves.toEqual(expected)
    expect(calls).toBe(1)
  })

  it('caches lookup failure and omits the identity', async () => {
    let calls = 0
    const warn = vi.fn()
    const service = new GithubService({
      cfg: cfg(),
      clock: new FakeClock(1_700_000_000_000),
      installations: {} as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      log: { warn },
      fetchImpl: async () => {
        calls += 1
        return Response.json({ message: 'Not Found' }, { status: 404 })
      }
    })

    await expect(service.getGitCommitIdentity()).resolves.toBeUndefined()
    await expect(service.getGitCommitIdentity()).resolves.toBeUndefined()
    expect(calls).toBe(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('commit attribution disabled'))
  })
})

describe('githubRequest', () => {
  it('bigIdsAsStrings keeps 19-digit delivery ids exact (JSON.parse would round them)', async () => {
    // Real webhook delivery ids exceed Number.MAX_SAFE_INTEGER — a plain parse
    // rounds 1234567890123456789 and the redeliver POST would target the wrong id.
    const body = '[{"id":1234567890123456789,"guid":"g-1","event":"ping","repository_id":42}]'
    const fetchImpl = async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
    const rows = await githubRequest<Array<{ id: string; repository_id: number }>>('/app/hook/deliveries', {
      auth: 'jwt',
      fetchImpl,
      bigIdsAsStrings: true
    })
    expect(rows[0]!.id).toBe('1234567890123456789')
    expect(rows[0]!.repository_id).toBe(42) // small ids stay numbers

    // Without the flag the mangling is real — this is the trap the option closes.
    const mangled = await githubRequest<Array<{ id: number }>>('/x', { auth: 'jwt', fetchImpl })
    expect(String(mangled[0]!.id)).not.toBe('1234567890123456789')
  })

  it('an empty 2xx body (202 redelivery accepted) resolves instead of throwing on parse', async () => {
    const fetchImpl = async () => new Response(null, { status: 202 })
    await expect(
      githubRequest<unknown>('/x/attempts', { method: 'POST', auth: 'jwt', fetchImpl })
    ).resolves.toBeUndefined()
  })
})

describe('GithubService.listHookDeliveries', () => {
  const deliveryPage = (guids: string[], at: string): string =>
    JSON.stringify(
      guids.map((guid) => ({
        id: '1234567890123456789',
        guid,
        delivered_at: at,
        event: 'pull_request',
        action: 'opened',
        repository_id: 42,
        installation_id: 7
      }))
    )
  const svc = (fetchImpl: FetchLike) =>
    new GithubService({
      cfg: cfg(),
      clock: new FakeClock(1_700_000_000_000),
      installations: {} as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      fetchImpl
    })

  it('walks the cursor until a page reaches past the floor', async () => {
    const paths: string[] = []
    const fetchImpl = vi.fn(async (url: string) => {
      paths.push(url)
      const second = url.includes('cursor=next')
      return new Response(
        second ? deliveryPage(['old'], '2023-11-14T21:40:00.000Z') : deliveryPage(['new'], '2023-11-14T22:10:00.000Z'),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            link: '<https://api.github.com/app/hook/deliveries?per_page=100&cursor=next>; rel="next"'
          }
        }
      )
    })

    const page = await svc(fetchImpl).listHookDeliveries({ deliveredSince: new Date('2023-11-14T21:50:00.000Z') })
    expect(page.deliveries.map((d) => d.guid)).toEqual(['new', 'old'])
    expect(page.truncated).toBe(false) // the second page reaches past the floor
    expect(paths[1]).toContain('cursor=next')
  })

  it('reports truncation when the page budget runs out before the floor', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(deliveryPage(['g'], '2023-11-14T22:10:00.000Z'), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            link: '<https://api.github.com/app/hook/deliveries?per_page=100&cursor=next>; rel="next"'
          }
        })
    )

    const page = await svc(fetchImpl).listHookDeliveries({
      maxPages: 3,
      deliveredSince: new Date('2023-11-14T20:00:00.000Z')
    })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(page.truncated).toBe(true)
  })

  it('never follows a next cursor that points off the API base', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(deliveryPage(['g'], '2023-11-14T22:10:00.000Z'), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            link: '<https://evil.example/app/hook/deliveries?cursor=next>; rel="next"'
          }
        })
    )

    const page = await svc(fetchImpl).listHookDeliveries({ deliveredSince: new Date('2023-11-14T20:00:00.000Z') })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(page.truncated).toBe(false)
  })
})

describe('GithubService comment authorization lookups', () => {
  const installation: GithubInstallationRecord = {
    id: 'installation-row',
    orgId: 'org-a' as never,
    installationId: 42n,
    accountLogin: 'acme',
    accountType: 'Organization',
    repositorySelection: 'all',
    suspendedAt: null,
    permissions: { metadata: 'read' },
    revokedAt: null,
    createdAt: new Date(0)
  }

  function harness(status: number, body: Record<string, unknown> = { message: 'test failure' }): GithubService {
    const service = new GithubService({
      cfg: cfg(),
      clock: new FakeClock(1_700_000_000_000),
      installations: {} as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      fetchImpl: async () => Response.json(body, { status })
    })
    vi.spyOn(service.tokens, 'metadataToken').mockResolvedValue('ghs_test')
    return service
  }

  it('treats HTTP 404 as a definitive missing subject', async () => {
    const service = harness(404)
    await expect(service.repoRefForCommentAuthz(installation, 'acme', 'repo')).resolves.toBeNull()
    await expect(service.userRepoPermissionForCommentAuthz(installation, 'acme', 'repo', 'octocat')).resolves.toBe(
      'none'
    )
  })

  it('propagates HTTP 403 as an operational authorization failure', async () => {
    const service = harness(403)
    await expect(service.repoRefForCommentAuthz(installation, 'acme', 'repo')).rejects.toMatchObject({ status: 403 })
    await expect(
      service.userRepoPermissionForCommentAuthz(installation, 'acme', 'repo', 'octocat')
    ).rejects.toMatchObject({ status: 403 })
  })

  it('reads the built-in triage role that the legacy permission field reports as read', async () => {
    const service = harness(200, { permission: 'read', role_name: 'triage' })

    await expect(service.userRepoPermissionForCommentAuthz(installation, 'acme', 'repo', 'octocat')).resolves.toBe(
      'triage'
    )
    // gitAccess keeps GitHub's legacy granularity, where triage is not repository write.
    await expect(service.userRepoPermission(installation, 'acme', 'repo', 'octocat')).resolves.toBe('read')
  })

  it('leaves maintain collapsed as the legacy write it already arrives as', async () => {
    const service = harness(200, { permission: 'write', role_name: 'maintain' })

    await expect(service.userRepoPermissionForCommentAuthz(installation, 'acme', 'repo', 'octocat')).resolves.toBe(
      'write'
    )
  })

  it('never promotes a custom role whose name merely resembles triage', async () => {
    const service = harness(200, { permission: 'read', role_name: 'triage-plus' })

    await expect(service.userRepoPermissionForCommentAuthz(installation, 'acme', 'repo', 'octocat')).resolves.toBe(
      'read'
    )
  })
})

describe('mintAppJwt', () => {
  it('delegates RS256 signing to auth-app while preserving the configured JWT issuer', async () => {
    const nowMs = 1_700_000_000_000
    vi.useFakeTimers()
    vi.setSystemTime(nowMs)
    try {
      const jwt = await mintAppJwt(cfg({ jwtIssuer: 'Iv23liX' }))
      const { payload, protectedHeader } = await jwtVerify(jwt, publicKey, {
        issuer: 'Iv23liX',
        currentDate: new Date(nowMs)
      })
      const nowSec = nowMs / 1000
      expect(protectedHeader.alg).toBe('RS256')
      expect(payload.iat).toBeGreaterThanOrEqual(nowSec - 60)
      expect(payload.iat).toBeLessThanOrEqual(nowSec)
      expect(payload.exp).toBeGreaterThan(nowSec)
      expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(600)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('install state', () => {
  const key = deriveInstallStateKey('p'.repeat(32))

  it('round-trips orgId + nonce and enforces expiry inside the signature', () => {
    const clock = new FakeClock(1_700_000_000_000)
    const minted = mintInstallState(key, 'org_1', clock)
    const ok = verifyInstallState(key, minted.state, clock)
    expect(ok).toEqual({ orgId: 'org_1', nonce: minted.nonce, expiresAt: minted.expiresAt })

    clock.advance(INSTALL_STATE_TTL_MS + 1000)
    expect(verifyInstallState(key, minted.state, clock)).toBeNull()
  })

  it('rejects tampered payloads and foreign keys', () => {
    const clock = new FakeClock(1_700_000_000_000)
    const minted = mintInstallState(key, 'org_1', clock)
    const [payload, sig] = minted.state.split('.')
    const forged = Buffer.from(JSON.stringify({ o: 'org_EVIL', e: 9999999999, n: 'x' })).toString('base64url')
    expect(verifyInstallState(key, `${forged}.${sig}`, clock)).toBeNull()
    expect(verifyInstallState(deriveInstallStateKey('q'.repeat(32)), `${payload}.${sig}`, clock)).toBeNull()
    expect(verifyInstallState(key, 'garbage', clock)).toBeNull()
  })
})

describe('GithubService.sync', () => {
  it('refreshes only durable org claims and never scans the App-wide installation roster', async () => {
    const claimed = {
      id: 'row-42',
      orgId: 'org-a',
      installationId: 42n,
      accountLogin: 'acme',
      accountType: 'Organization',
      repositorySelection: 'all',
      suspendedAt: null,
      revokedAt: null,
      permissions: {},
      createdAt: new Date(0)
    } as GithubInstallationRecord
    const revoked = {
      ...claimed,
      id: 'row-43',
      installationId: 43n,
      accountLogin: 'gone',
      revokedAt: new Date(1)
    }
    const refreshed = { ...claimed, permissions: { checks: 'write' } }
    const upsertFromGithub = vi.fn(async () => refreshed)
    const markRevokedByInstallationId = vi.fn(async () => {})
    const listForOrg = vi.fn(async () => [refreshed])
    const onInstallationFactsChanged = vi.fn()
    const urls: string[] = []
    const svc = new GithubService({
      cfg: cfg(),
      clock: new FakeClock(1_700_000_000_000),
      installations: {
        listClaimsForOrg: vi.fn(async () => [claimed, revoked]),
        listForOrg,
        upsertFromGithub,
        markRevokedByInstallationId
      } as never,
      installState: { put: async () => {}, consume: async () => true },
      onInstallationFactsChanged,
      signingSecret: 'p'.repeat(32),
      fetchImpl: async (url) => {
        urls.push(url)
        if (url.endsWith('/app/installations/42')) {
          return Response.json({
            id: 42,
            account: { login: 'acme', type: 'Organization' },
            repository_selection: 'all',
            suspended_at: null,
            permissions: { checks: 'write' }
          })
        }
        if (url.endsWith('/app/installations/43')) return Response.json({ message: 'Not Found' }, { status: 404 })
        throw new Error(`unexpected GitHub request: ${url}`)
      }
    })

    await expect(svc.sync(claimed.orgId)).resolves.toEqual([refreshed])

    expect(urls).toEqual(['https://api.github.com/app/installations/42', 'https://api.github.com/app/installations/43'])
    expect(upsertFromGithub).toHaveBeenCalledOnce()
    expect(upsertFromGithub).toHaveBeenCalledWith(
      'org-a',
      expect.objectContaining({ installationId: 42n, permissions: { checks: 'write' } })
    )
    expect(markRevokedByInstallationId).toHaveBeenCalledWith(43n)
    expect(onInstallationFactsChanged.mock.calls).toEqual([
      [42n, 'org-a'],
      [43n, 'org-a']
    ])
    expect(listForOrg).toHaveBeenCalledWith('org-a')
  })
})

describe('GithubService.outdatedInstallations', () => {
  it("reads GitHub's outdated installation filter and briefly caches the result", async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const urls: string[] = []
    let responseId = 123456789
    const svc = new GithubService({
      cfg: cfg(),
      clock,
      installations: {} as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      fetchImpl: async (url) => {
        urls.push(url)
        return Response.json([
          {
            id: responseId,
            account: { login: 'acme', type: 'Organization' },
            repository_selection: 'selected',
            suspended_at: null,
            html_url: `https://github.com/organizations/acme/settings/installations/${responseId}`
          }
        ])
      }
    })

    const first = await svc.outdatedInstallations()
    expect(urls[0]).toContain('/app/installations?outdated=true&per_page=100&page=1')
    expect(first.get('123456789')).toBe('https://github.com/organizations/acme/settings/installations/123456789')

    responseId = 123456790
    expect(await svc.outdatedInstallations()).toBe(first)
    expect(urls).toHaveLength(1)

    const forced = await svc.outdatedInstallations(true)
    expect(urls).toHaveLength(2)
    expect(forced.has('123456789')).toBe(false)
    expect(forced.has('123456790')).toBe(true)
  })
})

describe('GithubService repository picker reads', () => {
  const installation: GithubInstallationRecord = {
    id: 'installation-row',
    orgId: 'org-a' as never,
    installationId: 42n,
    accountLogin: 'acme',
    accountType: 'Organization',
    repositorySelection: 'all',
    suspendedAt: null,
    permissions: { metadata: 'read' },
    revokedAt: null,
    createdAt: new Date(0)
  }

  it('caches repository pages until the installation roster is invalidated', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const fetchImpl = vi.fn(async () =>
      Response.json({
        total_count: 1,
        repositories: [
          {
            id: 1,
            full_name: 'acme/one',
            private: true,
            default_branch: 'main',
            description: null
          }
        ]
      })
    )
    const svc = new GithubService({
      cfg: cfg(),
      clock,
      installations: {} as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      fetchImpl
    })
    vi.spyOn(svc.tokens, 'metadataToken').mockResolvedValue('ghs_metadata')

    await svc.listRepos(installation, 1, 100)
    await svc.listRepos(installation, 1, 100)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    svc.invalidateRepositoryRoster(installation.installationId)
    await svc.listRepos(installation, 1, 100)
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    // Concurrent pickers share one request rather than racing the same page.
    await Promise.all([svc.listRepos(installation, 2, 100), svc.listRepos(installation, 2, 100)])
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('resolves a durable repository id to its current name through the installation grant', async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toContain('/repositories/123')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ghs_metadata')
      return Response.json({
        id: 123,
        full_name: 'acme/renamed-repo',
        private: true,
        default_branch: 'main',
        description: null
      })
    })
    const svc = new GithubService({
      cfg: cfg(),
      clock: new FakeClock(),
      installations: {} as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      fetchImpl
    })
    vi.spyOn(svc.tokens, 'metadataToken').mockResolvedValue('ghs_metadata')

    await expect(svc.repoRefById(installation, 123n)).resolves.toEqual({
      repoId: 123n,
      fullName: 'acme/renamed-repo',
      private: true,
      defaultBranch: 'main'
    })
  })
})

describe('GithubService.uninstallInstallation', () => {
  it('uninstalls with App auth, treats an already-gone installation as success, and invalidates the cache', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const calls: Array<{ url: string; method: string }> = []
    let deleteStatus = 202
    const svc = new GithubService({
      cfg: cfg(),
      clock,
      installations: {} as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init?.method ?? 'GET' })
        if (init?.method === 'DELETE') {
          return deleteStatus === 202 || deleteStatus === 204
            ? new Response(null, { status: deleteStatus })
            : Response.json({ message: 'Not Found' }, { status: deleteStatus })
        }
        return Response.json([])
      }
    })

    // Prime the permission-health cache, then prove uninstall clears it.
    await svc.outdatedInstallations()
    await svc.uninstallInstallation(123456789n)
    await svc.outdatedInstallations()
    expect(calls.map(({ method }) => method)).toEqual(['GET', 'DELETE', 'GET'])
    expect(calls[1]!.url).toContain('/app/installations/123456789')

    deleteStatus = 404
    await expect(svc.uninstallInstallation(123456789n)).resolves.toBeUndefined()
    deleteStatus = 410
    await expect(svc.uninstallInstallation(123456789n)).resolves.toBeUndefined()
  })

  it("uninstalls an organization App's installation with that App's own JWT", async () => {
    const issuers: string[] = []
    const svc = new GithubService({
      cfg: cfg(),
      clock: new FakeClock(1_700_000_000_000),
      installations: {} as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      appRegistry: {
        configForInstallation: async (id: bigint) =>
          id === 43n ? { ...cfg(), appId: 2000, jwtIssuer: '2000' } : undefined
      } as never,
      fetchImpl: async (_url, init) => {
        const jwt = String(new Headers(init?.headers).get('authorization')).replace(/^Bearer /, '')
        issuers.push(JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString()).iss)
        return new Response(null, { status: 204 })
      }
    })

    await svc.uninstallInstallation(43n)
    await svc.uninstallInstallation(42n)
    expect(issuers).toEqual(['2000', cfg().jwtIssuer])
  })

  it('preserves non-terminal uninstall failures', async () => {
    const svc = new GithubService({
      cfg: cfg(),
      clock: new FakeClock(1_700_000_000_000),
      installations: {} as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      fetchImpl: async () => Response.json({ message: 'service unavailable' }, { status: 503 })
    })

    await expect(svc.uninstallInstallation(123456789n)).rejects.toMatchObject({ status: 503, code: 'INTERNAL' })
  })
})

describe('InstallationTokenService', () => {
  const IID = 42n

  function service(clock: FakeClock, responder: (calls: number) => Response | Promise<Response>) {
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      return responder(calls)
    }
    const svc = new InstallationTokenService(cfg(), clock, fetchImpl)
    return { svc, calls: () => calls }
  }

  function tokenResponse(token: string, expiresAtMs: number): Response {
    return new Response(JSON.stringify({ token, expires_at: new Date(expiresAtMs).toISOString() }), {
      status: 201,
      headers: { 'content-type': 'application/json' }
    })
  }

  it('mints once, serves from cache while >15min remain, re-mints after', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const { svc, calls } = service(clock, (n) => tokenResponse(`ghs_${n}`, clock.now() + 3_600_000))

    const a = await svc.mint(IID, 'acme/infra', 'write')
    expect(a.token).toBe('ghs_1')
    // 60s skew shaved: 3600s − 60s
    expect(a.ttlSec).toBe(3540)

    const b = await svc.mint(IID, 'acme/infra', 'write')
    expect(b.token).toBe('ghs_1')
    expect(calls()).toBe(1)

    // 46min later: 3540s − 2760s = 780s < 15min ⇒ miss ⇒ fresh mint
    clock.advance(46 * 60 * 1000)
    const c = await svc.mint(IID, 'acme/infra', 'write')
    expect(c.token).toBe('ghs_2')
    expect(calls()).toBe(2)
  })

  it('coalesces concurrent same-key mints (retransmit idempotency)', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const { svc, calls } = service(clock, (n) => tokenResponse(`ghs_${n}`, clock.now() + 3_600_000))
    const [a, b, c] = await Promise.all([
      svc.mint(IID, 'acme/infra', 'write'),
      svc.mint(IID, 'acme/infra', 'write'),
      svc.mint(IID, 'acme/infra', 'write')
    ])
    expect(calls()).toBe(1)
    expect(a.token).toBe('ghs_1')
    expect(b.token).toBe('ghs_1')
    expect(c.token).toBe('ghs_1')
  })

  it('keys the cache by access level and repo', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const { svc, calls } = service(clock, (n) => tokenResponse(`ghs_${n}`, clock.now() + 3_600_000))
    await svc.mint(IID, 'acme/infra', 'write')
    await svc.mint(IID, 'acme/infra', 'read')
    await svc.mint(IID, 'acme/other', 'write')
    expect(calls()).toBe(3)
  })

  it('capabilities widen permissions at the ACCESS level and key the cache (P2.5)', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const bodies: Array<Record<string, unknown>> = []
    let calls = 0
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      calls += 1
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return tokenResponse(`ghs_${calls}`, clock.now() + 3_600_000)
    }
    const svc = new InstallationTokenService(cfg(), clock, fetchImpl)

    // Write workspace + full set ⇒ write-level workflow/issue/PR/Actions scopes.
    await svc.mint(IID, 'acme/infra', 'write', ['contents', 'issues', 'pull_requests', 'actions'])
    expect(bodies[0]!.permissions).toEqual({
      metadata: 'read',
      contents: 'write',
      issues: 'write',
      pull_requests: 'write',
      actions: 'write',
      workflows: 'write'
    })
    // Read workspace ⇒ every capability CLAMPED to read (never a write scope).
    await svc.mint(IID, 'acme/infra', 'read', ['contents', 'issues', 'pull_requests', 'actions'])
    expect(bodies[1]!.permissions).toEqual({
      metadata: 'read',
      contents: 'read',
      issues: 'read',
      pull_requests: 'read',
      actions: 'read'
    })
    // Default (absent) capabilities keep the pre-P2.5 contents shape, with
    // workflow writes coupled to contents writes.
    await svc.mint(IID, 'acme/infra', 'write')
    expect(bodies[2]!.permissions).toEqual({ metadata: 'read', contents: 'write', workflows: 'write' })
    // Distinct capability sets are distinct cache entries — but the same set
    // (regardless of order/duplicates) hits the same one.
    expect(calls).toBe(3)
    await svc.mint(IID, 'acme/infra', 'write', ['pull_requests', 'actions', 'issues', 'contents', 'issues'])
    expect(calls).toBe(3)
  })

  it('maps GitHub failures onto wire error codes and clears the in-flight slot', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const { svc, calls } = service(clock, (n) =>
      n === 1
        ? new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
        : tokenResponse(`ghs_${n}`, clock.now() + 3_600_000)
    )
    await expect(svc.mint(IID, 'acme/infra', 'write')).rejects.toMatchObject({
      code: 'LEASE_DENIED',
      retryable: false
    } satisfies Partial<GithubApiError>)
    // the failed in-flight promise must not be sticky
    const ok = await svc.mint(IID, 'acme/infra', 'write')
    expect(ok.token).toBe('ghs_2')
    expect(calls()).toBe(2)
  })

  it('maps primary-rate-limit 403s to RATE_LIMITED', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const { svc } = service(
      clock,
      () =>
        new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0' }
        })
    )
    await expect(svc.mint(IID, 'acme/infra', 'write')).rejects.toMatchObject({ code: 'RATE_LIMITED', retryable: true })
  })

  it('maps a secondary-rate-limit 403 (retry-after, remaining still positive) to RATE_LIMITED with the wait', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const { svc } = service(
      clock,
      () =>
        new Response(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }), {
          status: 403,
          headers: { 'retry-after': '45', 'x-ratelimit-remaining': '4990' }
        })
    )
    await expect(svc.mint(IID, 'acme/infra', 'write')).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
      retryAfterMs: 45_000
    })
  })

  it('carries x-ratelimit-reset so the caller can wait for the primary window from its own clock', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const resetSec = 1_700_000_900
    const { svc } = service(
      clock,
      () =>
        new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSec) }
        })
    )
    const err = await svc.mint(IID, 'acme/infra', 'write').catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'RATE_LIMITED', rateLimitResetAt: resetSec * 1000 })
    expect(githubRetryAfterMs(err, clock.now())).toBe(900_000)
  })

  it('ignores x-ratelimit-reset while primary quota remains — a secondary limit waits its own minute', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const { svc } = service(
      clock,
      () =>
        new Response(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }), {
          status: 429,
          // The primary window resets 50 minutes out; that is not this limit's wait.
          headers: { 'x-ratelimit-remaining': '4990', 'x-ratelimit-reset': String(1_700_000_000 + 3_000) }
        })
    )
    const err = await svc.mint(IID, 'acme/infra', 'write').catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'RATE_LIMITED', retryable: true })
    expect((err as GithubApiError).rateLimitResetAt).toBeUndefined()
    expect(githubRetryAfterMs(err, clock.now())).toBe(60_000)
  })

  it('keeps a plain 403 without rate-limit signals as a non-retryable denial with no wait', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const { svc } = service(
      clock,
      () => new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), { status: 403 })
    )
    const err = await svc.mint(IID, 'acme/infra', 'write').catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'LEASE_DENIED', retryable: false })
    expect(githubRetryAfterMs(err, clock.now())).toBeUndefined()
  })
})

describe('githubRequest — read retries', () => {
  /** A fetch stub that answers from `script` in order and records how often it was asked. */
  function scripted(script: Array<() => Response>) {
    let calls = 0
    const fetchImpl: FetchLike = async () => {
      const next = script[Math.min(calls, script.length - 1)]!
      calls += 1
      return next()
    }
    return { fetchImpl, calls: () => calls }
  }
  const ok = () => Response.json({ id: 1 })
  const bad = (status: number) => () => Response.json({ message: 'upstream' }, { status })
  const sleeps: number[] = []
  const sleep = async (ms: number) => void sleeps.push(ms)
  const get = (fetchImpl: FetchLike) =>
    githubRequest<{ id: number }>('/repos/acme/infra', { auth: 't', fetchImpl, sleep })

  it('repeats a GET that met a 5xx, immediately first and after a short wait second', async () => {
    sleeps.length = 0
    const { fetchImpl, calls } = scripted([bad(502), bad(503), ok])
    expect(await get(fetchImpl)).toEqual({ id: 1 })
    expect(calls()).toBe(3)
    expect(sleeps).toHaveLength(2)
    expect(sleeps[0]).toBe(0)
    expect(sleeps[1]).toBeGreaterThanOrEqual(300)
    expect(sleeps[1]).toBeLessThan(600)
  })

  it('repeats a GET whose connection dropped, then gives up with the retryable error', async () => {
    const reset = () => {
      throw new Error('fetch failed: ECONNRESET')
    }
    const recovered = scripted([reset, ok])
    expect(await get(recovered.fetchImpl)).toEqual({ id: 1 })
    expect(recovered.calls()).toBe(2)

    const dead = scripted([reset])
    await expect(get(dead.fetchImpl)).rejects.toMatchObject({ status: 0, code: 'INTERNAL', retryable: true })
    expect(dead.calls()).toBe(3)
  })

  it('does not repeat a timed-out GET — the 10s budget was already spent once', async () => {
    const { fetchImpl, calls } = scripted([
      () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      }
    ])
    await expect(get(fetchImpl)).rejects.toMatchObject({ status: 0, retryable: true })
    expect(calls()).toBe(1)
  })

  it('never repeats a write, a rate limit, or a denial', async () => {
    const post = scripted([bad(502)])
    await expect(
      githubRequest('/repos/acme/infra/issues', {
        auth: 't',
        method: 'POST',
        body: {},
        fetchImpl: post.fetchImpl,
        sleep
      })
    ).rejects.toMatchObject({ status: 502 })
    expect(post.calls()).toBe(1)

    const limited = scripted([bad(429)])
    await expect(get(limited.fetchImpl)).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    expect(limited.calls()).toBe(1)

    const denied = scripted([bad(404)])
    await expect(get(denied.fetchImpl)).rejects.toMatchObject({ code: 'LEASE_DENIED' })
    expect(denied.calls()).toBe(1)
  })

  it('repeats a POST only when the caller vouches it is idempotent — a GraphQL query', async () => {
    const { fetchImpl, calls } = scripted([bad(502), ok])
    expect(
      await githubRequest('/graphql', { auth: 't', method: 'POST', body: {}, idempotent: true, fetchImpl, sleep })
    ).toEqual({ id: 1 })
    expect(calls()).toBe(2)
  })
})

describe('InstallationTokenService.mintLevels — per-capability levels (issue #457)', () => {
  const IID = 42n

  function levelsService(clock: FakeClock) {
    const bodies: Array<Record<string, unknown>> = []
    let calls = 0
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      calls += 1
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(
        JSON.stringify({ token: `ghs_${calls}`, expires_at: new Date(clock.now() + 3_600_000).toISOString() }),
        { status: 201, headers: { 'content-type': 'application/json' } }
      )
    }
    const svc = new InstallationTokenService(cfg(), clock, fetchImpl)
    return { svc, bodies, calls: () => calls }
  }

  it('mints the asymmetric comment-tier shape; the uniform tiers stay uniform', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const { svc, bodies } = levelsService(clock)

    // comment tier: contents:read + issues/PR:write — the shape the uniform
    // (access × capabilities) `mint` form cannot express.
    const comment = await svc.mintLevels(IID, 'acme/tools', {
      contents: 'read',
      issues: 'write',
      pull_requests: 'write'
    })
    expect(bodies[0]!.permissions).toEqual({
      metadata: 'read',
      contents: 'read',
      issues: 'write',
      pull_requests: 'write'
    })
    // The grant's access reports the CONTENTS level (what the git plane consumes).
    expect(comment.access).toBe('read')

    const read = await svc.mintLevels(IID, 'acme/read', {
      contents: 'read',
      issues: 'read',
      pull_requests: 'read'
    })
    expect(bodies[1]!.permissions).toEqual({
      metadata: 'read',
      contents: 'read',
      issues: 'read',
      pull_requests: 'read'
    })
    expect(read.access).toBe('read')

    const write = await svc.mintLevels(IID, 'acme/write', {
      contents: 'write',
      issues: 'write',
      pull_requests: 'write'
    })
    expect(bodies[2]!.permissions).toEqual({
      metadata: 'read',
      contents: 'write',
      issues: 'write',
      pull_requests: 'write',
      workflows: 'write'
    })
    expect(write.access).toBe('write')

    // No contents level minted at all ⇒ access degrades to 'read', never 'write'.
    const issuesOnly = await svc.mintLevels(IID, 'acme/tools', { issues: 'write' })
    expect(bodies[3]!.permissions).toEqual({ metadata: 'read', issues: 'write' })
    expect(issuesOnly.access).toBe('read')
  })

  it('distinct level maps are distinct cache entries; the same map (any key order) hits the cache', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const { svc, calls } = levelsService(clock)

    await svc.mintLevels(IID, 'acme/tools', { contents: 'read', issues: 'write' })
    await svc.mintLevels(IID, 'acme/tools', { contents: 'write', issues: 'write' }) // level differs ⇒ new entry
    await svc.mintLevels(IID, 'acme/tools', { contents: 'read' }) // cap set differs ⇒ new entry
    expect(calls()).toBe(3)

    // Same map, different insertion order ⇒ same key (caps are sorted).
    await svc.mintLevels(IID, 'acme/tools', { issues: 'write', contents: 'read' })
    expect(calls()).toBe(3)

    // The uniform `mint` collapses onto the mintLevels keyspace — no double mint
    // for the same effective shape.
    await svc.mint(IID, 'acme/tools', 'read', ['contents'])
    expect(calls()).toBe(3)
  })

  it('mints checks:write + pull_requests:read only through the CP-private reporter path', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const { svc, bodies } = levelsService(clock)

    const grant = await svc.mintChecks(IID, 'acme/tools', 777n)
    expect(grant.access).toBe('read')
    expect(bodies[0]).toEqual({
      repository_ids: [777],
      permissions: { metadata: 'read', checks: 'write', pull_requests: 'read' }
    })
  })

  it('installation invalidation prevents an older in-flight mint from repopulating the cache', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    let resolveFirst!: (response: Response) => void
    let calls = 0
    const fetchImpl = vi.fn(async () => {
      calls += 1
      if (calls === 1) return new Promise<Response>((resolve) => (resolveFirst = resolve))
      return new Response(
        JSON.stringify({ token: `ghs_${calls}`, expires_at: new Date(clock.now() + 3_600_000).toISOString() }),
        { status: 201, headers: { 'content-type': 'application/json' } }
      )
    })
    const svc = new InstallationTokenService(cfg(), clock, fetchImpl)

    const first = svc.mintChecks(IID, 'acme/tools', 777n)
    await vi.waitFor(() => expect(calls).toBe(1))
    svc.invalidateInstallation(IID)
    const second = svc.mintChecks(IID, 'acme/tools', 777n)
    await expect(second).resolves.toMatchObject({ token: 'ghs_2' })

    resolveFirst(
      new Response(
        JSON.stringify({ token: 'ghs_stale', expires_at: new Date(clock.now() + 3_600_000).toISOString() }),
        { status: 201, headers: { 'content-type': 'application/json' } }
      )
    )
    // The crossed mint discards its stale token and is served the post-invalidation one.
    await expect(first).resolves.toMatchObject({ token: 'ghs_2' })
    // The stale completion did not overwrite the fresh post-invalidation entry.
    await expect(svc.mintChecks(IID, 'acme/tools', 777n)).resolves.toMatchObject({ token: 'ghs_2' })
    expect(calls).toBe(2)
  })

  it('a mint crossed by an invalidation on every attempt gives up after the retry budget', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    let calls = 0
    const fetchImpl = vi.fn(async () => {
      calls += 1
      svc.invalidateInstallation(IID)
      return new Response(
        JSON.stringify({ token: `ghs_${calls}`, expires_at: new Date(clock.now() + 3_600_000).toISOString() }),
        { status: 201, headers: { 'content-type': 'application/json' } }
      )
    })
    const svc = new InstallationTokenService(cfg(), clock, fetchImpl)

    await expect(svc.mintChecks(IID, 'acme/tools', 777n)).rejects.toBeInstanceOf(InstallationTokenInvalidatedError)
    expect(calls).toBe(3)
  })
})

describe('GithubService.mintForAgent — capabilities forwarding (P2.5)', () => {
  it('forwards the wire capabilities through to the token mint permissions', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const bodies: Array<Record<string, unknown>> = []
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(
        JSON.stringify({ token: 'ghs_x', expires_at: new Date(clock.now() + 3_600_000).toISOString() }),
        { status: 201, headers: { 'content-type': 'application/json' } }
      )
    }
    const installation = {
      id: 'row-1',
      orgId: 'org-a',
      installationId: 42n,
      accountLogin: 'acme',
      accountType: 'Organization',
      repositorySelection: 'all',
      suspendedAt: null,
      revokedAt: null,
      createdAt: new Date(0)
    }
    const svc = new GithubService({
      cfg: cfg(),
      clock,
      installations: {
        get: async () => installation,
        liveByOrgAndAccount: async () => installation
      } as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      fetchImpl
    })
    const agent = {
      id: 'agent-1',
      orgId: 'org-a',
      workspace: {
        mode: 'git',
        gitRepo: 'https://github.com/acme/infra',
        credential: { provider: 'github', installationId: 'row-1', access: 'write' }
      }
    } as never
    // The whole P2.5 chain hinges on this third argument actually reaching the
    // token request — a silent drop would 403 every `gh` write-back while all
    // token-service unit tests stay green.
    await svc.mintForAgent(agent, 'd1', ['contents', 'issues', 'pull_requests', 'actions'])
    expect(bodies[0]!.permissions).toEqual({
      metadata: 'read',
      contents: 'write',
      issues: 'write',
      pull_requests: 'write',
      actions: 'write',
      workflows: 'write'
    })
    // And absent capabilities keep the pre-P2.5 contents grant, with workflow
    // writes coupled to contents writes.
    await svc.mintForAgent(agent, 'd1')
    expect(bodies[1]!.permissions).toEqual({ metadata: 'read', contents: 'write', workflows: 'write' })

    // §17.1 access floor: a caller may ask for LESS than the write tier, and the read it gets back
    // drops the coupled workflows write with it. 'write' is a no-op — the tier is already the ceiling.
    await svc.mintForAgent(agent, 'd1', ['contents', 'issues'], undefined, 'read')
    expect(bodies[2]!.permissions).toEqual({ metadata: 'read', contents: 'read', issues: 'read' })
    await svc.mintForAgent(agent, 'd1', ['contents'], undefined, 'write')
    expect(bodies).toHaveLength(3) // no new mint: it landed on the grant the absent-access ask cached
  })

  it('lets a pull-request token read checks and commit statuses the installation grants, never write them', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const bodies: Array<Record<string, unknown>> = []
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return Response.json(
        { token: 'ghs_x', expires_at: new Date(clock.now() + 3_600_000).toISOString() },
        { status: 201 }
      )
    }
    const service = (permissions: Record<string, string>, access: 'read' | 'write') => {
      const installation = {
        id: 'row-1',
        orgId: 'org-a',
        installationId: 42n,
        accountLogin: 'acme',
        accountType: 'Organization',
        repositorySelection: 'all',
        permissions,
        suspendedAt: null,
        revokedAt: null,
        createdAt: new Date(0)
      }
      const svc = new GithubService({
        cfg: cfg(),
        clock,
        installations: { get: async () => installation, liveByOrgAndAccount: async () => installation } as never,
        installState: { put: async () => {}, consume: async () => true },
        signingSecret: 'p'.repeat(32),
        fetchImpl
      })
      const agent = {
        id: `agent-${access}`,
        orgId: 'org-a',
        workspace: {
          mode: 'git',
          gitRepo: 'https://github.com/acme/infra',
          credential: { provider: 'github', installationId: 'row-1', access }
        }
      } as never
      return { svc, agent }
    }
    const GH_ASK = ['contents', 'issues', 'pull_requests', 'actions'] as const

    const full = service({ checks: 'write', statuses: 'read', pull_requests: 'write' }, 'write')
    await full.svc.mintForAgent(full.agent, 'd1', GH_ASK)
    expect(bodies.at(-1)!.permissions).toEqual({
      metadata: 'read',
      contents: 'write',
      issues: 'write',
      pull_requests: 'write',
      actions: 'write',
      checks: 'read',
      statuses: 'read',
      workflows: 'write'
    })

    // The git plane's contents-only token stays as narrow as it was.
    await full.svc.mintForAgent(full.agent, 'd1')
    expect(bodies.at(-1)!.permissions).toEqual({ metadata: 'read', contents: 'write', workflows: 'write' })

    // A read-tier agent reads CI results too.
    const reader = service({ checks: 'write', statuses: 'read' }, 'read')
    await reader.svc.mintForAgent(reader.agent, 'd1', GH_ASK)
    expect(bodies.at(-1)!.permissions).toMatchObject({ pull_requests: 'read', checks: 'read', statuses: 'read' })

    // A permission the installation lacks is never asked for: GitHub refuses the whole token with 422.
    const checksOnly = service({ checks: 'write' }, 'write')
    await checksOnly.svc.mintForAgent(checksOnly.agent, 'd1', GH_ASK)
    expect(bodies.at(-1)!.permissions).toMatchObject({ checks: 'read' })
    expect(bodies.at(-1)!.permissions).not.toHaveProperty('statuses')
    const neither = service({}, 'write')
    await neither.svc.mintForAgent(neither.agent, 'd1', GH_ASK)
    expect(bodies.at(-1)!.permissions).not.toHaveProperty('checks')
    expect(bodies.at(-1)!.permissions).not.toHaveProperty('statuses')
  })

  it('keeps a read-only agent’s own token at read on a write tier, while its review still publishes', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const bodies: Array<Record<string, unknown>> = []
    const service = (permissions: Record<string, string>) => {
      const installation = {
        id: 'row-1',
        orgId: 'org-a',
        installationId: 42n,
        accountLogin: 'acme',
        accountType: 'Organization',
        repositorySelection: 'all',
        permissions,
        suspendedAt: null,
        revokedAt: null,
        createdAt: new Date(0)
      }
      return new GithubService({
        cfg: cfg(),
        clock,
        installations: { get: async () => installation, liveByOrgAndAccount: async () => installation } as never,
        installState: { put: async () => {}, consume: async () => true },
        repoAuths: {
          listForAgent: async () => [
            {
              provider: 'github',
              repoId: 7n,
              repoFullName: 'acme/infra',
              access: 'write',
              attestedAt: new Date(clock.now())
            }
          ]
        } as never,
        readOnlyAgentIds: new Set(['reviewer']),
        signingSecret: 'p'.repeat(32),
        fetchImpl: async (url: string, init?: RequestInit) => {
          if (!url.includes('/access_tokens')) return Response.json({ id: 7, full_name: 'acme/infra', private: true })
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
          return Response.json(
            { token: 'ghs_x', expires_at: new Date(clock.now() + 3_600_000).toISOString() },
            { status: 201 }
          )
        }
      })
    }
    const agent = (id: string) => ({ id, orgId: 'org-a', workspace: { mode: 'scratch' } }) as never
    const GH_ASK = ['contents', 'issues', 'pull_requests', 'actions'] as const
    const reviewApp = { contents: 'write', issues: 'write', pull_requests: 'write' }

    const svc = service(reviewApp)
    await svc.mintForAgent(agent('reviewer'), 'd1', GH_ASK, 'acme/infra')
    expect(bodies.at(-1)!.permissions).toEqual({
      metadata: 'read',
      contents: 'read',
      issues: 'read',
      pull_requests: 'read'
    })
    // Asking for write does not lift the limit.
    await svc.mintForAgent(agent('reviewer'), 'd1', ['contents'], 'acme/infra', 'write')
    expect(bodies.at(-1)!.permissions).toEqual({ metadata: 'read', contents: 'read' })

    await svc.mintReviewForAgent(agent('reviewer'), 7n, 'acme/infra', 'APPROVE')
    expect(bodies.at(-1)!.permissions).toMatchObject({ pull_requests: 'write' })
    expect(bodies.at(-1)!.permissions).not.toHaveProperty('contents')

    // An App that holds Actions lets the agent read them.
    await service({ ...reviewApp, actions: 'write' }).mintForAgent(agent('reviewer'), 'd1', GH_ASK, 'acme/infra')
    expect(bodies.at(-1)!.permissions).toMatchObject({ actions: 'read' })

    // Every other agent keeps its tier.
    await svc.mintForAgent(agent('coder'), 'd1', ['contents'], 'acme/infra')
    expect(bodies.at(-1)!.permissions).toMatchObject({ contents: 'write' })
  })
})

describe('GithubService.mintForAgent — additional repos (issue #457)', () => {
  /** The agent's workspace: acme/infra through installation row-1, write access. */
  const AGENT = {
    id: 'agent-1',
    orgId: 'org-a',
    workspaceRepoId: 777n,
    workspace: {
      mode: 'git',
      gitRepo: 'https://github.com/acme/infra',
      credential: { provider: 'github', installationId: 'row-1', access: 'write' }
    }
  } as never

  const READ_WORKSPACE_AGENT = {
    id: 'agent-read',
    orgId: 'org-a',
    workspaceRepoId: 777n,
    workspace: {
      mode: 'git',
      gitRepo: 'https://github.com/acme/infra',
      credential: { provider: 'github', installationId: 'row-1', access: 'read' }
    }
  } as never

  const LEGACY_WORKSPACE_AGENT = {
    id: 'agent-legacy',
    orgId: 'org-a',
    workspace: {
      mode: 'git',
      gitRepo: 'https://github.com/acme/infra',
      credential: { provider: 'github', installationId: 'row-1', access: 'write' }
    }
  } as never

  const MANUAL_WORKSPACE_AGENT = {
    id: 'agent-manual',
    orgId: 'org-a',
    workspace: { mode: 'git', gitRepo: 'https://github.com/acme/infra' }
  } as never

  const SCRATCH_AGENT = {
    id: 'agent-scratch',
    orgId: 'org-a',
    workspace: { mode: 'scratch' }
  } as never

  function installation(over: Partial<GithubInstallationRecord> = {}): GithubInstallationRecord {
    return {
      id: 'row-1',
      orgId: 'org-a' as never,
      installationId: 42n,
      accountLogin: 'acme',
      accountType: 'Organization',
      repositorySelection: 'all',
      permissions: {},
      suspendedAt: null,
      revokedAt: null,
      createdAt: new Date(0),
      ...over
    }
  }

  function grantRow(over: Partial<AgentRepoAuthorizationRecord> = {}): AgentRepoAuthorizationRecord {
    return {
      id: 'ra-1',
      agentId: 'agent-1' as never,
      provider: 'github',
      repoId: 111n,
      repoFullName: 'Acme/Tools', // stored as GitHub cases it — may differ from the request
      access: 'comment',
      materialize: 'always',
      createdAt: new Date(0),
      createdBy: null,
      attestedByUserId: null,
      stale: null,
      ...over
    }
  }

  /**
   * Full fake graph: a URL-routed GitHub fetch (token mints + repo lookups),
   * a by-account installation table, and in-memory grant rows. `mintBodies`
   * records only ACTUAL repo-scoped token mints (by name OR numeric id); the
   * slow path's metadata token rides the same endpoint but has neither
   * narrowing key.
   */
  function harness(opts: {
    rows?: AgentRepoAuthorizationRecord[]
    installationsByAccount?: Record<string, GithubInstallationRecord>
    /** GET /repos/{owner}/{repo} answers, keyed lowercase; missing ⇒ 404. */
    repoRefs?: Record<string, { id: number; full_name: string }>
    /** Per-installation overrides of `repoRefs`, keyed by installation id: what THAT installation covers. */
    repoRefsByInstallation?: Record<string, Record<string, { id: number; full_name: string }>>
    withRepoAuths?: boolean
    /** Skill-source registry rows by name (shared-skills.md §3 read grants). */
    skillSources?: Record<string, SkillSourceRecord>
    /** Installation grants (decision 10); absent ⇒ the dependency is not wired. */
    installationGrants?: AgentInstallationAuthorizationRecord[]
    /** GET /repos/{owner}/{repo}/pulls|issues/{n} answers, keyed `owner/repo/pulls/n`; missing ⇒ 404. */
    objects?: Record<string, { pull_request?: unknown }>
  }) {
    const clock = new FakeClock(1_700_000_000_000)
    const byAccount = opts.installationsByAccount ?? { acme: installation() }
    const mintBodies: Array<Record<string, unknown>> = []
    const repoLookups: string[] = []
    const accountLookups: string[] = []
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.includes('/access_tokens')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        if (body.repositories || body.repository_ids) mintBodies.push(body)
        const installationId = /\/app\/installations\/(\d+)\//.exec(url)?.[1] ?? '0'
        return Response.json(
          {
            token: `ghs_${mintBodies.length}_i${installationId}`,
            expires_at: new Date(clock.now() + 3_600_000).toISOString()
          },
          { status: 201 }
        )
      }
      const objectPath = /\/repos\/([^/]+\/[^/]+\/(?:pulls|issues)\/\d+)$/.exec(url)
      if (objectPath) {
        const hit = opts.objects?.[objectPath[1]!]
        return hit ? Response.json(hit, { status: 200 }) : Response.json({ message: 'Not Found' }, { status: 404 })
      }
      const repoPath = /\/repos\/([^/]+\/[^/]+)$/.exec(url)
      if (repoPath) {
        repoLookups.push(repoPath[1]!)
        const viaInstallation = /_i(\d+)$/.exec(new Headers(init?.headers).get('authorization') ?? '')?.[1]
        const refs = (viaInstallation && opts.repoRefsByInstallation?.[viaInstallation]) || opts.repoRefs
        const hit = refs?.[repoPath[1]!.toLowerCase()]
        if (!hit) return Response.json({ message: 'Not Found' }, { status: 404 })
        return Response.json({ ...hit, private: true }, { status: 200 })
      }
      throw new Error(`unexpected github call: ${url}`)
    }
    const listForAgent = vi.fn(async () => opts.rows ?? [])
    const updateFullName = vi.fn(async () => {})
    const listInstallationGrants = vi.fn(async () => opts.installationGrants ?? [])
    const updateAccountLogin = vi.fn(async () => {})
    const svc = new GithubService({
      cfg: cfg(),
      clock,
      installations: {
        get: async (id: string) => (id === 'row-1' ? (byAccount['acme'] ?? null) : null),
        liveByOrgAndAccount: async (_orgId: string, account: string, githubAppId?: string | null) => {
          accountLookups.push(account)
          return byAccount[githubAppId ? `${account}@${githubAppId}` : account] ?? null
        },
        getByInstallationId: async (id: bigint) =>
          Object.values(byAccount).find((row) => row.installationId === id) ?? null
      } as never,
      installState: { put: async () => {}, consume: async () => true },
      ...(opts.withRepoAuths === false ? {} : { repoAuths: { listForAgent, updateFullName } as never }),
      ...(opts.installationGrants
        ? { installationAuths: { listForAgent: listInstallationGrants, updateAccountLogin } }
        : {}),
      ...(opts.skillSources
        ? { skillSources: { getByName: async (_org: string, name: string) => opts.skillSources![name] ?? null } }
        : {}),
      signingSecret: 'p'.repeat(32),
      fetchImpl
    })
    return {
      svc,
      mintBodies,
      repoLookups,
      accountLookups,
      listForAgent,
      updateFullName,
      listInstallationGrants,
      updateAccountLogin
    }
  }

  describe('event wake (assistant-mode.md §5.14)', () => {
    const INFRA = { 'acme/infra': { id: 777, full_name: 'acme/infra' } }
    const STALE = { since: new Date(0), reason: 'access_lost' as const }
    const acmeGrant = (access: RepoAccess): AgentInstallationAuthorizationRecord => ({
      id: 'ia-1',
      agentId: 'agent-1' as never,
      provider: 'github',
      installationId: 42n,
      accountLogin: 'acme',
      access,
      materialize: 'on-demand',
      createdAt: new Date(0),
      createdBy: null
    })

    it("resolves a pull request in the agent's workspace repository by its numeric id", async () => {
      const { svc, mintBodies } = harness({ rows: [], repoRefs: INFRA, objects: { 'acme/infra/pulls/12': {} } })
      await expect(svc.resolveWatchedObject(AGENT, 'acme/infra', 'pull', 12)).resolves.toEqual({
        installationId: 42n,
        repoId: 777n,
        repoFullName: 'acme/infra',
        subject: 'pull'
      })
      expect(mintBodies).toEqual([{ repository_ids: [777], permissions: { metadata: 'read', pull_requests: 'read' } }])
    })

    it('watches the pull request an issue URL names, and says when there is no such object', async () => {
      const { svc } = harness({ rows: [], repoRefs: INFRA, objects: { 'acme/infra/issues/12': { pull_request: {} } } })
      await expect(svc.resolveWatchedObject(AGENT, 'acme/infra', 'issue', 12)).resolves.toMatchObject({
        subject: 'pull'
      })
      await expect(svc.resolveWatchedObject(AGENT, 'acme/infra', 'issue', 13)).resolves.toBe('not_found')
    })

    it("refuses what the agent's access does not cover, or no installation reaches", async () => {
      const { svc, mintBodies } = harness({
        rows: [],
        repoRefs: { 'acme/tools': { id: 111, full_name: 'acme/tools' } }
      })
      await expect(svc.resolveWatchedObject(SCRATCH_AGENT, 'acme/tools', 'pull', 1)).resolves.toBe('no_access')
      await expect(svc.resolveWatchedObject(AGENT, 'example-co/app', 'pull', 1)).resolves.toBe('no_access')
      expect(mintBodies).toEqual([])
    })

    it('checks coverage from its tables alone at event time', async () => {
      const covered = harness({ rows: [grantRow({ access: 'read' })] })
      await expect(covered.svc.coversWatchedRepo(AGENT, 42n, 777n)).resolves.toBe(true)
      await expect(covered.svc.coversWatchedRepo(SCRATCH_AGENT, 42n, 111n)).resolves.toBe(true)
      await expect(covered.svc.coversWatchedRepo(SCRATCH_AGENT, 42n, 112n)).resolves.toBe(false)
      const stale = harness({ rows: [grantRow({ access: 'read', stale: STALE })] })
      await expect(stale.svc.coversWatchedRepo(SCRATCH_AGENT, 42n, 111n)).resolves.toBe(false)
      const granted = harness({ rows: [], installationGrants: [acmeGrant('read')] })
      await expect(granted.svc.coversWatchedRepo(SCRATCH_AGENT, 42n, 112n)).resolves.toBe(true)
      const suspended = harness({
        rows: [],
        installationsByAccount: { acme: installation({ suspendedAt: new Date(0) }) }
      })
      await expect(suspended.svc.coversWatchedRepo(AGENT, 42n, 777n)).resolves.toBe(false)
      expect(covered.mintBodies).toEqual([])
    })
  })

  function skillSourceRow(over: Partial<SkillSourceRecord> = {}): SkillSourceRecord {
    return {
      id: 'ss-1',
      orgId: 'org-a' as never,
      name: 'example-skills',
      source: 'acme/skills',
      githubRepoId: 555n,
      ref: null,
      subDir: null,
      skills: [],
      private: true,
      credential: over.private === false ? null : { provider: 'github', repoId: over.githubRepoId ?? 555n },
      visibility: 'org',
      sharedWith: [],
      createdByUserId: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      ...over
    }
  }

  const CONTENTS: readonly GitCredCapability[] = ['contents'] // the git plane's ask

  describe('private skill sources (shared-skills.md §3)', () => {
    const SKILLS_AGENT = { ...(SCRATCH_AGENT as object), skills: ['example-skills/*'] } as never

    it('an enabled PRIVATE source mints a read-only token scoped to its numeric repo id', async () => {
      const { svc, mintBodies, repoLookups } = harness({
        rows: [],
        skillSources: { 'example-skills': skillSourceRow() }
      })
      const grant = await svc.mintForAgent(SKILLS_AGENT, 'd1', CONTENTS, 'acme/Skills')
      expect(grant).toMatchObject({ repoFullName: 'acme/Skills', access: 'read' })
      expect(mintBodies).toEqual([{ repository_ids: [555], permissions: { metadata: 'read', contents: 'read' } }])
      expect(repoLookups).toEqual([]) // exact match — no name→id lookup needed
    })

    it('never widens: a requested write floor still clamps to read', async () => {
      const { svc, mintBodies } = harness({ rows: [], skillSources: { 'example-skills': skillSourceRow() } })
      await svc.mintForAgent(SKILLS_AGENT, 'd1', ['contents', 'issues', 'pull_requests'], 'acme/skills', 'write')
      expect(mintBodies[0]).toMatchObject({
        repository_ids: [555],
        permissions: { contents: 'read', issues: 'read', pull_requests: 'read' }
      })
    })

    it('a PUBLIC source is not a grant, and neither is a source the agent does not enable', async () => {
      const publicOnly = harness({ rows: [], skillSources: { 'example-skills': skillSourceRow({ private: false }) } })
      await expect(publicOnly.svc.mintForAgent(SKILLS_AGENT, 'd1', CONTENTS, 'acme/skills')).rejects.toMatchObject({
        code: 'SCOPE_DENIED'
      })
      const notEnabled = harness({ rows: [], skillSources: { 'example-skills': skillSourceRow() } })
      await expect(
        notEnabled.svc.mintForAgent(
          { ...(SCRATCH_AGENT as object), skills: [] } as never,
          'd1',
          CONTENTS,
          'acme/skills'
        )
      ).rejects.toMatchObject({ code: 'SCOPE_DENIED' })
      expect(publicOnly.mintBodies).toEqual([])
      expect(notEnabled.mintBodies).toEqual([])
    })

    it('an explicit additional-repo grant outranks the implied read grant', async () => {
      const { svc, mintBodies } = harness({
        rows: [grantRow({ repoId: 555n, repoFullName: 'acme/skills', access: 'write' })],
        skillSources: { 'example-skills': skillSourceRow() }
      })
      const grant = await svc.mintForAgent(SKILLS_AGENT, 'd1', CONTENTS, 'acme/skills')
      expect(grant).toMatchObject({ access: 'write' })
      expect(mintBodies[0]).toMatchObject({ permissions: { contents: 'write' } })
    })

    it('recognizes a renamed private skill repo by id under the registry’s old slug', async () => {
      // The daemon asks under the registry's old slug, which GitHub redirects to the renamed repo with the same id.
      const { svc, mintBodies } = harness({
        rows: [],
        skillSources: { 'example-skills': skillSourceRow({ source: 'acme/skills-old' }) },
        repoRefs: { 'acme/skills-old': { id: 555, full_name: 'acme/skills' } }
      })
      const grant = await svc.mintForAgent(SKILLS_AGENT, 'd1', CONTENTS, 'acme/skills-old')
      expect(grant).toMatchObject({ access: 'read' })
      expect(mintBodies[0]).toMatchObject({ repository_ids: [555], permissions: { contents: 'read' } })
    })
  })

  it('a requestedRepo equal to the workspace label mints by its rename-proof repo id', async () => {
    const { svc, mintBodies, listForAgent } = harness({ rows: [grantRow()] })
    const grant = await svc.mintForAgent(AGENT, 'd1', CONTENTS, 'ACME/Infra')
    // Uniform workspace shape at the agent's gitAccess — grant rows and
    // repository metadata are never consulted.
    expect(grant).toMatchObject({ repoFullName: 'acme/infra', access: 'write' })
    expect(mintBodies[0]).toMatchObject({
      repository_ids: [777],
      permissions: { metadata: 'read', contents: 'write', workflows: 'write' }
    })
    expect(listForAgent).not.toHaveBeenCalled()
  })

  it('recognizes a renamed workspace by repo id and echoes the requested name', async () => {
    const { svc, mintBodies, repoLookups } = harness({
      rows: [],
      repoRefs: { 'acme/infra-renamed': { id: 777, full_name: 'acme/infra-renamed' } }
    })

    const grant = await svc.mintForAgent(AGENT, 'd1', CONTENTS, 'acme/infra-renamed')

    expect(grant).toMatchObject({
      repoFullName: 'acme/infra-renamed',
      access: 'write'
    })
    expect(repoLookups).toEqual(['acme/infra-renamed'])
    expect(mintBodies[0]).toMatchObject({ repository_ids: [777] })
  })

  it('keeps a legacy workspace name-scoped until workspaceRepoId is repaired', async () => {
    const { svc, mintBodies } = harness({ rows: [] })
    await svc.mintForAgent(LEGACY_WORKSPACE_AGENT, 'd1', CONTENTS)
    expect(mintBodies[0]).toMatchObject({ repositories: ['infra'] })
  })

  it('uses an explicit workspace-repo grant for CP effects without enabling manual-workspace git credentials', async () => {
    const { svc } = harness({
      rows: [grantRow({ agentId: 'agent-manual' as never, repoId: 100n, repoFullName: 'acme/infra', access: 'write' })],
      repoRefs: { 'acme/infra': { id: 100, full_name: 'acme/infra' } }
    })

    await expect(svc.resolveAgentRepoAuthorization(MANUAL_WORKSPACE_AGENT, 100n, 'acme/infra')).resolves.toMatchObject({
      kind: 'additional',
      repoId: 100n,
      repoFullName: 'acme/infra',
      access: 'write'
    })
    await expect(svc.mintForAgent(MANUAL_WORKSPACE_AGENT, 'd1', CONTENTS)).rejects.toMatchObject({
      code: 'SCOPE_DENIED',
      retryable: false
    })
  })

  it('mints a named explicit grant for scratch but never invents a default repo', async () => {
    const { svc, mintBodies } = harness({
      rows: [grantRow({ agentId: 'agent-scratch' as never, repoId: 111n, repoFullName: 'acme/tools', access: 'write' })]
    })

    await expect(svc.mintForAgent(SCRATCH_AGENT, 'd1', CONTENTS)).rejects.toMatchObject({
      code: 'SCOPE_DENIED',
      retryable: false
    })
    const grant = await svc.mintForAgent(SCRATCH_AGENT, 'd1', CONTENTS, 'acme/tools')
    expect(grant).toMatchObject({ repoFullName: 'acme/tools', access: 'write' })
    expect(mintBodies[0]).toMatchObject({
      repository_ids: [111],
      permissions: { metadata: 'read', contents: 'write', workflows: 'write' }
    })
  })

  it('fast path: a name-matched grant mints by repoId at the tier clamp, echoes the requested name', async () => {
    const { svc, mintBodies, repoLookups, accountLookups } = harness({ rows: [grantRow()] })

    // Git plane (contents-only ask): comment tier clamps contents to read; the
    // tier's issues/PR levels are NOT minted — only requested classes are.
    // Mint binds to the row's NUMERIC repoId (rename-immune), never the name;
    // the grant ECHOES the requested name (not the row's stored casing) so the
    // daemon's identity guard is a clean equality check.
    const grant = await svc.mintForAgent(AGENT, 'd1', CONTENTS, 'acme/tools')
    // …and reports that numeric id back, which is what a provider-qualified grant echoes.
    expect(grant).toMatchObject({ repoFullName: 'acme/tools', access: 'read', repoId: 111n })
    expect(mintBodies[0]).toMatchObject({
      repository_ids: [111],
      permissions: { metadata: 'read', contents: 'read' }
    })
    expect(mintBodies[0]).not.toHaveProperty('repositories')
    // The full capability ask mints the whole asymmetric comment shape.
    await svc.mintForAgent(AGENT, 'd1', ['contents', 'issues', 'pull_requests', 'actions'], 'acme/tools')
    expect(mintBodies[1]!.permissions).toEqual({
      metadata: 'read',
      contents: 'read',
      issues: 'write',
      pull_requests: 'write'
    })
    expect(mintBodies[1]!.permissions).not.toHaveProperty('actions')
    // Installation resolution went by the REQUESTED owner; no /repos lookup (fast path).
    expect(accountLookups).toEqual(['acme', 'acme'])
    expect(repoLookups).toEqual([])
  })

  it('the hook-reply poster mints issues/PR write with NO contents even for a read-only workspace', async () => {
    const { svc, mintBodies, listForAgent } = harness({ rows: [] })

    const first = await svc.mintForHookReply(READ_WORKSPACE_AGENT, 'acme/infra', 777n, 'd1')
    const cached = await svc.mintForHookReply(READ_WORKSPACE_AGENT, 'acme/infra', 777n, 'd1')
    const refreshed = await svc.mintForHookReply(READ_WORKSPACE_AGENT, 'acme/infra', 777n, 'd1', true)

    expect(mintBodies[0]).toEqual({
      repository_ids: [777],
      permissions: { metadata: 'read', issues: 'write', pull_requests: 'write' }
    })
    expect(first.token).toBe(cached.token)
    expect(refreshed.token).not.toBe(first.token)
    expect(mintBodies).toHaveLength(2)
    expect(listForAgent).not.toHaveBeenCalled()
  })

  it("an installation row's reply mints only inside its own installation", async () => {
    const { svc, mintBodies } = harness({ rows: [] })

    await svc.mintForHookReply(READ_WORKSPACE_AGENT, 'acme/tools', 777n, 'd1', false, 42n)
    expect(mintBodies).toHaveLength(1)
    await expect(
      svc.mintForHookReply(READ_WORKSPACE_AGENT, 'acme/tools', 778n, 'd1', false, 43n)
    ).rejects.toMatchObject({
      code: 'SCOPE_DENIED'
    })
    expect(mintBodies).toHaveLength(1)
  })

  it("an agent on an organization App works only through that App's installations", async () => {
    const REVIEW_AGENT = { ...(READ_WORKSPACE_AGENT as object), githubAppId: 'app-review' } as never
    const { svc, mintBodies, accountLookups } = harness({
      rows: [],
      installationsByAccount: {
        acme: installation(),
        'acme@app-review': installation({ id: 'row-2', installationId: 43n, githubAppId: 'app-review' })
      }
    })

    // Its hook rows name its own App's installation (43), which signs the reply.
    const grant = await svc.mintForHookReply(REVIEW_AGENT, 'acme/tools', 777n, 'd1', false, 43n)
    expect(grant.token).toMatch(/^ghs_1_i43$/)
    expect(accountLookups).toEqual(['acme'])
    expect(mintBodies).toHaveLength(1)
    // The built-in App's installation on the same account stands in for nothing.
    await expect(svc.mintForHookReply(REVIEW_AGENT, 'acme/tools', 777n, 'd1', false, 42n)).rejects.toMatchObject({
      code: 'SCOPE_DENIED'
    })
  })

  it("an installation grant authorizes through the App installation it names, never another App's", async () => {
    const REVIEW_SCRATCH = { ...(SCRATCH_AGENT as object), githubAppId: 'app-review' } as never
    const grantOn = (installationId: bigint): AgentInstallationAuthorizationRecord => ({
      id: 'ia-1',
      agentId: 'agent-scratch' as never,
      provider: 'github',
      installationId,
      accountLogin: 'acme',
      access: 'write',
      materialize: 'on-demand',
      createdAt: new Date(0),
      createdBy: null
    })
    const byAccount = {
      acme: installation(),
      'acme@app-review': installation({ id: 'row-2', installationId: 43n, githubAppId: 'app-review' })
    }
    const own = harness({
      rows: [],
      installationGrants: [grantOn(43n)],
      installationsByAccount: byAccount,
      repoRefs: { 'acme/tools': { id: 111, full_name: 'acme/tools' }, 'acme/tools/pulls/7': { id: 0, full_name: '' } },
      objects: { 'acme/tools/pulls/7': {} }
    })
    await expect(own.svc.mintForAgent(REVIEW_SCRATCH, 'd1', CONTENTS, 'acme/tools')).resolves.toMatchObject({
      access: 'write',
      repoId: 111n
    })
    await expect(own.svc.resolveAgentRepoAuthorization(REVIEW_SCRATCH, 111n, 'acme/tools')).resolves.toMatchObject({
      kind: 'installation',
      installation: { installationId: 43n }
    })
    // A follow-up watch subscribes on the App's own installation, which is what delivers its events.
    await expect(own.svc.resolveWatchedObject(REVIEW_SCRATCH, 'acme/tools', 'pull', 7)).resolves.toEqual({
      installationId: 43n,
      repoId: 111n,
      repoFullName: 'acme/tools',
      subject: 'pull'
    })

    // A grant left on the built-in installation does not carry over to the agent's App.
    const other = harness({
      rows: [],
      installationGrants: [grantOn(42n)],
      installationsByAccount: byAccount,
      repoRefs: { 'acme/tools': { id: 111, full_name: 'acme/tools' } }
    })
    await expect(other.svc.mintForAgent(REVIEW_SCRATCH, 'd1', CONTENTS, 'acme/tools')).rejects.toMatchObject({
      code: 'SCOPE_DENIED'
    })
  })

  it("an existing Check is signed by the App that created it, authorized by the agent's current grant", async () => {
    const REVIEW_SCRATCH = { ...(SCRATCH_AGENT as object), githubAppId: 'app-review' } as never
    const reporter = { pull_requests: 'write', checks: 'write' }
    const grant: AgentInstallationAuthorizationRecord = {
      id: 'ia-1',
      agentId: 'agent-scratch' as never,
      provider: 'github',
      installationId: 43n,
      accountLogin: 'acme',
      access: 'write',
      materialize: 'on-demand',
      createdAt: new Date(0),
      createdBy: null
    }
    const { svc } = harness({
      rows: [],
      installationGrants: [grant],
      installationsByAccount: {
        acme: installation({ permissions: reporter }),
        'acme@app-review': installation({
          id: 'row-2',
          installationId: 43n,
          githubAppId: 'app-review',
          permissions: reporter
        })
      },
      repoRefs: { 'acme/tools': { id: 111, full_name: 'acme/tools' } }
    })

    // The switch moved the grant to the agent's App (43); the built-in App (42) created the Check and still signs it.
    const minted = await svc.mintChecksForAgent(REVIEW_SCRATCH, 111n, 'acme/tools', {
      installationGrants: true,
      signerAppId: null
    })
    expect(minted.resolved.installation.installationId).toBe(42n)
    const own = await svc.mintChecksForAgent(REVIEW_SCRATCH, 111n, 'acme/tools', { installationGrants: true })
    expect(own.resolved.installation.installationId).toBe(43n)
    // A creator App that no longer reaches the account mints nothing.
    await expect(
      svc.mintChecksForAgent(REVIEW_SCRATCH, 111n, 'acme/tools', { installationGrants: true, signerAppId: 'app-gone' })
    ).rejects.toMatchObject({ code: 'LEASE_DENIED' })
  })

  it('a general issues/PR ask still follows an additional repo comment-tier grant', async () => {
    const { svc, mintBodies } = harness({ rows: [grantRow({ access: 'comment' })] })

    await svc.mintForAgent(AGENT, 'd1', ['issues', 'pull_requests'], 'acme/tools')

    expect(mintBodies[0]!.permissions).toEqual({ metadata: 'read', issues: 'write', pull_requests: 'write' })
    expect(mintBodies[0]).not.toHaveProperty('repositories')
  })

  it('slow path (rename): resolves the unknown name by numeric id, refreshes the stored name, mints by id', async () => {
    const { svc, mintBodies, updateFullName } = harness({
      rows: [grantRow({ id: 'ra-2', repoId: 222n, repoFullName: 'acme/old-name', access: 'write' })],
      repoRefs: { 'acme/new-name': { id: 222, full_name: 'acme/new-name' } }
    })
    const grant = await svc.mintForAgent(AGENT, 'd1', CONTENTS, 'acme/new-name')
    expect(grant).toMatchObject({ repoFullName: 'acme/new-name', access: 'write' })
    // Scoped by the row's numeric id (222), not any name the daemon supplied.
    expect(mintBodies[0]).toMatchObject({
      repository_ids: [222],
      permissions: { metadata: 'read', contents: 'write', workflows: 'write' }
    })
    // Best-effort refresh of the stored DISPLAY name to GitHub's canonical.
    expect(updateFullName).toHaveBeenCalledWith('ra-2', 'acme/new-name')
  })

  it('GitHub rename redirect: grant ECHOES the requested (stale) name, not canonical — daemon guard mustn’t false-reject', async () => {
    // A stale clone still has remote acme/old-name; the row already stores the
    // canonical acme/new-name (picker/refresh). GitHub redirects old→new, so
    // repoRefFor(old) resolves to the new canonical + matching repoId 222.
    const { svc, mintBodies } = harness({
      rows: [grantRow({ id: 'ra-3', repoId: 222n, repoFullName: 'acme/new-name', access: 'write' })],
      repoRefs: { 'acme/old-name': { id: 222, full_name: 'acme/new-name' } }
    })
    const grant = await svc.mintForAgent(AGENT, 'd1', CONTENTS, 'acme/old-name')
    // The grant must report what the daemon ASKED (acme/old-name) so its
    // identity guard passes — reporting the canonical acme/new-name would loop
    // it on "control plane too old". The token is still correct (minted by id).
    expect(grant.repoFullName).toBe('acme/old-name')
    expect(mintBodies[0]).toMatchObject({ repository_ids: [222] })
  })

  it('no grant rows — or no repoAuths wiring at all — denies SCOPE_DENIED, non-retryable', async () => {
    const scope = { code: 'SCOPE_DENIED', retryable: false }
    const none = harness({ rows: [] })
    await expect(none.svc.mintForAgent(AGENT, 'd1', CONTENTS, 'acme/tools')).rejects.toMatchObject(scope)
    // Older harnesses without the dep behave like "no rows" (never a crash).
    const unwired = harness({ withRepoAuths: false })
    await expect(unwired.svc.mintForAgent(AGENT, 'd1', CONTENTS, 'acme/tools')).rejects.toMatchObject(scope)
  })

  it('rows that do not match deny SCOPE_DENIED — even when the owner has no installation (no coverage oracle)', async () => {
    const scope = { code: 'SCOPE_DENIED', retryable: false }
    // Slow path resolves a repoId no row grants ⇒ SCOPE.
    const wrongId = harness({
      rows: [grantRow()],
      repoRefs: { 'acme/unrelated': { id: 555, full_name: 'acme/unrelated' } }
    })
    await expect(wrongId.svc.mintForAgent(AGENT, 'd1', CONTENTS, 'acme/unrelated')).rejects.toMatchObject(scope)
    // The first refusal names the remedy — it is what the agent reports to its user.
    await expect(wrongId.svc.mintForAgent(AGENT, 'd1', CONTENTS, 'acme/unrelated')).rejects.toThrow(
      /acme\/unrelated is not authorized for this agent — add it under Additional repositories/
    )
    // Unknown owner, no name match: the probe must not learn whether an
    // installation covers it — SCOPE, not LEASE.
    const noOwner = harness({ rows: [grantRow()] })
    await expect(noOwner.svc.mintForAgent(AGENT, 'd1', CONTENTS, 'evil/repo')).rejects.toMatchObject(scope)
    await expect(noOwner.svc.mintForAgent(AGENT, 'd1', CONTENTS, 'evil/repo')).rejects.toThrow(
      /add it under Additional/
    )
  })

  it('a name-matched grant without a live (or with a suspended) installation denies LEASE_DENIED', async () => {
    const gone = harness({ rows: [grantRow()], installationsByAccount: {} })
    await expect(gone.svc.mintForAgent(AGENT, 'd1', CONTENTS, 'acme/tools')).rejects.toMatchObject({
      code: 'LEASE_DENIED',
      retryable: false
    })
    const suspended = harness({
      rows: [grantRow()],
      installationsByAccount: { acme: installation({ suspendedAt: new Date(1) }) }
    })
    await expect(suspended.svc.mintForAgent(AGENT, 'd1', CONTENTS, 'acme/tools')).rejects.toMatchObject({
      code: 'LEASE_DENIED'
    })
  })

  describe('stale grants (agent-multi-repo-authorization.md, Re-attestation)', () => {
    const STALE = { since: new Date(0), reason: 'access_lost' as const }
    const TOOLS = { 'acme/tools': { id: 111, full_name: 'acme/tools' } }
    const acmeGrant = (access: RepoAccess): AgentInstallationAuthorizationRecord => ({
      id: 'ia-1',
      agentId: 'agent-1' as never,
      provider: 'github',
      installationId: 42n,
      accountLogin: 'acme',
      access,
      materialize: 'on-demand',
      createdAt: new Date(0),
      createdBy: null
    })

    it('refuses a stale row by name, says why, and mints nothing', async () => {
      const { svc, mintBodies } = harness({ rows: [grantRow({ access: 'write', stale: STALE })], repoRefs: TOOLS })

      const denied = svc.mintForAgent(SCRATCH_AGENT, 'd1', CONTENTS, 'acme/tools')

      await expect(denied).rejects.toMatchObject({ code: 'SCOPE_DENIED', retryable: false })
      await expect(denied).rejects.toThrow(
        "acme/tools's authorization for this agent is suspended because the member who authorized it no longer has that access on GitHub"
      )
      expect(mintBodies).toEqual([])
    })

    it('an installation grant still authorizes the repository, at its own tier', async () => {
      const { svc, mintBodies } = harness({
        rows: [grantRow({ access: 'write', stale: STALE })],
        installationGrants: [acmeGrant('read')],
        repoRefs: TOOLS
      })

      const grant = await svc.mintForAgent(SCRATCH_AGENT, 'd1', CONTENTS, 'acme/tools')

      expect(grant).toMatchObject({ repoFullName: 'acme/tools', access: 'read', repoId: 111n })
      expect(mintBodies).toEqual([{ repository_ids: [111], permissions: { metadata: 'read', contents: 'read' } }])
    })

    it('the by-id resolver behind reviews, auto-merge and Checks refuses a stale row', async () => {
      const { svc } = harness({ rows: [grantRow({ access: 'write', stale: STALE })], repoRefs: TOOLS })

      await expect(svc.resolveAgentRepoAuthorization(SCRATCH_AGENT, 111n, 'acme/tools')).rejects.toThrow(
        'authorization for this agent is suspended'
      )
      await expect(svc.canArmAutoMerge(SCRATCH_AGENT, 111n, 'acme/tools')).resolves.toBe(false)
    })

    it('an honored row on the same repository still mints', async () => {
      const { svc, mintBodies } = harness({ rows: [grantRow({ access: 'write' })], repoRefs: TOOLS })

      await expect(svc.mintForAgent(SCRATCH_AGENT, 'd1', CONTENTS, 'acme/tools')).resolves.toMatchObject({
        access: 'write'
      })
      expect(mintBodies[0]).toMatchObject({ repository_ids: [111], permissions: { contents: 'write' } })
    })
  })

  describe('installation grants (agent-multi-repo-authorization.md decision 10)', () => {
    function installationGrant(
      over: Partial<AgentInstallationAuthorizationRecord> = {}
    ): AgentInstallationAuthorizationRecord {
      return {
        id: 'ia-1',
        agentId: 'agent-1' as never,
        provider: 'github',
        installationId: 42n, // the acme installation above
        accountLogin: 'acme',
        access: 'read',
        materialize: 'on-demand',
        createdAt: new Date(0),
        createdBy: null,
        ...over
      }
    }
    const TOOLS = { 'acme/tools': { id: 111, full_name: 'acme/tools' } }
    const FULL_ASK: readonly GitCredCapability[] = ['contents', 'issues', 'pull_requests', 'actions']

    it('a grant on the owner’s live installation justifies the probe, mints by id at its tier and echoes the request', async () => {
      const { svc, mintBodies, repoLookups } = harness({
        rows: [],
        installationGrants: [installationGrant({ access: 'comment' })],
        repoRefs: TOOLS
      })

      const grant = await svc.mintForAgent(SCRATCH_AGENT, 'd1', FULL_ASK, 'acme/Tools')

      expect(grant).toMatchObject({ repoFullName: 'acme/Tools', access: 'read', repoId: 111n })
      expect(repoLookups).toEqual(['acme/Tools'])
      expect(mintBodies).toEqual([
        {
          repository_ids: [111],
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write' }
        }
      ])
    })

    it('a repository the installation does not cover is refused as not covered', async () => {
      const { svc, mintBodies } = harness({ rows: [], installationGrants: [installationGrant()], repoRefs: {} })

      const denied = svc.mintForAgent(SCRATCH_AGENT, 'd1', CONTENTS, 'acme/elsewhere')

      await expect(denied).rejects.toMatchObject({ code: 'SCOPE_DENIED', retryable: false })
      await expect(denied).rejects.toThrow('acme/elsewhere is not covered by the installation')
      expect(mintBodies).toEqual([])
    })

    it('an explicit row keeps its own tier over the grant, by name and after a rename', async () => {
      const exact = harness({
        rows: [grantRow({ repoFullName: 'acme/tools', access: 'write' })],
        installationGrants: [installationGrant()]
      })
      await exact.svc.mintForAgent(AGENT, 'd1', CONTENTS, 'acme/tools')
      expect(exact.mintBodies[0]).toMatchObject({ repository_ids: [111], permissions: { contents: 'write' } })
      expect(exact.listInstallationGrants).not.toHaveBeenCalled()

      const renamed = harness({
        rows: [grantRow({ id: 'ra-2', repoId: 222n, repoFullName: 'acme/old-name', access: 'write' })],
        installationGrants: [installationGrant()],
        repoRefs: { 'acme/new-name': { id: 222, full_name: 'acme/new-name' } }
      })
      await renamed.svc.mintForAgent(AGENT, 'd1', CONTENTS, 'acme/new-name')
      expect(renamed.mintBodies[0]).toMatchObject({ repository_ids: [222], permissions: { contents: 'write' } })
    })

    it('after an account rename, a row under the old owner keeps its tier over the grant', async () => {
      // The row still names the account's old login; the probe the grant justified resolves the same id.
      const { svc, mintBodies, updateFullName } = harness({
        rows: [grantRow({ repoId: 111n, repoFullName: 'acme-previous/tools', access: 'read' })],
        installationGrants: [installationGrant({ access: 'write' })],
        repoRefs: TOOLS
      })

      const grant = await svc.mintForAgent(SCRATCH_AGENT, 'd1', CONTENTS, 'acme/tools')

      expect(grant).toMatchObject({ repoFullName: 'acme/tools', access: 'read', repoId: 111n })
      expect(mintBodies[0]).toMatchObject({ repository_ids: [111], permissions: { contents: 'read' } })
      expect(updateFullName).toHaveBeenCalledWith('ra-1', 'acme/tools')
    })

    it('after an account rename, the workspace repository keeps the workspace tier over the grant', async () => {
      const renamedWorkspace = {
        id: 'agent-renamed',
        orgId: 'org-a',
        workspaceRepoId: 777n,
        workspace: {
          mode: 'git',
          gitRepo: 'https://github.com/acme-previous/infra',
          credential: { provider: 'github', installationId: 'row-1', access: 'read' }
        }
      } as never
      const { svc, mintBodies } = harness({
        rows: [],
        installationGrants: [installationGrant({ access: 'write' })],
        repoRefs: { 'acme/infra': { id: 777, full_name: 'acme/infra' } }
      })

      const grant = await svc.mintForAgent(renamedWorkspace, 'd1', CONTENTS, 'acme/infra')

      expect(grant).toMatchObject({ repoFullName: 'acme/infra', access: 'read' })
      expect(mintBodies[0]).toMatchObject({ permissions: { contents: 'read' } })
    })

    it('a grant on another owner’s installation does not apply, and nothing is probed', async () => {
      const { svc, repoLookups, mintBodies } = harness({
        rows: [],
        installationGrants: [installationGrant()],
        installationsByAccount: {
          acme: installation(),
          'example-co': installation({ id: 'row-2', installationId: 43n, accountLogin: 'example-co' })
        }
      })

      await expect(svc.mintForAgent(AGENT, 'd1', CONTENTS, 'example-co/lib')).rejects.toMatchObject({
        code: 'SCOPE_DENIED',
        retryable: false
      })
      expect(repoLookups).toEqual([])
      expect(mintBodies).toEqual([])
    })

    it('names the installation as a remedy only when the owner has a live installation this organization claimed', async () => {
      const { svc } = harness({
        rows: [],
        installationsByAccount: {
          acme: installation(),
          'example-co': installation({ id: 'row-2', installationId: 43n, suspendedAt: new Date(1) })
        }
      })
      const remedy = "add it under Additional repositories in the agent's workspace settings"

      // A scratch agent: no workspace owner makes the probe legitimate, so these are first refusals.
      await expect(svc.mintForAgent(SCRATCH_AGENT, 'd1', CONTENTS, 'acme/tools')).rejects.toThrow(
        `acme/tools is not authorized for this agent — ${remedy}, or authorize its installation${requestCapabilityPointer('github', 'acme/tools')}`
      )
      for (const uncovered of ['evil/repo', 'example-co/lib']) {
        const denied = svc.mintForAgent(SCRATCH_AGENT, 'd1', CONTENTS, uncovered)
        await expect(denied).rejects.toMatchObject({ code: 'SCOPE_DENIED' })
        // The agent is pointed at asking for exactly this repository (capability-requests.md §4.11).
        await expect(denied).rejects.toThrow(`${remedy}${requestCapabilityPointer('github', uncovered)}`)
      }
    })

    it('a suspended, revoked or replaced installation leaves the grant inert', async () => {
      // Suspended, or gone with no reinstall: the grant still names its account, so the denial is a lease one.
      const inert: Array<Record<string, GithubInstallationRecord>> = [
        { acme: installation({ suspendedAt: new Date(1) }) },
        {}
      ]
      for (const installationsByAccount of inert) {
        const { svc, repoLookups } = harness({
          rows: [],
          installationGrants: [installationGrant()],
          installationsByAccount
        })
        await expect(svc.mintForAgent(SCRATCH_AGENT, 'd1', CONTENTS, 'acme/tools')).rejects.toMatchObject({
          code: 'LEASE_DENIED',
          retryable: false
        })
        expect(repoLookups).toEqual([])
      }
      // Reinstalled under a new id: the old grant covers nothing, and the new installation is offered.
      const reinstalled = harness({
        rows: [],
        installationGrants: [installationGrant()],
        installationsByAccount: { acme: installation({ installationId: 99n }) },
        repoRefs: TOOLS
      })
      await expect(reinstalled.svc.mintForAgent(SCRATCH_AGENT, 'd1', CONTENTS, 'acme/tools')).rejects.toThrow(
        `, or authorize its installation${requestCapabilityPointer('github', 'acme/tools')}`
      )
      expect(reinstalled.repoLookups).toEqual([])
    })

    it('refreshes the grant’s projected login from the installation row it minted through', async () => {
      const { svc, updateAccountLogin } = harness({
        rows: [],
        installationGrants: [installationGrant({ accountLogin: 'acme-previous' })],
        repoRefs: TOOLS
      })

      await svc.mintForAgent(AGENT, 'd1', CONTENTS, 'acme/tools')

      expect(updateAccountLogin).toHaveBeenCalledWith('ia-1', 'acme')
    })

    it('the by-id resolver takes the same fallback for reviews, but never for Checks', async () => {
      const { svc } = harness({
        rows: [],
        installationGrants: [installationGrant({ access: 'comment' })],
        installationsByAccount: { acme: installation({ permissions: { pull_requests: 'write', checks: 'write' } }) },
        repoRefs: TOOLS
      })

      await expect(svc.resolveAgentRepoAuthorization(AGENT, 111n, 'acme/tools')).resolves.toMatchObject({
        kind: 'installation',
        repoId: 111n,
        repoFullName: 'acme/tools',
        access: 'comment'
      })
      // A comment tier may COMMENT-review, as a comment-tier row may; approving needs write.
      await expect(svc.validateReviewForAgent(AGENT, 111n, 'acme/tools', 'COMMENT')).resolves.toMatchObject({
        kind: 'installation'
      })
      await expect(svc.validateReviewForAgent(AGENT, 111n, 'acme/tools', 'APPROVE')).rejects.toMatchObject({
        code: 'SCOPE_DENIED'
      })
      // A grant has no per-repository Check cleanup on revoke, so Checks never rest on one.
      const checks = svc.mintChecksForAgent(AGENT, 111n, 'acme/tools')
      await expect(checks).rejects.toMatchObject({ code: 'SCOPE_DENIED' })
      await expect(checks).rejects.toThrow(`workspace settings${requestCapabilityPointer('github', 'acme/tools')}`)
    })
  })
})

describe('GithubService.mintReviewForAgent — persisted installation permission', () => {
  function reviewHarness(permissions: Record<string, string>) {
    const clock = new FakeClock(1_700_000_000_000)
    const mintBodies: Array<Record<string, unknown>> = []
    const installation = {
      id: 'row-1',
      orgId: 'org-a',
      installationId: 42n,
      accountLogin: 'acme',
      accountType: 'Organization',
      repositorySelection: 'all',
      suspendedAt: null,
      revokedAt: null,
      permissions,
      createdAt: new Date(0)
    }
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.includes('/access_tokens')) {
        mintBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return Response.json(
          { token: `ghs_${mintBodies.length}`, expires_at: new Date(clock.now() + 3_600_000).toISOString() },
          { status: 201 }
        )
      }
      if (url.endsWith('/repos/acme/infra')) {
        return Response.json({ id: 123, full_name: 'acme/infra', private: true })
      }
      throw new Error(`unexpected github call: ${url}`)
    }
    const svc = new GithubService({
      cfg: cfg(),
      clock,
      installations: { liveByOrgAndAccount: async () => installation } as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      fetchImpl
    })
    const agent = {
      id: 'agent-1',
      orgId: 'org-a',
      workspaceRepoId: 123n,
      workspace: {
        mode: 'git',
        gitRepo: 'https://github.com/acme/infra',
        credential: { provider: 'github', installationId: 'row-1', access: 'write' }
      }
    } as never
    return { svc, agent, mintBodies }
  }

  it('fails closed for a legacy unknown permission snapshot', async () => {
    const { svc, agent, mintBodies } = reviewHarness({})
    await expect(svc.mintReviewForAgent(agent, 123n, 'acme/infra', 'COMMENT')).rejects.toMatchObject({
      code: 'LEASE_DENIED',
      retryable: false
    })
    // Repo identity metadata may be resolved, but no review-purpose token is minted.
    expect(mintBodies).toHaveLength(1)
  })

  it('mints the review-purpose token only after exact pull_requests:write', async () => {
    const { svc, agent, mintBodies } = reviewHarness({ metadata: 'read', pull_requests: 'write' })
    await expect(svc.mintReviewForAgent(agent, 123n, 'acme/infra', 'APPROVE')).resolves.toMatchObject({
      token: 'ghs_2'
    })
    expect(mintBodies[1]).toMatchObject({
      repository_ids: [123],
      permissions: { metadata: 'read', pull_requests: 'write' }
    })
  })

  // M6 auto-merge: arming merges code, so only write tier + accepted pull_requests:write qualify.
  it('mints the auto-merge token with pull_requests + contents write for a write-tier agent', async () => {
    const { svc, agent, mintBodies } = reviewHarness({ pull_requests: 'write', contents: 'write' })
    await expect(svc.mintAutoMergeForAgent(agent, 123n, 'acme/infra')).resolves.toMatchObject({ token: 'ghs_2' })
    expect(mintBodies[1]).toMatchObject({
      repository_ids: [123],
      permissions: { pull_requests: 'write', contents: 'write' }
    })
    await expect(svc.canArmAutoMerge(agent, 123n, 'acme/infra')).resolves.toBe(true)
  })

  it('refuses auto-merge below write tier and on a missing installation grant, and canArmAutoMerge mirrors it', async () => {
    const readTier = reviewHarness({ pull_requests: 'write', contents: 'write' })
    const readAgent = {
      ...(readTier.agent as Record<string, unknown>),
      workspace: {
        mode: 'git',
        gitRepo: 'https://github.com/acme/infra',
        credential: { provider: 'github', installationId: 'row-1', access: 'read' }
      }
    } as never
    await expect(readTier.svc.mintAutoMergeForAgent(readAgent, 123n, 'acme/infra')).rejects.toMatchObject({
      code: 'SCOPE_DENIED'
    })
    await expect(readTier.svc.canArmAutoMerge(readAgent, 123n, 'acme/infra')).resolves.toBe(false)

    const noGrant = reviewHarness({ pull_requests: 'read' })
    await expect(noGrant.svc.mintAutoMergeForAgent(noGrant.agent, 123n, 'acme/infra')).rejects.toMatchObject({
      code: 'LEASE_DENIED'
    })
    await expect(noGrant.svc.canArmAutoMerge(noGrant.agent, 123n, 'acme/infra')).resolves.toBe(false)
  })
})

describe('GithubService.refreshInstallationFacts', () => {
  it('re-pulls and upserts only an already-claimed installation, then wakes dependents', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const claimed = {
      id: 'row-1',
      orgId: OrgId('org-a'),
      installationId: 42n,
      accountLogin: 'acme',
      accountType: 'Organization',
      repositorySelection: 'all',
      suspendedAt: null,
      revokedAt: null,
      permissions: {},
      createdAt: new Date(0)
    } as GithubInstallationRecord
    const refreshed = { ...claimed, permissions: { checks: 'write' } }
    const upsertFromGithub = vi.fn(async () => refreshed)
    const onInstallationFactsChanged = vi.fn()
    const fetchImpl = vi.fn(async (url: string) => {
      expect(url).toBe('https://api.github.com/app/installations/42')
      return Response.json({
        id: 42,
        account: { login: 'acme', type: 'Organization' },
        repository_selection: 'all',
        suspended_at: null,
        permissions: { checks: 'write' }
      })
    })
    const svc = new GithubService({
      cfg: cfg(),
      clock,
      installations: {
        getByInstallationId: vi.fn(async () => claimed),
        upsertFromGithub,
        markRevokedByInstallationId: vi.fn()
      } as never,
      installState: { put: async () => {}, consume: async () => true },
      onInstallationFactsChanged,
      signingSecret: 'p'.repeat(32),
      fetchImpl
    })

    await expect(svc.refreshInstallationFacts(42n)).resolves.toEqual(refreshed)

    expect(upsertFromGithub).toHaveBeenCalledWith(
      'org-a',
      expect.objectContaining({ installationId: 42n, permissions: { checks: 'write' } })
    )
    expect(onInstallationFactsChanged).toHaveBeenCalledWith(42n, 'org-a')
  })

  it('never auto-claims an unknown installation id', async () => {
    const fetchImpl = vi.fn()
    const svc = new GithubService({
      cfg: cfg(),
      clock: new FakeClock(1_700_000_000_000),
      installations: { getByInstallationId: vi.fn(async () => null) } as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      fetchImpl
    })

    await expect(svc.refreshInstallationFacts(42n)).resolves.toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('refreshes a stale permission snapshot before minting a Checks token', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const claimed = {
      id: 'row-1',
      orgId: OrgId('org-a'),
      installationId: 42n,
      accountLogin: 'acme',
      accountType: 'Organization',
      repositorySelection: 'all',
      suspendedAt: null,
      revokedAt: null,
      // checks:write alone is insufficient: the reporter also needs exact
      // pull_requests:read for the live commit -> PR association barrier.
      permissions: { checks: 'write' },
      createdAt: new Date(0)
    } as GithubInstallationRecord
    const refreshed = { ...claimed, permissions: { checks: 'write', pull_requests: 'read' } }
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/app/installations/42')) {
        return Response.json({
          id: 42,
          account: { login: 'acme', type: 'Organization' },
          repository_selection: 'all',
          suspended_at: null,
          permissions: { checks: 'write', pull_requests: 'read' }
        })
      }
      if (url.endsWith('/app/installations/42/access_tokens')) {
        return Response.json(
          { token: 'ghs_checks', expires_at: new Date(clock.now() + 3_600_000).toISOString() },
          { status: 201 }
        )
      }
      throw new Error(`unexpected github call: ${url}`)
    })
    const svc = new GithubService({
      cfg: cfg(),
      clock,
      installations: {
        getByInstallationId: vi.fn(async () => claimed),
        upsertFromGithub: vi.fn(async () => refreshed),
        markRevokedByInstallationId: vi.fn()
      } as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      fetchImpl
    })
    vi.spyOn(svc, 'resolveAgentRepoAuthorization').mockResolvedValue({
      kind: 'workspace',
      repoId: 123n,
      repoFullName: 'acme/repo',
      access: 'write',
      installation: claimed
    })

    await expect(svc.mintChecksForAgent({ id: 'agent-1' } as never, 123n, 'acme/repo')).resolves.toMatchObject({
      cred: { token: 'ghs_checks' },
      resolved: { installation: { permissions: { checks: 'write', pull_requests: 'read' } } }
    })
  })
})

describe('TokenBucket', () => {
  it('caps bursts per key and refills over time', () => {
    const clock = new FakeClock(0)
    const bucket = new TokenBucket(3, 1, clock) // 3 burst, 1/s refill
    expect(bucket.take('d1')).toBe(true)
    expect(bucket.take('d1')).toBe(true)
    expect(bucket.take('d1')).toBe(true)
    expect(bucket.take('d1')).toBe(false)
    expect(bucket.take('d2')).toBe(true) // independent key
    clock.advance(2000)
    expect(bucket.take('d1')).toBe(true)
    expect(bucket.take('d1')).toBe(true)
    expect(bucket.take('d1')).toBe(false)
  })
})

describe('GithubService mint budget', () => {
  const CAPS = ['contents', 'issues', 'pull_requests', 'actions'] as const
  // Eleven capability sets, each its own cache entry and so its own real mint.
  const DISTINCT = Array.from({ length: 11 }, (_, i) => CAPS.filter((_, bit) => ((i + 1) >> bit) & 1))

  function budgetHarness(githubAppId: string | null = null) {
    const clock = new FakeClock(1_700_000_000_000)
    let mints = 0
    const fetchImpl = async () => {
      mints += 1
      return Response.json(
        { token: `ghs_${mints}`, expires_at: new Date(clock.now() + 3_600_000).toISOString() },
        { status: 201 }
      )
    }
    const installation = {
      id: 'row-1',
      orgId: 'org-a',
      installationId: 42n,
      accountLogin: 'acme',
      accountType: 'Organization',
      repositorySelection: 'all',
      githubAppId,
      suspendedAt: null,
      revokedAt: null,
      createdAt: new Date(0)
    }
    const svc = new GithubService({
      cfg: cfg(),
      clock,
      installations: { get: async () => installation, liveByOrgAndAccount: async () => installation } as never,
      installState: { put: async () => {}, consume: async () => true },
      signingSecret: 'p'.repeat(32),
      fetchImpl
    })
    // Each agent has its own repository, so no agent's mint is answered from another's cache entry.
    const agentNo = (n: number) =>
      ({
        id: `agent-${n}`,
        orgId: 'org-a',
        githubAppId,
        workspace: {
          mode: 'git',
          gitRepo: `https://github.com/acme/repo-${n}`,
          credential: { provider: 'github', installationId: 'row-1', access: 'write' }
        }
      }) as never
    const coldStart = async (n: number) => {
      for (const caps of DISTINCT.slice(0, 10)) await svc.mintForAgent(agentNo(n), 'd1', caps)
    }
    return { svc, agent: agentNo(1), agentNo, coldStart, mints: () => mints }
  }

  it('charges only real GitHub mints, never a grant the cache or an in-flight mint answers', async () => {
    const { svc, agent, mints } = budgetHarness()
    // Daemon retransmits of one request arrive while its mint is in flight.
    await Promise.all(Array.from({ length: 12 }, () => svc.mintForAgent(agent, 'd1')))
    for (let i = 0; i < 12; i++) await svc.mintForAgent(agent, 'd1')
    expect(mints()).toBe(1)
  })

  it("refuses an agent's real mints past its burst, and leaves the next agent on that daemon its own", async () => {
    const { svc, agentNo, coldStart, mints } = budgetHarness()
    await coldStart(1)
    await expect(svc.mintForAgent(agentNo(1), 'd1', DISTINCT[10])).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
      bucketKey: 'daemon:d1:agent:agent-1'
    })
    expect(mints()).toBe(10)
    await coldStart(2)
    expect(mints()).toBe(20)
  })

  it('bounds an org on the built-in App across its agents, and a refused mint spends nothing', async () => {
    const { svc, agentNo, coldStart, mints } = budgetHarness()
    for (let n = 1; n <= 6; n++) await coldStart(n)
    expect(mints()).toBe(60)
    // Were a refusal to spend the agent's own budget, the eleventh would name that bucket instead.
    for (const caps of DISTINCT) {
      await expect(svc.mintForAgent(agentNo(7), 'd1', caps)).rejects.toMatchObject({
        code: 'RATE_LIMITED',
        bucketKey: 'org:org-a'
      })
    }
    expect(mints()).toBe(60)
  })

  it('charges no org budget for an installation its own organization App signs', async () => {
    const { coldStart, mints } = budgetHarness('app-own')
    for (let n = 1; n <= 7; n++) await coldStart(n)
    expect(mints()).toBe(70)
  })
})
