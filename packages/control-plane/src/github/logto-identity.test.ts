/**
 * Unit tests for LogtoIdentityService's access-triggered refresh-ahead (fake
 * fetch — no Docker, no network). A cache hit past half of the lease it ran
 * under answers from cache and renews the entry through a background lookup on
 * the shared in-flight dedupe and epoch fence; the leases themselves stay hard
 * for first-ever and idle-return reads. The identity projections are covered
 * by `slack-identity.test.ts`, the GitHub login half and the unlink writes by
 * `user-authz.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest'
import { FakeClock } from '../../test/fakes/fake-clock.js'
import type { SocialIdentityMutationGate } from '../persistence/ports.js'
import { LogtoIdentityService } from './logto-identity.js'

const MGMT = { endpoint: 'https://t.logto.app', appId: 'app', appSecret: 'sec', resource: 'https://t.logto.app/api' }
const MUTATIONS: SocialIdentityMutationGate = {
  runExclusive: async (_oidcSubject, mutation) => mutation()
}

it('resolves only the linked Microsoft object and refreshes it at a repository authorization gate', async () => {
  const objectId = '00000000-0000-4000-8000-0000000000a2'
  const users: Record<string, unknown> = {
    subject: { identities: { azuread: { userId: objectId, details: { rawData: { mail: 'alex@example.test' } } } } }
  }
  const fake = fakeLogto(users)
  const service = new LogtoIdentityService(MGMT, new FakeClock(1_800_000_000_000), MUTATIONS, fake.fetchImpl)
  expect(await service.microsoftIdentityFor('subject')).toEqual({ objectId, email: 'alex@example.test' })
  users.subject = { primaryEmail: 'alex@example.test', identities: { google: { userId: objectId } } }
  expect(await service.microsoftIdentityFor('subject', 0)).toBeNull()
})

it('binds GitLab numeric identities to the verified OIDC issuer and invalidates on unlink', async () => {
  const issuer = 'https://gitlab.example.test/prefix'
  const users = {
    subject: {
      identities: {
        gitlab: { userId: '42', details: { rawData: { sub: '42', iss: issuer } } },
        google: { userId: 'google-user' }
      }
    }
  }
  const fake = fakeLogto(users, {
    onDelete: () => {
      delete (users.subject.identities as Record<string, unknown>).gitlab
    }
  })
  const service = new LogtoIdentityService(MGMT, new FakeClock(1_800_000_000_000), MUTATIONS, fake.fetchImpl)
  expect(await service.gitlabUserIdFor('subject', issuer)).toBe('42')
  expect(await service.gitlabUserIdFor('subject', 'https://other.example.test')).toBeNull()
  await service.unlinkSocialIdentity('subject', 'gitlab')
  expect(await service.gitlabUserIdFor('subject', issuer)).toBeNull()
})

describe('LogtoIdentityService.signInBasis', () => {
  const users: Record<string, unknown> = {
    social: { identities: { github: { userId: '1' } } },
    sso: { identities: {}, ssoIdentities: [{ issuer: 'https://idp.example.test' }] },
    bare: { identities: {}, ssoIdentities: [] },
    mail: { identities: {}, ssoIdentities: [], primaryEmail: 'Member@Example.test' }
  }
  const service = (acceptsSignInAddress?: (email: string) => boolean | Promise<boolean>) => {
    const urls: string[] = []
    const fetchImpl: FetchImpl = async (url) => {
      if (url.endsWith('/oidc/token')) return Response.json({ access_token: 'tok', expires_in: 3600 })
      urls.push(url)
      const user = users[decodeURIComponent(new URL(url).pathname.split('/').pop()!)]
      if (!user) return new Response('{}', { status: 404 })
      const { ssoIdentities, ...rest } = user as { ssoIdentities?: unknown }
      return Response.json(url.includes('includeSsoIdentities=true') ? user : rest)
    }
    return {
      svc: new LogtoIdentityService(MGMT, new FakeClock(0), MUTATIONS, fetchImpl, undefined, {
        ...(acceptsSignInAddress ? { acceptsSignInAddress } : {})
      }),
      urls
    }
  }

  it('admits an account that holds only an address when a sign-in link is sent to that address', async () => {
    expect(await service().svc.signInBasis('mail')).toBeNull()
    const accepts = vi.fn((email: string) => email.endsWith('@Example.test'))
    const { svc } = service(accepts)
    expect(await svc.signInBasis('mail')).toEqual({ address: 'member@example.test' })
    expect(accepts).toHaveBeenCalledWith('Member@Example.test')
    expect(await svc.signInBasis('bare')).toBeNull()
    // An address the identity service verified on its own, outside what a link is sent to, is still no sign-in.
    expect(await service(() => false).svc.signInBasis('mail')).toBeNull()
    // The answer may need a lookup; a pending one is never taken for yes.
    expect(await service(async () => false).svc.signInBasis('mail')).toBeNull()
    expect(await service(async () => true).svc.signInBasis('mail')).toEqual({ address: 'member@example.test' })
    expect(await svc.primaryEmailFor('mail')).toBe('member@example.test')
  })

  it('never takes an account with an SSO identity for one that signs in by its address', async () => {
    users.both = {
      identities: {},
      ssoIdentities: [{ issuer: 'https://idp.example.test' }],
      primaryEmail: 'a@example.test'
    }
    expect(await service(() => true).svc.signInBasis('both')).toBe('identity')
  })

  it('finds an account by its own address, matched whole and whatever its case', async () => {
    const asked: string[] = []
    const fetchImpl: FetchImpl = async (url) => {
      if (url.endsWith('/oidc/token')) return Response.json({ access_token: 'tok', expires_in: 3600 })
      const query = new URL(url).searchParams
      asked.push(`${query.get('search.primaryEmail')} ${query.get('mode.primaryEmail')}`)
      // An identity service that ignored the filter would answer with accounts that do not hold the address.
      return Response.json(
        query.get('search.primaryEmail') === 'member@example.test'
          ? [{ primaryEmail: 'Member@Example.test' }]
          : [{ primaryEmail: 'someone-else@example.test' }]
      )
    }
    const svc = new LogtoIdentityService(MGMT, new FakeClock(0), MUTATIONS, fetchImpl)
    expect(await svc.holdsPrimaryEmail('member@example.test')).toBe(true)
    expect(await svc.holdsPrimaryEmail('nobody@example.test')).toBe(false)
    expect(asked).toEqual(['member@example.test exact', 'nobody@example.test exact'])
  })

  it('reads an account’s addresses past the cache, so a method unlinked a moment ago is gone from them', async () => {
    let user: Record<string, unknown> = {
      primaryEmail: 'First@Example.test',
      identities: { google: { userId: 'g1', details: { email: 'Second@Example.test' } } }
    }
    const fetchImpl: FetchImpl = async (url) =>
      url.endsWith('/oidc/token') ? Response.json({ access_token: 'tok', expires_in: 3600 }) : Response.json(user)
    const svc = new LogtoIdentityService(MGMT, new FakeClock(0), MUTATIONS, fetchImpl)
    // Warm the cache the other reads answer from.
    expect(await svc.socialEmailsFor('sub-1')).toEqual([{ target: 'google', email: 'second@example.test' }])
    user = { primaryEmail: 'first@example.test', identities: {} }
    expect(await svc.socialEmailsFor('sub-1')).toHaveLength(1)
    expect(await svc.signInAddressesNow('sub-1')).toEqual({ primaryEmail: 'first@example.test', social: [] })
  })

  it('admits a linked social account from the cached user alone', async () => {
    const { svc, urls } = service()
    expect(await svc.signInBasis('social')).toBe('identity')
    expect(urls).toEqual(['https://t.logto.app/api/users/social'])
  })

  it('admits an SSO-only account and refuses one with no linked identity', async () => {
    const { svc } = service()
    expect(await svc.signInBasis('sso')).toBe('identity')
    expect(await svc.signInBasis('bare')).toBeNull()
    expect(await svc.signInBasis('missing')).toBeNull()
  })

  it('throws on an upstream failure instead of answering', async () => {
    const fetchImpl: FetchImpl = async (url) =>
      url.endsWith('/oidc/token')
        ? Response.json({ access_token: 'tok', expires_in: 3600 })
        : new Response('{}', { status: 502 })
    const svc = new LogtoIdentityService(MGMT, new FakeClock(0), MUTATIONS, fetchImpl)
    await expect(svc.signInBasis('social')).rejects.toThrow('logto user lookup failed: 502')
  })
})

describe('LogtoIdentityService.createOneTimeToken', () => {
  const svcWith = (answer: () => Response) => {
    const calls: { url: string; body: unknown }[] = []
    const fetchImpl: FetchImpl = async (url, init) => {
      if (url.endsWith('/oidc/token')) return Response.json({ access_token: 'tok', expires_in: 3600 })
      calls.push({ url, body: JSON.parse(String(init?.body)) })
      return answer()
    }
    return { svc: new LogtoIdentityService(MGMT, new FakeClock(0), MUTATIONS, fetchImpl), calls }
  }

  it('asks the identity service for a token bound to the address', async () => {
    const { svc, calls } = svcWith(() => Response.json({ token: 'one-time' }, { status: 201 }))
    expect(await svc.createOneTimeToken('member@example.test', 600)).toBe('one-time')
    expect(calls).toEqual([
      { url: 'https://t.logto.app/api/one-time-tokens', body: { email: 'member@example.test', expiresIn: 600 } }
    ])
  })

  it('throws when the identity service refuses or returns no token', async () => {
    await expect(
      svcWith(() => new Response('{}', { status: 500 })).svc.createOneTimeToken('member@example.test', 600)
    ).rejects.toThrow('create one-time token failed: 500')
    await expect(svcWith(() => Response.json({})).svc.createOneTimeToken('member@example.test', 600)).rejects.toThrow(
      'logto returned no one-time token'
    )
  })
})

describe('LogtoIdentityService SSO display reads', () => {
  const setup = () => {
    const urls: string[] = []
    const user = {
      identities: {},
      ssoIdentities: [
        { ssoConnectorId: 'c1', issuer: 'https://idp.example.test', detail: { email: 'alex@acme.example', sub: 'x' } },
        { ssoConnectorId: 'c2', issuer: 'https://idp.example.test', detail: {} },
        { issuer: 'https://idp.example.test' }
      ]
    }
    const fetchImpl: FetchImpl = async (url) => {
      if (url.endsWith('/oidc/token')) return Response.json({ access_token: 'tok', expires_in: 3600 })
      urls.push(url)
      if (url.includes('/api/sso-connectors/c1')) return Response.json({ branding: { displayName: 'Acme IdP' } })
      if (url.includes('/api/sso-connectors/')) return new Response('{}', { status: 404 })
      return url.includes('/api/users/sso') ? Response.json(user) : new Response('{}', { status: 404 })
    }
    return { svc: new LogtoIdentityService(MGMT, new FakeClock(0), MUTATIONS, fetchImpl), urls }
  }

  it('keeps only the connector and address, and serves repeat reads from cache until a refresh', async () => {
    const { svc, urls } = setup()
    const expected = [{ connectorId: 'c1', email: 'alex@acme.example' }, { connectorId: 'c2' }]
    expect(await svc.ssoIdentitiesFor('sso')).toEqual(expected)
    expect(await svc.ssoIdentitiesFor('sso')).toEqual(expected)
    expect(urls).toEqual(['https://t.logto.app/api/users/sso?includeSsoIdentities=true'])
    svc.forgetUser('sso')
    await svc.ssoIdentitiesFor('sso')
    expect(urls).toHaveLength(2)
    // A fresh read goes upstream past a live entry.
    expect(await svc.ssoIdentitiesFor('sso', true)).toEqual(expected)
    expect(urls).toHaveLength(3)
    expect(await svc.ssoIdentitiesFor('missing')).toEqual([])
  })

  it("reads a connector's display name once and answers null for one that is gone", async () => {
    const { svc, urls } = setup()
    expect(await svc.ssoConnectorNameFor('c1')).toBe('Acme IdP')
    expect(await svc.ssoConnectorNameFor('c1')).toBe('Acme IdP')
    expect(await svc.ssoConnectorNameFor('gone')).toBeNull()
    expect(urls).toHaveLength(2)
  })
})

describe('LogtoIdentityService rejected management token', () => {
  const AUTH = { ...MGMT, endpoint: 'https://auth.example.test', resource: 'https://auth.example.test/api' }
  // Issues tok-1, tok-2, … and answers a management call by the bearer it carries.
  const setup = (answer: (bearer: string) => Response) => {
    const bearers: string[] = []
    let issued = 0
    const fetchImpl: FetchImpl = async (url, init) => {
      if (url.endsWith('/oidc/token')) return Response.json({ access_token: `tok-${++issued}`, expires_in: 3600 })
      const bearer = new Headers(init?.headers).get('authorization')!.replace('Bearer ', '')
      bearers.push(bearer)
      return answer(bearer)
    }
    const svc = new LogtoIdentityService(AUTH, new FakeClock(0), MUTATIONS, fetchImpl)
    return { svc, bearers, issued: () => issued }
  }
  const user = () => Response.json({ identities: { github: { userId: '1' } } })
  const rejected = () => new Response('{}', { status: 401 })

  it('refetches the token once and retries the call when the cached token is rejected', async () => {
    const { svc, bearers, issued } = setup((bearer) => (bearer === 'tok-1' ? rejected() : user()))
    expect(await svc.signInBasis('subject')).toBe('identity')
    expect(bearers).toEqual(['tok-1', 'tok-2'])
    // The replacement token is cached, so the next call neither refetches nor retries.
    expect(await svc.signInBasis('other')).toBe('identity')
    expect(bearers).toEqual(['tok-1', 'tok-2', 'tok-2'])
    expect(issued()).toBe(2)
  })

  it('surfaces a 401 that the new token also gets, without a second refetch', async () => {
    const { svc, bearers, issued } = setup(rejected)
    await expect(svc.signInBasis('subject')).rejects.toThrow('logto user lookup failed: 401')
    expect(bearers).toEqual(['tok-1', 'tok-2'])
    expect(issued()).toBe(2)
  })

  it('keeps the cached token on a failure other than 401', async () => {
    const { svc, bearers, issued } = setup(() => new Response('{}', { status: 502 }))
    await expect(svc.signInBasis('subject')).rejects.toThrow('logto user lookup failed: 502')
    expect(bearers).toEqual(['tok-1'])
    expect(issued()).toBe(1)
  })

  it('shares one refetch between concurrent calls rejected on the same token', async () => {
    const { svc, bearers, issued } = setup((bearer) => (bearer === 'tok-1' ? rejected() : user()))
    expect(await Promise.all([svc.signInBasis('a'), svc.signInBasis('b')])).toEqual(['identity', 'identity'])
    expect(bearers).toEqual(['tok-1', 'tok-1', 'tok-2', 'tok-2'])
    expect(issued()).toBe(2)
  })
})

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>

/** A Logto user with a Slack identity in the given workspace. Synthetic ids. */
function slackUser(teamId = 'T0EXAMPLE1') {
  const rawData = { 'https://slack.com/team_id': teamId, 'https://slack.com/user_id': 'U0EXAMPLE1' }
  return { identities: { slack: { userId: 'U0EXAMPLE1', details: { rawData } } } }
}

/** A Logto user with a GitHub login (plus Google, so an unlink is not blocked
 *  by the last-sign-in-method guard). */
function githubUser(login: string) {
  return { identities: { github: { details: { rawData: { userInfo: { login } } } }, google: { userId: 'g' } } }
}

/** A Logto user with both a Slack and a GitHub identity — one directory read feeds both caches. */
function linkedUser() {
  return { identities: { ...slackUser().identities, ...githubUser('octocat').identities } }
}

/**
 * Fake Logto: one token endpoint + a mutable user directory. Counts user
 * reads, and can PARK the `parkRead`-th of them (1-based) until `release()` —
 * how these tests hold a background refresh in flight. A parked response
 * carries the directory snapshot from when the request ARRIVED, which is what
 * a slow provider response delivers.
 */
function fakeLogto(users: Record<string, unknown>, opts: { parkRead?: number; onDelete?: () => void } = {}) {
  const calls = { user: 0 }
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let arrived!: () => void
  const parkedReadArrived = new Promise<void>((resolve) => (arrived = resolve))
  const fetchImpl: FetchImpl = async (url, init) => {
    if (url.endsWith('/oidc/token')) return Response.json({ access_token: 'tok', expires_in: 3600 })
    if (init?.method === 'DELETE') {
      opts.onDelete?.()
      return new Response(null, { status: 204 })
    }
    calls.user++
    const snapshot = users[decodeURIComponent(url.split('/').pop()!)]
    if (calls.user === opts.parkRead) {
      arrived()
      await gate
    }
    return snapshot ? Response.json(snapshot) : new Response('{}', { status: 404 })
  }
  return { fetchImpl, calls, release: () => release(), parkedReadArrived }
}

const logSpy = () => ({
  debug: vi.fn<(obj: object, msg: string) => void>(),
  info: vi.fn<(obj: object, msg: string) => void>()
})
type SvcLog = ReturnType<typeof logSpy>
const svcOf = (fetchImpl: FetchImpl, clock: FakeClock, log?: SvcLog, opts?: { identityTtlMs?: number }) =>
  new LogtoIdentityService(MGMT, clock, MUTATIONS, fetchImpl, log, opts)

/** Drain a (released) background refresh — the fakes settle in micro/macrotasks,
 *  never on real timers, so a few event-loop turns are enough. */
async function settled(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve))
}

describe('LogtoIdentityService refresh-ahead', () => {
  it('a qualifying hit past the half-lease answers from cache and renews behind the caller', async () => {
    const clock = new FakeClock(0)
    const { fetchImpl, calls, release, parkedReadArrived } = fakeLogto({ 'sub-1': slackUser() }, { parkRead: 2 })
    const svc = svcOf(fetchImpl, clock)

    await svc.slackIdentityFor('sub-1') // the first-ever read blocks — that is the lease speaking
    expect(calls.user).toBe(1)

    // Age 61 s: satisfies the 120 s provider-identity cap, past its 60 s half.
    // The renewal is PARKED upstream, so these resolving proves callers never
    // wait on it — and two triggers coalesce onto ONE in-flight lookup.
    clock.advance(61_000)
    await expect(svc.slackIdentityFor('sub-1')).resolves.toMatchObject({ teamId: 'T0EXAMPLE1' })
    await expect(svc.slackIdentityFor('sub-1')).resolves.toMatchObject({ teamId: 'T0EXAMPLE1' })
    await parkedReadArrived
    expect(calls.user).toBe(2)

    release()
    await settled()
    expect(calls.user).toBe(2)

    // The refresh renewed fetchedAt: this read sits 120 s past the ORIGINAL
    // fetch (a blocking miss before this change) but 59 s past the renewal —
    // a quiet cache hit, no third lookup.
    clock.advance(59_000)
    await expect(svc.slackIdentityFor('sub-1')).resolves.toMatchObject({ teamId: 'T0EXAMPLE1' })
    expect(calls.user).toBe(2)
  })

  it('a read past the full lease still blocks and fetches — the lease stays hard', async () => {
    const clock = new FakeClock(0)
    const users: Record<string, unknown> = { 'sub-1': slackUser('T0BEFORE00') }
    const { fetchImpl, calls } = fakeLogto(users)
    const svc = svcOf(fetchImpl, clock)

    await svc.slackIdentityFor('sub-1')
    clock.advance(120_001) // idle return: the entry can no longer satisfy the 120 s cap
    users['sub-1'] = slackUser('T0AFTER000')

    // Served-then-refreshed would hand back the stale workspace; blocking does not.
    await expect(svc.slackIdentityFor('sub-1')).resolves.toMatchObject({ teamId: 'T0AFTER000' })
    expect(calls.user).toBe(2)
  })

  it('a display read (no caller cap) refreshes against its own 10 min lease, not the 120 s one', async () => {
    const clock = new FakeClock(0)
    const { fetchImpl, calls } = fakeLogto({ 'sub-1': slackUser() })
    const svc = svcOf(fetchImpl, clock)

    await svc.socialAccountFor('sub-1')
    clock.advance(61_000) // far past the identity half-lease, nowhere near half of 10 min
    await svc.socialAccountFor('sub-1')
    await settled()
    expect(calls.user).toBe(1)

    clock.advance(240_000) // age 301 s — past half of the 10 min positive TTL
    await svc.socialAccountFor('sub-1')
    await settled()
    expect(calls.user).toBe(2)
  })

  it('forgetUser racing an in-flight background refresh keeps the refreshed result out of the cache', async () => {
    const clock = new FakeClock(0)
    const users: Record<string, unknown> = { 'sub-1': slackUser('T0BEFORE00') }
    const { fetchImpl, calls, release, parkedReadArrived } = fakeLogto(users, { parkRead: 2 })
    const svc = svcOf(fetchImpl, clock)

    await svc.slackIdentityFor('sub-1')
    clock.advance(61_000)
    await svc.slackIdentityFor('sub-1') // serves the cache, parks the background refresh
    await parkedReadArrived

    // While the refresh is parked holding a PRE-change snapshot, the identity
    // changes at the provider and the console announces it (forgetUser).
    users['sub-1'] = slackUser('T0AFTER000')
    svc.forgetUser('sub-1')
    release()
    await settled()

    // The refresh settled after the invalidation, so the epoch fence dropped
    // its result; the next read fetches and sees the post-change world.
    await expect(svc.slackIdentityFor('sub-1')).resolves.toMatchObject({ teamId: 'T0AFTER000' })
    expect(calls.user).toBe(3)
  })

  it('an unlink invalidation racing a background login refresh wins — the stale login never returns', async () => {
    const clock = new FakeClock(0)
    const users: Record<string, unknown> = { 'sub-1': githubUser('octocat') }
    const { fetchImpl, calls, release, parkedReadArrived } = fakeLogto(users, {
      parkRead: 2,
      onDelete: () => (users['sub-1'] = { identities: { google: { userId: 'g' } } })
    })
    const svc = svcOf(fetchImpl, clock)

    await expect(svc.githubLoginFor('sub-1', 120_000)).resolves.toBe('octocat')
    clock.advance(61_000)
    // Qualifying hit under the caller's 120 s cap — parks the background refresh.
    await expect(svc.githubLoginFor('sub-1', 120_000)).resolves.toBe('octocat')
    await parkedReadArrived

    // The unlink's own read/check/delete passes the gate (only read #2 parks)
    // and lands its invalidation while the refresh is still in flight.
    await svc.unlinkSocialIdentity('sub-1', 'github')
    release()
    await settled()

    // The parked refresh carried the pre-unlink login; the fence kept it out,
    // so the next read fetches the post-unlink account.
    await expect(svc.githubLoginFor('sub-1', 120_000)).resolves.toBeNull()
    expect(calls.user).toBe(4)
  })

  it('a negative entry refreshes ahead too, flipping to the just-linked login without a blocking read', async () => {
    const clock = new FakeClock(0)
    const users: Record<string, unknown> = {}
    const { fetchImpl, calls } = fakeLogto(users)
    const svc = svcOf(fetchImpl, clock)

    await expect(svc.githubLoginFor('sub-1', 120_000)).resolves.toBeNull() // 404 → negative entry
    expect(calls.user).toBe(1)

    // 31 s: inside the 60 s negative window, past ITS half — the negative TTL,
    // tighter than the caller's 120 s cap, is the lease that counts here. The
    // hit itself still answers null: refresh-ahead does not shorten (or
    // extend) what the negative lease promises.
    clock.advance(31_000)
    users['sub-1'] = githubUser('late')
    await expect(svc.githubLoginFor('sub-1', 120_000)).resolves.toBeNull()
    await settled()
    expect(calls.user).toBe(2)

    // The background refresh replaced the miss with the just-linked login.
    await expect(svc.githubLoginFor('sub-1', 120_000)).resolves.toBe('late')
    expect(calls.user).toBe(2)
  })
})

describe('LogtoIdentityService widened identity lease (SESSION_ACCESS_IDENTITY_TTL_SEC)', () => {
  const HOUR = 3_600_000

  it('serves a 15-minute-old entry without an upstream fetch — the positive TTL widens with the lease', async () => {
    const clock = new FakeClock(0)
    const { fetchImpl, calls } = fakeLogto({ 'sub-1': slackUser() })
    const svc = svcOf(fetchImpl, clock, undefined, { identityTtlMs: HOUR })

    await svc.slackIdentityFor('sub-1')
    expect(calls.user).toBe(1)

    // Age 15 min: past the 10 min display TTL that used to expire the entry —
    // had only the caller cap moved, this read would block on Logto.
    clock.advance(15 * 60_000)
    await expect(svc.slackIdentityFor('sub-1')).resolves.toMatchObject({ teamId: 'T0EXAMPLE1' })
    await settled()
    expect(calls.user).toBe(1)
  })

  it('refresh-ahead fires past half of the widened lease', async () => {
    const clock = new FakeClock(0)
    const { fetchImpl, calls } = fakeLogto({ 'sub-1': slackUser() })
    const svc = svcOf(fetchImpl, clock, undefined, { identityTtlMs: HOUR })

    await svc.slackIdentityFor('sub-1')
    clock.advance(HOUR / 2 + 1_000) // past half of the 1 h lease — renews behind the caller
    await expect(svc.slackIdentityFor('sub-1')).resolves.toMatchObject({ teamId: 'T0EXAMPLE1' })
    await settled()
    expect(calls.user).toBe(2)

    clock.advance(29 * 60_000) // 29 min past the renewal: under its half-lease, a quiet hit
    await expect(svc.slackIdentityFor('sub-1')).resolves.toMatchObject({ teamId: 'T0EXAMPLE1' })
    expect(calls.user).toBe(2)

    clock.advance(HOUR) // past the full lease since the renewal — the idle return still blocks
    await svc.slackIdentityFor('sub-1')
    expect(calls.user).toBe(3)
  })

  it('the epoch fence still drops entries immediately regardless of the lease', async () => {
    const clock = new FakeClock(0)
    const users: Record<string, unknown> = { 'sub-1': slackUser('T0BEFORE00') }
    const { fetchImpl, calls } = fakeLogto(users)
    const svc = svcOf(fetchImpl, clock, undefined, { identityTtlMs: HOUR })

    await svc.slackIdentityFor('sub-1')
    users['sub-1'] = slackUser('T0AFTER000')
    svc.forgetUser('sub-1') // the in-product link/unlink path — immediacy is NOT lease-bound

    await expect(svc.slackIdentityFor('sub-1')).resolves.toMatchObject({ teamId: 'T0AFTER000' })
    expect(calls.user).toBe(2)
  })

  it('a negative entry still expires at 60 s — a just-linked account shows up fast', async () => {
    const clock = new FakeClock(0)
    const users: Record<string, unknown> = {}
    const { fetchImpl, calls } = fakeLogto(users)
    const svc = svcOf(fetchImpl, clock, undefined, { identityTtlMs: HOUR })

    await expect(svc.githubLoginFor('sub-1', HOUR)).resolves.toBeNull() // 404 → negative entry
    users['sub-1'] = githubUser('late')

    clock.advance(61_000) // past the 60 s negative TTL, nowhere near the 1 h lease
    await expect(svc.githubLoginFor('sub-1', HOUR)).resolves.toBe('late')
    expect(calls.user).toBe(2)
  })
})

describe('LogtoIdentityService.ensureIdentityFresh (cold-visit warm trigger)', () => {
  it('cold caches: one background lookup per cache, then capped reads serve without blocking', async () => {
    const clock = new FakeClock(0)
    const log = logSpy()
    const { fetchImpl, calls } = fakeLogto({ 'sub-1': linkedUser() })
    const svc = svcOf(fetchImpl, clock, log)

    svc.ensureIdentityFresh('sub-1')
    await settled()
    // One lookup per cache — users and logins read the same Logto resource.
    expect(calls.user).toBe(2)
    expect(log.debug).toHaveBeenCalledWith(
      { sub: 'sub-1', users: true, logins: true },
      'logto identity warm-ahead fired'
    )

    // The session path finds both caches fresh: no further fetch, no cold-block line.
    await expect(svc.slackIdentityFor('sub-1')).resolves.toMatchObject({ teamId: 'T0EXAMPLE1' })
    await expect(svc.feishuIdentitiesFor('sub-1')).resolves.toEqual([])
    await expect(svc.githubLoginFor('sub-1', 120_000)).resolves.toBe('octocat')
    expect(calls.user).toBe(2)
    expect(log.info).not.toHaveBeenCalled()
  })

  it('fires only when an entry is missing or past half of the 120 s cap', async () => {
    const clock = new FakeClock(0)
    const log = logSpy()
    const { fetchImpl, calls } = fakeLogto({ 'sub-1': linkedUser() })
    const svc = svcOf(fetchImpl, clock, log)

    svc.ensureIdentityFresh('sub-1')
    await settled()
    expect(calls.user).toBe(2)

    log.debug.mockClear()
    clock.advance(59_000) // age 59 s — under half of the cap, both entries quiet
    svc.ensureIdentityFresh('sub-1')
    await settled()
    expect(calls.user).toBe(2)
    expect(log.debug).not.toHaveBeenCalled()

    clock.advance(2_000) // age 61 s — fresh by the 10 min TTL, due against the 120 s cap's half
    svc.ensureIdentityFresh('sub-1')
    await settled()
    expect(calls.user).toBe(4)
    expect(log.debug).toHaveBeenCalledWith(
      { sub: 'sub-1', users: true, logins: true },
      'logto identity warm-ahead fired'
    )
  })

  it('concurrent triggers and a blocking read coalesce onto one in-flight lookup', async () => {
    const clock = new FakeClock(0)
    const log = logSpy()
    const { fetchImpl, calls, release, parkedReadArrived } = fakeLogto({ 'sub-1': linkedUser() }, { parkRead: 2 })
    const svc = svcOf(fetchImpl, clock, log)

    // Read 1 — a genuine cold block on the logins cache, counted.
    await expect(svc.githubLoginFor('sub-1', 120_000)).resolves.toBe('octocat')
    expect(log.info).toHaveBeenCalledWith({ sub: 'sub-1', cache: 'logins' }, 'logto identity blocking fetch')

    clock.advance(10_000) // logins young → the trigger has only the users cache to warm
    svc.ensureIdentityFresh('sub-1') // parks upstream as read 2
    await parkedReadArrived
    svc.ensureIdentityFresh('sub-1') // users in flight, logins young — nothing new fires

    const read = svc.slackIdentityFor('sub-1') // joins the parked lookup
    release()
    await expect(read).resolves.toMatchObject({ teamId: 'T0EXAMPLE1' })
    await settled()
    expect(calls.user).toBe(2)
    // The joiner found the warm's lookup in flight — never counted as a cold block.
    expect(log.info).toHaveBeenCalledTimes(1)
  })

  it('forgetUser racing a warm-fired lookup keeps its result out of the cache', async () => {
    const clock = new FakeClock(0)
    const users: Record<string, unknown> = { 'sub-1': linkedUser() }
    const { fetchImpl, calls, release, parkedReadArrived } = fakeLogto(users, { parkRead: 2 })
    const svc = svcOf(fetchImpl, clock)

    await svc.githubLoginFor('sub-1', 120_000) // read 1 — leaves only the users cache cold
    clock.advance(10_000)
    svc.ensureIdentityFresh('sub-1') // fires the users lookup; parks as read 2
    await parkedReadArrived

    // The identity changes at the provider and the console announces it while the
    // warm's lookup is still in flight holding the pre-change snapshot.
    users['sub-1'] = slackUser('T0AFTER000')
    svc.forgetUser('sub-1')
    release()
    await settled()

    // The epoch fence dropped the parked result — the next read sees the new world.
    await expect(svc.slackIdentityFor('sub-1')).resolves.toMatchObject({ teamId: 'T0AFTER000' })
    expect(calls.user).toBe(3)
  })

  it('a failing warm is swallowed: debug-logged, nothing thrown', async () => {
    const clock = new FakeClock(0)
    const log = logSpy()
    const failing: FetchImpl = async () => {
      throw new Error('logto unreachable')
    }
    const svc = svcOf(failing, clock, log)

    expect(() => svc.ensureIdentityFresh('sub-1')).not.toThrow()
    await settled()
    expect(log.debug).toHaveBeenCalledWith(
      expect.objectContaining({ sub: 'sub-1' }),
      'logto refresh-ahead lookup failed'
    )
  })

  it('counts a capped read blocking on a cold cache; display reads and warmed reads are quiet', async () => {
    const clock = new FakeClock(0)
    const log = logSpy()
    const { fetchImpl } = fakeLogto({ 'sub-1': linkedUser() })
    const svc = svcOf(fetchImpl, clock, log)

    await svc.socialAccountFor('sub-1') // display read (no cap): cold, but not the authorization path
    expect(log.info).not.toHaveBeenCalled()

    await svc.githubLoginFor('sub-1', 120_000) // capped read on a cold logins cache
    expect(log.info).toHaveBeenCalledWith({ sub: 'sub-1', cache: 'logins' }, 'logto identity blocking fetch')

    await svc.slackIdentityFor('sub-1') // users cache already warm from the display read
    expect(log.info).toHaveBeenCalledTimes(1)
  })
})

describe('LogtoIdentityService subject-cache bounds', () => {
  it('evicts the least-recently-written subject past the cap instead of growing forever', async () => {
    const clock = new FakeClock(0)
    const { fetchImpl, calls } = fakeLogto({}) // every subject 404s — tiny negative entries
    const svc = svcOf(fetchImpl, clock)

    for (let i = 0; i <= 10_000; i++) await svc.githubLoginFor(`sub-${i}`, 120_000)
    expect(calls.user).toBe(10_001)

    await svc.githubLoginFor('sub-10000', 120_000) // most recent write — still resident
    expect(calls.user).toBe(10_001)
    await svc.githubLoginFor('sub-0', 120_000) // the one evicted entry refetches
    expect(calls.user).toBe(10_002)
  })
})

describe('LogtoIdentityService.googleAccountIdFor (google-chat-integration.md §10.6)', () => {
  it('reads the Google identity’s provider user id, never the subject', async () => {
    const clock = new FakeClock(0)
    const users: Record<string, unknown> = {
      'sub-1': { identities: { google: { userId: '100000000000000000009' } } },
      'sub-2': slackUser()
    }
    const { fetchImpl, calls } = fakeLogto(users)
    const svc = svcOf(fetchImpl, clock)

    await expect(svc.googleAccountIdFor('sub-1')).resolves.toBe('100000000000000000009')
    await expect(svc.googleAccountIdFor('sub-2')).resolves.toBeNull()
    await expect(svc.googleAccountIdFor('sub-missing')).resolves.toBeNull()
    expect(calls.user).toBe(3)
  })

  it('serves a cached read, and a fresh read sees a just-linked identity', async () => {
    const clock = new FakeClock(0)
    const users: Record<string, unknown> = { 'sub-1': slackUser() }
    const { fetchImpl, calls } = fakeLogto(users)
    const svc = svcOf(fetchImpl, clock)

    await expect(svc.googleAccountIdFor('sub-1')).resolves.toBeNull()
    users['sub-1'] = { identities: { ...slackUser().identities, google: { userId: '100000000000000000009' } } }
    await expect(svc.googleAccountIdFor('sub-1')).resolves.toBeNull()
    expect(calls.user).toBe(1)
    await expect(svc.googleAccountIdFor('sub-1', true)).resolves.toBe('100000000000000000009')
    expect(calls.user).toBe(2)
  })

  it('reads the Google identity’s email, and nothing for a subject without one', async () => {
    const clock = new FakeClock(0)
    const users: Record<string, unknown> = {
      'sub-1': { identities: { google: { userId: '1', details: { email: 'someone@example.test' } } } },
      'sub-2': slackUser()
    }
    const { fetchImpl } = fakeLogto(users)
    const svc = svcOf(fetchImpl, clock)

    await expect(svc.googleAccountEmailFor('sub-1')).resolves.toBe('someone@example.test')
    await expect(svc.googleAccountEmailFor('sub-2')).resolves.toBeNull()
  })
})

describe('LogtoIdentityService.socialEmailsFor', () => {
  it('returns the lower-cased address of each linked social identity with its target', async () => {
    const users: Record<string, unknown> = {
      'sub-1': {
        primaryEmail: 'Someone@Example.Test',
        identities: {
          google: { userId: '1', details: { email: 'Someone@Example.Test' } },
          github: { userId: '2', details: { email: 'someone@example.test' } },
          gitlab: { userId: '3', details: { email: 'other@example.test' } }
        }
      }
    }
    const svc = svcOf(fakeLogto(users).fetchImpl, new FakeClock(0))

    await expect(svc.socialEmailsFor('sub-1')).resolves.toEqual([
      { target: 'google', email: 'someone@example.test' },
      { target: 'github', email: 'someone@example.test' },
      { target: 'gitlab', email: 'other@example.test' }
    ])
  })

  it('never takes the account address, an SSO identity, or a raw profile field as a social address', async () => {
    const users: Record<string, unknown> = {
      'sub-sso': {
        primaryEmail: 'member@example.test',
        ssoIdentities: [{ ssoConnectorId: 'connector-1', detail: { email: 'member@example.test' } }]
      },
      'sub-raw': {
        primaryEmail: 'member@example.test',
        identities: { azuread: { userId: '4', details: { rawData: { mail: 'member@example.test' } } } }
      }
    }
    const svc = svcOf(fakeLogto(users).fetchImpl, new FakeClock(0))

    await expect(svc.socialEmailsFor('sub-sso')).resolves.toEqual([])
    await expect(svc.socialEmailsFor('sub-raw')).resolves.toEqual([])
    await expect(svc.socialEmailsFor('sub-missing')).resolves.toEqual([])
  })
})

describe('subjectsLinkedTo — a chat identity looked up from the chat side', () => {
  const slack = (memberId: string, tenant = 'T0EXAMPLE1') => ({ platform: 'slack', tenant, memberId })

  /** Fake Logto whose user list answers the identity filter, or ignores it when `ignoresFilter`. */
  function directory(users: Record<string, unknown>, opts: { ignoresFilter?: boolean; listStatus?: number } = {}) {
    const lists: URLSearchParams[] = []
    const fetchImpl: FetchImpl = async (url) => {
      if (url.endsWith('/oidc/token')) return Response.json({ access_token: 'tok', expires_in: 3600 })
      const { pathname, searchParams } = new URL(url)
      if (pathname !== '/api/users') {
        const user = users[decodeURIComponent(pathname.split('/').pop()!)]
        return user ? Response.json(user) : new Response('{}', { status: 404 })
      }
      lists.push(searchParams)
      if (opts.listStatus) return new Response('{}', { status: opts.listStatus })
      const target = searchParams.get('identityProvider')!
      const matches = Object.entries(users).filter(
        ([, user]) =>
          opts.ignoresFilter ||
          (user as { identities?: Record<string, { userId?: string }> }).identities?.[target]?.userId ===
            searchParams.get('identityId')
      )
      return Response.json(matches.map(([id]) => ({ id })))
    }
    return { fetchImpl, lists }
  }

  it('asks for the one account holding the identity and confirms it by that account’s own record', async () => {
    const { fetchImpl, lists } = directory({ 'sub-1': slackUser(), 'sub-2': githubUser('octocat') })
    const svc = svcOf(fetchImpl, new FakeClock(0))
    expect(await svc.subjectsLinkedTo(slack('U0EXAMPLE1'))).toEqual(['sub-1'])
    expect(Object.fromEntries(lists[0]!)).toEqual({
      identityType: 'social',
      identityProvider: 'slack',
      identityId: 'U0EXAMPLE1'
    })
    // The same user id in another workspace is somebody else, and an id nobody linked is nobody.
    expect(await svc.subjectsLinkedTo(slack('U0EXAMPLE1', 'T0OTHER000'))).toEqual([])
    expect(await svc.subjectsLinkedTo(slack('U0NOBODY00'))).toEqual([])
  })

  it('reuses an answer within its lease and drops every answer when any account’s links change', async () => {
    const clock = new FakeClock(0)
    const users: Record<string, unknown> = { 'sub-1': slackUser() }
    const { fetchImpl, lists } = directory(users)
    const svc = svcOf(fetchImpl, clock)
    await svc.subjectsLinkedTo(slack('U0EXAMPLE1'))
    await svc.subjectsLinkedTo(slack('U0EXAMPLE1'))
    expect(lists).toHaveLength(1)

    // Unlinked, and the console tells the service: the next read asks again.
    users['sub-1'] = githubUser('octocat')
    svc.forgetUser('sub-1')
    expect(await svc.subjectsLinkedTo(slack('U0EXAMPLE1'))).toEqual([])
    expect(lists).toHaveLength(2)

    // A miss is kept for a minute.
    await svc.subjectsLinkedTo(slack('U0EXAMPLE1'))
    expect(lists).toHaveLength(2)
    clock.advance(60_001)
    await svc.subjectsLinkedTo(slack('U0EXAMPLE1'))
    expect(lists).toHaveLength(3)
  })

  it('maps each platform to where the provider keeps its id, and has no answer where it keeps it in the profile', async () => {
    const { fetchImpl, lists } = directory({})
    const svc = svcOf(fetchImpl, new FakeClock(0))
    const teams = '00000000-0000-4000-8000-0000000000a2'
    await svc.subjectsLinkedTo({ platform: 'googlechat', tenant: 'global', memberId: 'users/1234567' })
    await svc.subjectsLinkedTo({ platform: 'discord', tenant: 'global', memberId: '987654321' })
    await svc.subjectsLinkedTo({ platform: 'msteams', tenant: 'global', memberId: teams })
    expect(lists.map((q) => [q.get('identityProvider'), q.get('identityId')])).toEqual([
      ['google', '1234567'],
      ['discord', '987654321'],
      ['azuread', teams]
    ])
    for (const platform of ['feishu', 'telegram']) {
      expect(await svc.subjectsLinkedTo({ platform, tenant: 'global', memberId: 'x' })).toBeUndefined()
    }
    expect(lists).toHaveLength(3)
  })

  it('has no answer when the provider did not apply the filter, and fails when the provider does', async () => {
    const unfiltered = directory({ 'sub-1': slackUser(), 'sub-2': githubUser('octocat') }, { ignoresFilter: true })
    expect(await svcOf(unfiltered.fetchImpl, new FakeClock(0)).subjectsLinkedTo(slack('U0EXAMPLE1'))).toBeUndefined()
    // One account in the whole directory: the answer still rests on that account's own record.
    const lone = directory({ 'sub-2': githubUser('octocat') }, { ignoresFilter: true })
    expect(await svcOf(lone.fetchImpl, new FakeClock(0)).subjectsLinkedTo(slack('U0EXAMPLE1'))).toEqual([])
    const down = directory({}, { listStatus: 503 })
    await expect(svcOf(down.fetchImpl, new FakeClock(0)).subjectsLinkedTo(slack('U0EXAMPLE1'))).rejects.toMatchObject({
      status: 503,
      retryable: true
    })
  })

  it('scopes Logto oauth2 Mattermost identities strictly to mattermostOauthRealmKey', async () => {
    const mmUser = 'mmuser1234567890abcdefghij'
    const realmA = 'mm-0123456789abcdef'
    const realmB = 'mm-fedcba9876543210'
    const users = {
      'sub-mm': { identities: { mattermost: { userId: mmUser } } },
      'sub-bad': { identities: { mattermost: { userId: 'not-a-26-char-mm-id' } } }
    }
    const { fetchImpl, lists } = directory(users)

    const unbound = new LogtoIdentityService(MGMT, new FakeClock(0), MUTATIONS, fetchImpl)
    expect(await unbound.chatIdentitiesFor('sub-mm')).toEqual([])
    expect(await unbound.subjectsLinkedTo({ platform: 'mattermost', tenant: realmA, memberId: mmUser })).toEqual([])

    const bound = new LogtoIdentityService(MGMT, new FakeClock(0), MUTATIONS, fetchImpl, undefined, {
      mattermostOauthRealmKey: realmA
    })
    expect(await bound.chatIdentitiesFor('sub-mm')).toEqual([
      { platform: 'mattermost', tenant: realmA, memberId: mmUser }
    ])
    expect(await bound.chatIdentitiesFor('sub-bad')).toEqual([])
    expect(await bound.subjectsLinkedTo({ platform: 'mattermost', tenant: realmA, memberId: mmUser })).toEqual([
      'sub-mm'
    ])
    expect(lists.at(-1)?.get('identityProvider')).toBe('mattermost')
    expect(lists.at(-1)?.get('identityId')).toBe(mmUser)
    expect(await bound.subjectsLinkedTo({ platform: 'mattermost', tenant: realmB, memberId: mmUser })).toEqual([])
  })
})
