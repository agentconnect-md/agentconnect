import { afterEach, expect, it, vi } from 'vitest'
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
})
it.each([
  [
    { webchatProtocol: 'legacy', ahp: { enabled: true, publicAccess: false } },
    { WEBCHAT_PROTOCOL: 'legacy', AHP_ENABLED: 'true', AHP_PUBLIC_ACCESS: 'false' }
  ],
  [
    { webchatProtocol: 'ahp', ahp: { enabled: true, publicAccess: true } },
    { WEBCHAT_PROTOCOL: 'ahp', AHP_ENABLED: 'true', AHP_PUBLIC_ACCESS: 'true' }
  ],
  [{}, { WEBCHAT_PROTOCOL: 'legacy', AHP_ENABLED: 'false', AHP_PUBLIC_ACCESS: 'false' }]
])('publishes independent server protocol and public access defaults', async (flags, expected) => {
  vi.resetModules()
  vi.stubEnv('CP_INTERNAL_URL', 'https://example.test/api/v1')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ schemaVersion: '1', revision: 1, config: null, ...flags })))
  )
  const { resolvePublicEnv } = await import('./public-env')
  expect(await resolvePublicEnv()).toMatchObject(expected)
})

it('publishes the SSO connector from the persisted auth config and drops a stale env one', async () => {
  vi.resetModules()
  vi.stubEnv('CP_INTERNAL_URL', 'https://example.test/api/v1')
  vi.stubEnv('SSO_CONNECTOR_ID', 'stale-connector')
  const auth = (sso: object | null) => ({
    endpoint: 'https://auth.example.test',
    issuer: 'https://auth.example.test/oidc',
    appId: 'console',
    apiResource: null,
    socialProviders: [],
    sso
  })
  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          schemaVersion: '1',
          revision: 1,
          config: { auth: auth({ connectorId: 'sso-connector', name: 'Example SSO' }) }
        })
      )
  )
  vi.stubGlobal('fetch', fetch)
  const { resolvePublicEnv } = await import('./public-env')
  expect(await resolvePublicEnv()).toMatchObject({ SSO_CONNECTOR_ID: 'sso-connector', SSO_NAME: 'Example SSO' })

  vi.resetModules()
  fetch.mockImplementation(
    async () => new Response(JSON.stringify({ schemaVersion: '1', revision: 2, config: { auth: auth(null) } }))
  )
  const fresh = await import('./public-env')
  expect(await fresh.resolvePublicEnv()).not.toHaveProperty('SSO_CONNECTOR_ID')
})

it('publishes organization SSO only when the persisted auth config declares it', async () => {
  vi.resetModules()
  vi.stubEnv('CP_INTERNAL_URL', 'https://example.test/api/v1')
  vi.stubEnv('ORGANIZATION_SSO', 'true')
  const config = (organizationSso: boolean) => ({
    auth: {
      endpoint: 'https://auth.example.test',
      issuer: 'https://auth.example.test/oidc',
      appId: 'console',
      apiResource: null,
      socialProviders: [],
      sso: null,
      organizationSso
    }
  })
  const fetch = vi.fn(
    async () => new Response(JSON.stringify({ schemaVersion: '1', revision: 1, config: config(true) }))
  )
  vi.stubGlobal('fetch', fetch)
  const { resolvePublicEnv } = await import('./public-env')
  expect(await resolvePublicEnv()).toMatchObject({ ORGANIZATION_SSO: 'true' })

  vi.resetModules()
  fetch.mockImplementation(
    async () => new Response(JSON.stringify({ schemaVersion: '1', revision: 2, config: config(false) }))
  )
  const fresh = await import('./public-env')
  expect(await fresh.resolvePublicEnv()).not.toHaveProperty('ORGANIZATION_SSO')
})

it('publishes email sign-in and its Turnstile site only when the runtime config carries them', async () => {
  vi.resetModules()
  vi.stubEnv('CP_INTERNAL_URL', 'https://example.test/api/v1')
  vi.stubEnv('EMAIL_SIGN_IN', 'true')
  vi.stubEnv('TURNSTILE_SITE_KEY', 'stale-site')
  const config = (emailSignIn: null | { turnstileSiteKey: string | null }) => ({
    auth: {
      endpoint: 'https://auth.example.test',
      issuer: 'https://auth.example.test/oidc',
      appId: 'console',
      apiResource: null,
      socialProviders: [],
      sso: null,
      organizationSso: false,
      emailSignIn
    }
  })
  const answer = (emailSignIn: null | { turnstileSiteKey: string | null }) => async () =>
    new Response(JSON.stringify({ schemaVersion: '1', revision: 1, config: config(emailSignIn) }))
  const fetch = vi.fn(answer({ turnstileSiteKey: 'site-1' }))
  vi.stubGlobal('fetch', fetch)
  const { resolvePublicEnv } = await import('./public-env')
  expect(await resolvePublicEnv()).toMatchObject({ EMAIL_SIGN_IN: 'true', TURNSTILE_SITE_KEY: 'site-1' })

  vi.resetModules()
  fetch.mockImplementation(answer({ turnstileSiteKey: null }))
  const noCaptcha = await (await import('./public-env')).resolvePublicEnv()
  expect(noCaptcha).toMatchObject({ EMAIL_SIGN_IN: 'true' })
  expect(noCaptcha).not.toHaveProperty('TURNSTILE_SITE_KEY')

  vi.resetModules()
  fetch.mockImplementation(answer(null))
  const off = await (await import('./public-env')).resolvePublicEnv()
  expect(off).not.toHaveProperty('EMAIL_SIGN_IN')
  expect(off).not.toHaveProperty('TURNSTILE_SITE_KEY')
})

it('publishes the deployment SSO connector’s member source only when the runtime config carries one', async () => {
  vi.resetModules()
  vi.stubEnv('CP_INTERNAL_URL', 'https://example.test/api/v1')
  vi.stubEnv('SSO_MEMBER_SOURCE', 'domain')
  const config = (ssoMemberSource: 'invite' | null) => ({
    auth: {
      endpoint: 'https://auth.example.test',
      issuer: 'https://auth.example.test/oidc',
      appId: 'console',
      apiResource: null,
      socialProviders: [],
      sso: { connectorId: 'sso-1', name: 'SSO' },
      ssoMemberSource,
      organizationSso: false
    }
  })
  const fetch = vi.fn(
    async () => new Response(JSON.stringify({ schemaVersion: '1', revision: 1, config: config('invite') }))
  )
  vi.stubGlobal('fetch', fetch)
  const { resolvePublicEnv } = await import('./public-env')
  expect(await resolvePublicEnv()).toMatchObject({ SSO_MEMBER_SOURCE: 'invite' })

  vi.resetModules()
  fetch.mockImplementation(
    async () => new Response(JSON.stringify({ schemaVersion: '1', revision: 2, config: config(null) }))
  )
  const fresh = await import('./public-env')
  expect(await fresh.resolvePublicEnv()).not.toHaveProperty('SSO_MEMBER_SOURCE')
})

it('picks up a changed CP protocol after its refresh window and keeps serving through a CP outage', async () => {
  vi.resetModules()
  vi.useFakeTimers()
  try {
    vi.stubEnv('CP_INTERNAL_URL', 'https://example.test/api/v1')
    const config = (webchatProtocol: string) =>
      new Response(JSON.stringify({ schemaVersion: '1', revision: 1, config: null, webchatProtocol }))
    const fetch = vi.fn(async () => config('legacy'))
    vi.stubGlobal('fetch', fetch)
    const { resolvePublicEnv } = await import('./public-env')
    expect(await resolvePublicEnv()).toMatchObject({ WEBCHAT_PROTOCOL: 'legacy' })
    fetch.mockImplementation(async () => config('ahp'))
    expect(await resolvePublicEnv()).toMatchObject({ WEBCHAT_PROTOCOL: 'legacy' })
    expect(fetch).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(30_001)
    // The stale snapshot answers while the refresh lands for the next page.
    expect(await resolvePublicEnv()).toMatchObject({ WEBCHAT_PROTOCOL: 'legacy' })
    await vi.waitFor(async () => expect(await resolvePublicEnv()).toMatchObject({ WEBCHAT_PROTOCOL: 'ahp' }))
    fetch.mockImplementation(async () => {
      throw new Error('down')
    })
    vi.advanceTimersByTime(30_001)
    expect(await resolvePublicEnv()).toMatchObject({ WEBCHAT_PROTOCOL: 'ahp' })
  } finally {
    vi.useRealTimers()
  }
})

it('publishes the artifact content domain only while the CP offers artifacts, over a stale env value', async () => {
  vi.resetModules()
  vi.stubEnv('CP_INTERNAL_URL', 'https://example.test/api/v1')
  vi.stubEnv('ARTIFACTS_CONTENT_DOMAIN', 'stale-usercontent.example')
  const body = (artifacts: object) => JSON.stringify({ schemaVersion: '1', revision: 1, config: null, artifacts })
  const fetch = vi.fn(async () => new Response(body({ enabled: true, contentDomain: 'example-usercontent.net' })))
  vi.stubGlobal('fetch', fetch)
  const { resolvePublicEnv } = await import('./public-env')
  expect(await resolvePublicEnv()).toMatchObject({ ARTIFACTS_CONTENT_DOMAIN: 'example-usercontent.net' })

  vi.resetModules()
  fetch.mockImplementation(async () => new Response(body({ enabled: false, contentDomain: null })))
  const fresh = await import('./public-env')
  expect(await fresh.resolvePublicEnv()).not.toHaveProperty('ARTIFACTS_CONTENT_DOMAIN')

  // Web's own value serves the content host and never stands in for an unreachable CP.
  vi.resetModules()
  fetch.mockImplementation(async () => {
    throw new Error('down')
  })
  const down = await import('./public-env')
  expect(await down.resolvePublicEnv()).not.toHaveProperty('ARTIFACTS_CONTENT_DOMAIN')
})

it('says the deployment has a meeting service only while the CP does, over a stale env value', async () => {
  vi.resetModules()
  vi.stubEnv('CP_INTERNAL_URL', 'https://example.test/api/v1')
  vi.stubEnv('MEETING_SERVICE', 'true')
  const body = (meetingService?: object) =>
    JSON.stringify({ schemaVersion: '1', revision: 1, config: null, ...(meetingService ? { meetingService } : {}) })
  const fetch = vi.fn(async () => new Response(body({ enabled: true })))
  vi.stubGlobal('fetch', fetch)
  const { resolvePublicEnv } = await import('./public-env')
  expect(await resolvePublicEnv()).toMatchObject({ MEETING_SERVICE: 'true' })

  // An older CP says nothing, which is no meeting service.
  for (const answer of [{ enabled: false }, undefined]) {
    vi.resetModules()
    fetch.mockImplementation(async () => new Response(body(answer)))
    const fresh = await import('./public-env')
    expect(await fresh.resolvePublicEnv()).not.toHaveProperty('MEETING_SERVICE')
  }
})
