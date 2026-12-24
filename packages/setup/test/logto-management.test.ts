import { describe, expect, it } from 'vitest'
import { desiredConnector, LogtoAdminClaimClient, LogtoManagementError } from '../src/server/logto-management.js'
import { LOGTO_MATTERMOST_CONNECTOR_ID } from '../src/logto-connectors.js'
import { ACCESS_TOKEN_CLAIMS_SCRIPT } from '@agentconnect.md/control-plane/org-sso-token-claims'

const config = {
  endpoint: 'https://login.example.test',
  appId: 'management-app',
  appSecret: 'management-secret',
  resource: 'https://login.example.test/api'
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

describe('Logto ADMIN claim', () => {
  it('uses HTTP Basic client authentication for the M2M token grant', async () => {
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/oidc/token') {
        expect(init?.headers).toEqual({
          authorization: `Basic ${Buffer.from('management-app:management-secret').toString('base64')}`,
          'content-type': 'application/x-www-form-urlencoded'
        })
        const body = new URLSearchParams(String(init?.body))
        expect(Object.fromEntries(body)).toEqual({
          grant_type: 'client_credentials',
          resource: 'https://login.example.test/api',
          scope: 'all'
        })
        return response({ access_token: 'management-token', expires_in: 3600 })
      }
      return response({}, 404)
    }

    await expect(new LogtoAdminClaimClient(config, fetcher).verifyClientCredentials()).resolves.toBeUndefined()
  })

  it('adds the shared ADMIN role to every operator that claims it', async () => {
    const assignments: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/oidc/token') return response({ access_token: 'management-token', expires_in: 3600 })
      if (url.pathname === '/api/roles') {
        return response([{ id: 'admin-role', name: 'ADMIN', type: 'User', isDefault: false }])
      }
      if (url.pathname.startsWith('/api/users/')) {
        assignments.push(url.pathname)
        expect(init?.method).toBe('POST')
        expect(JSON.parse(String(init?.body))).toEqual({ roleIds: ['admin-role'] })
        return response({})
      }
      return response({}, 404)
    }
    const client = new LogtoAdminClaimClient(config, fetcher)

    await client.assignAdmin('operator-1')
    await client.assignAdmin('operator-2')

    expect(assignments).toEqual(['/api/users/operator-1/roles', '/api/users/operator-2/roles'])
  })

  it('creates an exact non-default User ADMIN role when it is absent', async () => {
    const roleBodies: unknown[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/oidc/token') return response({ access_token: 'management-token', expires_in: 3600 })
      if (url.pathname === '/api/roles' && url.search) return response([])
      if (url.pathname === '/api/roles') {
        roleBodies.push(JSON.parse(String(init?.body)))
        return response({ id: 'new-admin-role', name: 'ADMIN', type: 'User', isDefault: false }, 201)
      }
      if (url.pathname === '/api/users/operator/roles') return response({})
      return response({}, 404)
    }

    await new LogtoAdminClaimClient(config, fetcher).assignAdmin('operator')

    expect(roleBodies).toEqual([
      {
        name: 'ADMIN',
        description: 'AgentConnect deployment administrators',
        type: 'User',
        isDefault: false
      }
    ])
  })

  it('reports whether the exact ADMIN role is non-default', async () => {
    const signals: AbortSignal[] = []
    const fetcher: typeof fetch = async (input, init) => {
      if (init?.signal instanceof AbortSignal) signals.push(init.signal)
      const url = new URL(String(input))
      if (url.pathname === '/oidc/token') return response({ access_token: 'management-token', expires_in: 3600 })
      if (url.pathname === '/api/roles') {
        return response([{ id: 'admin-role', name: 'ADMIN', type: 'User', isDefault: false }])
      }
      return response({}, 404)
    }

    await expect(new LogtoAdminClaimClient(config, fetcher).inspectAdminRole()).resolves.toEqual({
      exists: true,
      type: 'User',
      isDefault: false
    })
    expect(signals).toHaveLength(2)
  })

  it('does not reuse a default ADMIN role', async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/oidc/token') return response({ access_token: 'management-token', expires_in: 3600 })
      if (url.pathname === '/api/roles') {
        return response([{ id: 'admin-role', name: 'ADMIN', type: 'User', isDefault: true }])
      }
      return response({}, 404)
    }

    await expect(new LogtoAdminClaimClient(config, fetcher).assignAdmin('operator')).rejects.toMatchObject({
      code: 'ADMIN_ROLE_TYPE_INVALID'
    })
  })

  it('rejects a created ADMIN role unless Logto confirms it is non-default', async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/oidc/token') return response({ access_token: 'management-token', expires_in: 3600 })
      if (url.pathname === '/api/roles' && url.search) return response([])
      if (url.pathname === '/api/roles') {
        return response({ id: 'new-admin-role', name: 'ADMIN', type: 'User', isDefault: true }, 201)
      }
      return response({}, 404)
    }

    await expect(new LogtoAdminClaimClient(config, fetcher).assignAdmin('operator')).rejects.toMatchObject({
      code: 'LOGTO_UNAVAILABLE'
    })
  })

  it('times out outbound requests as LOGTO_UNAVAILABLE', async () => {
    const fetcher: typeof fetch = async (_input, init) => {
      const signal = init?.signal
      if (!signal) throw new Error('expected a server-side timeout signal')
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      throw new Error('unreachable')
    }
    const client = new LogtoAdminClaimClient(config, fetcher, Date.now, 5)

    await expect(client.verifyClientCredentials()).rejects.toSatisfy(
      (error: unknown) => error instanceof LogtoManagementError && error.code === 'LOGTO_UNAVAILABLE'
    )
  })
})

describe('Logto rejected management token', () => {
  // Issues token-1, token-2, … and answers a management call by the bearer it carries.
  const setup = (answer: (bearer: string) => Response) => {
    const bearers: string[] = []
    let issued = 0
    const fetcher: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname === '/oidc/token') {
        return response({ access_token: `token-${++issued}`, expires_in: 3600 })
      }
      const bearer = new Headers(init?.headers).get('authorization')!.replace('Bearer ', '')
      bearers.push(bearer)
      return answer(bearer)
    }
    return { client: new LogtoAdminClaimClient(config, fetcher), bearers, issued: () => issued }
  }
  const roles = () => response([{ id: 'admin-role', name: 'ADMIN', type: 'User', isDefault: false }])
  const role = { exists: true, type: 'User', isDefault: false }

  it('refetches the token once and retries the call when the cached token is rejected', async () => {
    const { client, bearers, issued } = setup((bearer) => (bearer === 'token-1' ? response({}, 401) : roles()))
    await expect(client.inspectAdminRole()).resolves.toEqual(role)
    expect(bearers).toEqual(['token-1', 'token-2'])
    // The replacement token is cached, so the next call neither refetches nor retries.
    await expect(client.inspectAdminRole()).resolves.toEqual(role)
    expect(bearers).toEqual(['token-1', 'token-2', 'token-2'])
    expect(issued()).toBe(2)
  })

  it('surfaces a 401 that the new token also gets, without a second refetch', async () => {
    const { client, bearers, issued } = setup(() => response({}, 401))
    await expect(client.inspectAdminRole()).rejects.toMatchObject({ code: 'LOGTO_UNAVAILABLE', status: 401 })
    expect(bearers).toEqual(['token-1', 'token-2'])
    expect(issued()).toBe(2)
  })

  it('keeps the cached token on a failure other than 401', async () => {
    const { client, bearers, issued } = setup(() => response({}, 502))
    await expect(client.inspectAdminRole()).rejects.toMatchObject({ code: 'LOGTO_UNAVAILABLE', status: 502 })
    expect(bearers).toEqual(['token-1'])
    expect(issued()).toBe(1)
  })

  it('shares one refetch between concurrent calls rejected on the same token', async () => {
    const { client, bearers, issued } = setup((bearer) => (bearer === 'token-1' ? response({}, 401) : roles()))
    await expect(Promise.all([client.inspectAdminRole(), client.inspectAdminRole()])).resolves.toEqual([role, role])
    expect(bearers).toEqual(['token-1', 'token-1', 'token-2', 'token-2'])
    expect(issued()).toBe(2)
  })
})

describe('Logto named connectors', () => {
  it('reads Disable Email Sync from the connector form, not from a stored key Logto ignores', async () => {
    const oauth = (name: string, config: Record<string, unknown>, formKeys: string[]) => ({
      id: `${name.toLowerCase()}-connector`,
      connectorId: 'oauth2',
      target: name.toLowerCase(),
      metadata: { target: name.toLowerCase(), name: { en: name } },
      config: { clientId: `${name}-client`, ...config },
      formItems: formKeys.map((key) => ({ key }))
    })
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/oidc/token') return response({ access_token: 'management-token', expires_in: 3600 })
      if (url.pathname === '/api/connectors') {
        return response([
          oauth('Off', { disableEmailSync: true }, ['clientId', 'disableEmailSync']),
          oauth('On', {}, ['clientId', 'disableEmailSync']),
          oauth('Old', { disableEmailSync: true }, ['clientId'])
        ])
      }
      return response({}, 404)
    }

    const named = await new LogtoAdminClaimClient(config, fetcher).resolveConnectorsByName(['Off', 'On', 'Old'])

    expect(named.Off?.emailSync).toBe('off')
    expect(named.On?.emailSync).toBe('on')
    expect(named.Old?.emailSync).toBe('unsupported')
  })
})

describe('Logto setup reconciliation', () => {
  it('creates the managed SPA, social connectors, sign-in method, and ADMIN role idempotently', async () => {
    let application: Record<string, unknown> | undefined
    const connectors: Record<string, unknown>[] = []
    let signInExperience: Record<string, unknown> = {
      signIn: {
        methods: [{ identifier: 'username', password: true, verificationCode: false, isPasswordPrimary: true }]
      },
      signUp: { identifiers: ['username'], password: true, verify: false },
      socialSignIn: { automaticAccountLinking: false, skipRequiredIdentifiers: false },
      socialSignInConnectorTargets: [],
      signInMode: 'SignInAndRegister'
    }
    let role: Record<string, unknown> | undefined
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/oidc/token') return response({ access_token: 'management-token', expires_in: 3600 })
      if (url.pathname === '/api/applications' && init?.method === 'POST') {
        application = { id: 'browser-app', ...JSON.parse(String(init.body)) }
        return response(application)
      }
      if (url.pathname === '/api/applications') return response(application ? [application] : [])
      if (url.pathname === '/api/connectors' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        const metadata = body.metadata as { target?: string } | undefined
        const target = metadata?.target ?? String(body.connectorId).replace('-universal', '')
        const connector = { ...body, target }
        connectors.push(connector)
        return response(connector)
      }
      if (url.pathname.startsWith('/api/connectors/') && init?.method === 'PATCH') {
        const connector = connectors.find((item) => item.id === url.pathname.split('/').at(-1))!
        Object.assign(connector, JSON.parse(String(init.body)))
        return response(connector)
      }
      if (url.pathname === '/api/connectors') return response(connectors)
      if (url.pathname === '/api/sign-in-exp' && init?.method === 'PATCH') {
        signInExperience = { ...signInExperience, ...JSON.parse(String(init.body)) }
        return response(signInExperience)
      }
      if (url.pathname === '/api/sign-in-exp') {
        return response(signInExperience)
      }
      if (url.pathname === '/api/roles' && url.search) return response(role ? [role] : [])
      if (url.pathname === '/api/roles') {
        role = { id: 'admin-role', ...JSON.parse(String(init?.body)) }
        return response(role)
      }
      return response({}, 404)
    }
    const client = new LogtoAdminClaimClient(config, fetcher)
    const desired = {
      applicationName: 'AgentConnect',
      redirectUris: ['http://localhost:3000/auth/callback', 'http://localhost:8091/auth/callback'],
      postLogoutRedirectUris: ['http://localhost:3000/login'],
      socialProviders: ['github', 'google', 'slack', 'telegram', 'discord', 'azuread', 'gitlab'],
      gitlab: {
        clientId: 'gitlab-client',
        clientSecret: 'gitlab-secret',
        baseUrl: 'https://gitlab.example.test/prefix'
      },
      github: { clientId: 'github-client', clientSecret: 'github-secret' },
      google: { clientId: 'google-client', clientSecret: 'google-secret' },
      telegram: { clientId: '123456789', clientSecret: 'telegram-secret' },
      discord: { clientId: '123456789012345678', clientSecret: 'discord-secret' },
      azuread: { clientId: '00000000-0000-4000-8000-0000000000c1', clientSecret: 'azuread-secret' },
      slack: {
        clientId: 'slack-client',
        clientSecret: 'slack-secret',
        scope: 'openid profile email'
      }
    }

    await expect(client.reconcileSetup(desired)).resolves.toMatchObject({
      changed: true,
      application: { id: 'browser-app', created: true },
      connectors: [
        { target: 'github', id: 'agentconnect-github', created: true },
        { target: 'google', id: 'agentconnect-google', created: true },
        { target: 'slack', id: 'agentconnect-slack', created: true },
        { target: 'telegram', id: 'agentconnect-telegram', created: true },
        { target: 'discord', id: 'agentconnect-discord', created: true },
        { target: 'azuread', id: 'agentconnect-azuread', created: true },
        { target: 'gitlab', id: 'agentconnect-gitlab', created: true }
      ],
      signInExperienceChanged: true,
      adminRoleCreated: true
    })
    await expect(client.reconcileSetup(desired)).resolves.toMatchObject({
      changed: false,
      application: { id: 'browser-app', created: false, changed: false },
      connectors: [
        { target: 'github', id: 'agentconnect-github', created: false },
        { target: 'google', id: 'agentconnect-google', created: false },
        { target: 'slack', id: 'agentconnect-slack', created: false },
        { target: 'telegram', id: 'agentconnect-telegram', created: false },
        { target: 'discord', id: 'agentconnect-discord', created: false },
        { target: 'azuread', id: 'agentconnect-azuread', created: false },
        { target: 'gitlab', id: 'agentconnect-gitlab', created: false }
      ],
      signInExperienceChanged: false,
      adminRoleCreated: false
    })
    expect(signInExperience).toMatchObject({
      signIn: { methods: [] },
      signUp: { identifiers: [], password: false, verify: false, secondaryIdentifiers: [] },
      socialSignIn: { automaticAccountLinking: false, skipRequiredIdentifiers: false },
      socialSignInConnectorTargets: desired.socialProviders,
      signInMode: 'SignInAndRegister'
    })
    const telegram = connectors.find((connector) => connector.target === 'telegram')!
    expect(connectors.find((connector) => connector.target === 'gitlab')).toMatchObject({
      connectorId: 'oidc',
      metadata: { target: 'gitlab', name: { en: 'GitLab' } },
      config: {
        clientId: 'gitlab-client',
        scope: 'openid profile email',
        authorizationEndpoint: 'https://gitlab.example.test/prefix/oauth/authorize',
        tokenEndpoint: 'https://gitlab.example.test/prefix/oauth/token',
        tokenEndpointAuthMethod: 'client_secret_post',
        idTokenVerificationConfig: {
          issuer: 'https://gitlab.example.test/prefix',
          jwksUri: 'https://gitlab.example.test/prefix/oauth/discovery/keys',
          algorithms: ['RS256']
        }
      }
    })
    expect(telegram).toMatchObject({
      connectorId: 'oidc',
      metadata: { target: 'telegram', name: { en: 'Telegram' } },
      config: {
        clientId: '123456789',
        scope: 'openid profile',
        authorizationEndpoint: 'https://oauth.telegram.org/auth',
        tokenEndpoint: 'https://oauth.telegram.org/token',
        tokenEndpointAuthMethod: 'client_secret_basic',
        idTokenVerificationConfig: {
          issuer: 'https://oauth.telegram.org',
          jwksUri: 'https://oauth.telegram.org/.well-known/jwks.json',
          algorithms: ['RS256']
        }
      }
    })
    expect(connectors.find((connector) => connector.target === 'discord')).toMatchObject({
      connectorId: 'discord-universal',
      config: { clientId: '123456789012345678', scope: 'identify' }
    })
    expect(connectors.find((connector) => connector.target === 'azuread')).toEqual({
      id: 'agentconnect-azuread',
      connectorId: 'azuread-universal',
      target: 'azuread',
      syncProfile: true,
      config: {
        clientId: '00000000-0000-4000-8000-0000000000c1',
        clientSecret: 'azuread-secret',
        cloudInstance: 'https://login.microsoftonline.com',
        tenantId: 'organizations',
        disableEmailSync: true
      }
    })
    const telegramConfig = telegram.config as Record<string, unknown>
    const microsoft = connectors.find((connector) => connector.target === 'azuread')!
    // Official native Azure AD connectors do not implement token storage.
    expect(microsoft.enableTokenStorage).toBeUndefined()
    expect((await client.inspectSetup(desired)).connectors.find((item) => item.target === 'azuread')?.matches).toBe(
      true
    )
    delete telegramConfig.customConfig
    delete telegramConfig.authRequestOptionalConfig
    expect((await client.reconcileSetup(desired)).changed).toBe(false)
    telegramConfig.tokenEndpointAuthMethod = 'client_secret_post'
    expect((await client.inspectSetup(desired)).connectors.find((item) => item.target === 'telegram')?.matches).toBe(
      false
    )
    expect((await client.reconcileSetup(desired)).connectors.find((item) => item.target === 'telegram')).toMatchObject({
      id: 'agentconnect-telegram',
      created: false,
      changed: true
    })
    await client.reconcileSetup(
      { ...desired, telegram: { ...desired.telegram, clientSecret: 'rotated-secret' } },
      { refreshConnectorSecrets: true }
    )
    expect(telegram.config).toMatchObject({
      clientSecret: 'rotated-secret',
      tokenEndpointAuthMethod: 'client_secret_basic'
    })
    const externalConnectors = { ...desired, telegram: undefined, discord: undefined, azuread: undefined }
    expect((await client.reconcileSetup(externalConnectors)).changed).toBe(false)
    expect((await client.inspectSetup(externalConnectors)).connectors.every((connector) => connector.matches)).toBe(
      true
    )
    await expect(
      client.reconcileSetup({
        ...desired,
        gitlab: { ...desired.gitlab, baseUrl: 'https://other.example.test' }
      })
    ).rejects.toMatchObject({ code: 'SOCIAL_CONNECTOR_UNSUPPORTED' })
    expect(connectors.find((connector) => connector.target === 'gitlab')?.config).toMatchObject({
      idTokenVerificationConfig: { issuer: desired.gitlab.baseUrl }
    })
  })

  it('changes no sign-in page while a connector still copies an unproven address and sign-in links are on', async () => {
    // `honorsSwitch` is a Logto new enough to offer Disable Email Sync; an older one stores the key and copies anyway.
    const logto = (
      honorsSwitch: boolean,
      describesConnectors: boolean | 'promises' = true,
      failCreateOf?: string,
      loseCreateOf?: string,
      mintsIds = false
    ) => {
      let application: Record<string, unknown> | undefined
      const connectors: Record<string, unknown>[] = []
      let offered: unknown = []
      let created = 0
      const deleted: string[] = []
      const fetcher: typeof fetch = async (input, init) => {
        const url = new URL(String(input))
        if (url.pathname === '/oidc/token') return response({ access_token: 'management-token', expires_in: 3600 })
        if (url.pathname === '/api/applications' && init?.method === 'POST') {
          application = { id: 'browser-app', ...JSON.parse(String(init.body)) }
          return response(application)
        }
        if (url.pathname === '/api/applications') return response(application ? [application] : [])
        if (url.pathname === '/api/connectors' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>
          const connector = {
            ...body,
            ...(mintsIds ? { id: `minted-${String(body.id)}` } : {}),
            target: String(body.connectorId).replace('-universal', ''),
            formItems: honorsSwitch ? [{ key: 'disableEmailSync' }] : []
          }
          // Refused, as when another writer took the id in the meantime: that connector is not this run's.
          if (failCreateOf === connector.target) {
            connectors.push({ id: body.id, connectorId: 'another', target: 'held-by-another', config: {} })
            return response({}, 422)
          }
          connectors.push(connector)
          created += 1
          if (loseCreateOf === connector.target) throw new TypeError('fetch failed')
          return response(connector)
        }
        if (url.pathname === '/api/connectors') return response(connectors)
        if (url.pathname.startsWith('/api/connectors/') && init?.method === 'DELETE') {
          const id = decodeURIComponent(url.pathname.slice('/api/connectors/'.length))
          deleted.push(id)
          if (!connectors.some((connector) => connector.id === id)) return response({}, 404)
          connectors.splice(0, connectors.length, ...connectors.filter((connector) => connector.id !== id))
          return response({})
        }
        if (url.pathname.startsWith('/api/connector-factories/') && describesConnectors) {
          return response({
            formItems: honorsSwitch || describesConnectors === 'promises' ? [{ key: 'disableEmailSync' }] : []
          })
        }
        if (url.pathname === '/api/sso-connectors') return response([])
        if (url.pathname === '/api/sign-in-exp' && init?.method === 'PATCH') {
          offered = JSON.parse(String(init.body)).socialSignInConnectorTargets
          return response({})
        }
        if (url.pathname === '/api/sign-in-exp') {
          return response({ signIn: {}, signUp: {}, socialSignInConnectorTargets: [], signInMode: 'SignInAndRegister' })
        }
        if (url.pathname === '/api/roles' && url.search) return response([])
        if (url.pathname === '/api/roles') return response({ id: 'admin-role', ...JSON.parse(String(init?.body)) })
        return response({}, 404)
      }
      return {
        client: new LogtoAdminClaimClient(config, fetcher),
        offered: () => offered,
        connectors,
        created: () => created,
        deleted
      }
    }
    const desired = {
      applicationName: 'AgentConnect',
      redirectUris: ['http://localhost:3000/auth/callback'],
      postLogoutRedirectUris: ['http://localhost:3000/login'],
      socialProviders: ['azuread'],
      azuread: { clientId: '00000000-0000-4000-8000-0000000000c1', clientSecret: 'azuread-secret' }
    }
    const noAddressCopying = true

    const old = logto(false)
    await expect(old.client.reconcileSetup(desired, { noAddressCopying })).rejects.toMatchObject({
      code: 'EMAIL_SYNC_ON',
      message: expect.stringContaining('azuread')
    })
    // Nothing was created or offered: Logto signs in through a connector it merely holds, so one is never made to be checked afterwards.
    expect(old.offered()).toEqual([])
    expect(old.created()).toBe(0)
    // A Logto that does not describe the connector cannot show it keeps the address off accounts, whatever it would do.
    const silent = logto(true, false)
    await expect(silent.client.reconcileSetup(desired, { noAddressCopying })).rejects.toMatchObject({
      code: 'EMAIL_SYNC_ON'
    })
    expect(silent.created()).toBe(0)
    // A description that promises the switch, on a Logto that then does not have it: what was created is deleted again.
    const lying = logto(false, 'promises')
    await expect(lying.client.reconcileSetup(desired, { noAddressCopying })).rejects.toMatchObject({
      code: 'EMAIL_SYNC_ON'
    })
    expect(lying.created()).toBe(1)
    expect(lying.connectors).toEqual([])
    expect(lying.offered()).toEqual([])
    // The same connector, and the run stopped by the next provider before the check: it is deleted all the same.
    const stopped = logto(false, 'promises', 'github')
    const two = {
      ...desired,
      socialProviders: ['azuread', 'github'],
      github: { clientId: 'github-client', clientSecret: 'github-secret' }
    }
    await expect(stopped.client.reconcileSetup(two, { noAddressCopying })).rejects.toMatchObject({
      code: 'LOGTO_UNAVAILABLE'
    })
    expect(stopped.created()).toBe(1)
    // What the run created is gone; the connector that held the refused id was never asked to be deleted.
    expect(stopped.connectors.map((connector) => connector.target)).toEqual(['held-by-another'])
    expect(stopped.deleted).toHaveLength(1)
    // With the id already taken, the next run does not ask for it at all, and deletes what it made before it found out.
    await expect(stopped.client.reconcileSetup(two, { noAddressCopying })).rejects.toMatchObject({
      code: 'SOCIAL_CONNECTOR_UNSUPPORTED',
      message: expect.stringContaining('already has the id')
    })
    expect(stopped.connectors.map((connector) => connector.target)).toEqual(['held-by-another'])
    // A Logto that answers with an id of its own: the one it answered with is the one deleted.
    const minting = logto(false, 'promises', undefined, undefined, true)
    await expect(minting.client.reconcileSetup(desired, { noAddressCopying })).rejects.toMatchObject({
      code: 'EMAIL_SYNC_ON'
    })
    expect(minting.created()).toBe(1)
    expect(minting.connectors).toEqual([])
    // Created, and the answer lost on the way back: deleted too. One that was never created is no failure to delete.
    const lost = logto(false, 'promises', undefined, 'azuread')
    await expect(lost.client.reconcileSetup(desired, { noAddressCopying })).rejects.toMatchObject({
      code: 'LOGTO_UNAVAILABLE'
    })
    expect(lost.created()).toBe(1)
    expect(lost.connectors).toEqual([])
    expect(lost.deleted).toHaveLength(1)
    // Without sign-in links the same Logto reconciles as before.
    await expect(logto(false).client.reconcileSetup(desired)).resolves.toMatchObject({ signInExperienceChanged: true })

    {
      const current = logto(true)
      await expect(current.client.reconcileSetup(desired, { noAddressCopying })).resolves.toMatchObject({
        signInExperienceChanged: true
      })
      expect(current.offered()).toEqual(['azuread'])
      expect(current.connectors).toHaveLength(1)
    }
  })

  it('deletes the Logto Cloud demo connectors parked on the managed social targets', async () => {
    // A Logto Cloud tenant ships demo connectors sitting on real targets. Logto answers 404 to a
    // PATCH and 422 to a create while one holds the target, so setup has to delete it first.
    const connectors: Record<string, unknown>[] = [
      { id: 'demo-github', connectorId: 'logto-social-demo', target: 'github', isDemo: true, config: {} },
      { id: 'demo-google', connectorId: 'logto-social-demo', target: 'google', isDemo: true, config: {} }
    ]
    const deleted: string[] = []
    let application: Record<string, unknown> | undefined
    let role: Record<string, unknown> | undefined
    let signInExperience: Record<string, unknown> = {
      signIn: { methods: [] },
      signUp: { identifiers: [], password: false, verify: false, secondaryIdentifiers: [] },
      socialSignInConnectorTargets: ['github', 'google'],
      signInMode: 'SignInAndRegister'
    }
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/oidc/token') return response({ access_token: 'management-token', expires_in: 3600 })
      if (url.pathname === '/api/applications' && init?.method === 'POST') {
        application = { id: 'browser-app', ...JSON.parse(String(init.body)) }
        return response(application)
      }
      if (url.pathname === '/api/applications') return response(application ? [application] : [])
      const connectorId = url.pathname.startsWith('/api/connectors/')
        ? decodeURIComponent(url.pathname.slice('/api/connectors/'.length))
        : undefined
      if (connectorId && init?.method === 'DELETE') {
        const index = connectors.findIndex((connector) => connector.id === connectorId)
        // Logto hides demo connectors from every by-id read, so only a delete may reach one.
        if (index < 0) return response({ code: 'connector.not_found' }, 404)
        connectors.splice(index, 1)
        deleted.push(connectorId)
        return new Response(null, { status: 204 })
      }
      if (connectorId) return response({ code: 'connector.not_found' }, 404)
      if (url.pathname === '/api/connectors' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        const target = body.connectorId === 'google-universal' ? 'google' : 'github'
        // Logto rejects a create while another social connector holds the same target.
        if (connectors.some((connector) => connector.target === target)) {
          return response({ code: 'connector.multiple_target_with_same_platform' }, 422)
        }
        const connector = { ...body, target }
        connectors.push(connector)
        return response(connector)
      }
      if (url.pathname === '/api/connectors') return response(connectors)
      if (url.pathname === '/api/sign-in-exp' && init?.method === 'PATCH') {
        signInExperience = { ...signInExperience, ...JSON.parse(String(init.body)) }
        return response(signInExperience)
      }
      if (url.pathname === '/api/sign-in-exp') return response(signInExperience)
      if (url.pathname === '/api/roles' && url.search) return response(role ? [role] : [])
      if (url.pathname === '/api/roles') {
        role = { id: 'admin-role', ...JSON.parse(String(init?.body)) }
        return response(role)
      }
      return response({}, 404)
    }
    const client = new LogtoAdminClaimClient(config, fetcher)
    const desired = {
      applicationName: 'AgentConnect',
      redirectUris: ['http://localhost:3000/auth/callback'],
      postLogoutRedirectUris: ['http://localhost:3000/login'],
      socialProviders: ['github', 'google'],
      github: { clientId: 'github-client', clientSecret: 'github-secret' },
      google: { clientId: 'google-client', clientSecret: 'google-secret' }
    }

    // The demo connectors are obstacles, not connectors to adopt: the inspection reports both the
    // pending removal and the missing managed connector.
    await expect(client.inspectSetup(desired)).resolves.toMatchObject({
      connectors: [
        {
          target: 'github',
          id: null,
          exists: false,
          matches: false,
          diff: [
            { field: 'github demo connector', current: 'logto-social-demo', expected: 'Removed' },
            { field: 'github connector', current: 'Missing', expected: 'agentconnect-github' }
          ]
        },
        { target: 'google', id: null, exists: false, matches: false }
      ]
    })

    await expect(client.reconcileSetup(desired)).resolves.toMatchObject({
      changed: true,
      connectors: [
        { target: 'github', id: 'agentconnect-github', created: true, changed: true },
        { target: 'google', id: 'agentconnect-google', created: true, changed: true }
      ]
    })
    expect(deleted).toEqual(['demo-github', 'demo-google'])
    expect(connectors.map((connector) => connector.id)).toEqual(['agentconnect-github', 'agentconnect-google'])

    // Second pass: nothing left to delete, and the managed connectors are adopted as-is.
    await expect(client.reconcileSetup(desired)).resolves.toMatchObject({
      changed: false,
      connectors: [
        { target: 'github', id: 'agentconnect-github', created: false, changed: false },
        { target: 'google', id: 'agentconnect-google', created: false, changed: false }
      ]
    })
    expect(deleted).toEqual(['demo-github', 'demo-google'])
  })

  it('reports a demo connector blocking a social target it cannot recreate', async () => {
    const connectors = [
      { id: 'demo-feishu', connectorId: 'logto-social-demo', target: 'feishu', isDemo: true, config: {} }
    ]
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/oidc/token') return response({ access_token: 'management-token', expires_in: 3600 })
      if (url.pathname === '/api/applications' && init?.method === 'POST') {
        return response({ id: 'browser-app', ...JSON.parse(String(init.body)) })
      }
      if (url.pathname === '/api/applications') return response([])
      if (url.pathname === '/api/connectors') return response(connectors)
      return response({}, 404)
    }

    await expect(
      new LogtoAdminClaimClient(config, fetcher).reconcileSetup({
        applicationName: 'AgentConnect',
        redirectUris: ['http://localhost:3000/auth/callback'],
        postLogoutRedirectUris: ['http://localhost:3000/login'],
        socialProviders: ['feishu']
      })
    ).rejects.toMatchObject({ code: 'SOCIAL_CONNECTOR_UNSUPPORTED' })
    // Setup cannot create a Feishu connector, so it must not delete the one occupying the target.
    expect(connectors).toHaveLength(1)
  })

  it('builds desiredConnector for mattermost with stock oauth2 connector and reconciles idempotently', async () => {
    const baseDesired = {
      applicationName: 'AgentConnect',
      redirectUris: ['http://localhost:3000/auth/callback'],
      postLogoutRedirectUris: ['http://localhost:3000/login'],
      socialProviders: ['mattermost'],
      mattermost: {
        clientId: 'mm-oauth-client',
        clientSecret: 'mm-oauth-secret',
        serverUrl: 'https://chat.example.test/team/'
      }
    }

    expect(desiredConnector('mattermost', { ...baseDesired, mattermost: undefined })).toBeUndefined()
    expect(desiredConnector('mattermost', baseDesired)).toEqual({
      id: LOGTO_MATTERMOST_CONNECTOR_ID,
      connectorId: 'oauth2',
      metadata: { target: 'mattermost', name: { en: 'Mattermost' } },
      config: {
        clientId: 'mm-oauth-client',
        clientSecret: 'mm-oauth-secret',
        authorizationEndpoint: 'https://chat.example.test/team/oauth/authorize',
        tokenEndpoint: 'https://chat.example.test/team/oauth/access_token',
        userInfoEndpoint: 'https://chat.example.test/team/api/v4/users/me',
        tokenEndpointResponseType: 'json',
        profileMap: { id: 'id', name: 'username', email: '__disabled_unverified_email__' }
      }
    })

    let application: Record<string, unknown> | undefined
    const connectors: Record<string, unknown>[] = []
    let signInExperience: Record<string, unknown> = {
      signIn: { methods: [] },
      signUp: { identifiers: [], password: false, verify: false, secondaryIdentifiers: [] },
      socialSignInConnectorTargets: [],
      signInMode: 'SignInAndRegister'
    }
    let role: Record<string, unknown> | undefined
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/oidc/token') return response({ access_token: 'management-token', expires_in: 3600 })
      if (url.pathname === '/api/applications' && init?.method === 'POST') {
        application = { id: 'browser-app', ...JSON.parse(String(init.body)) }
        return response(application)
      }
      if (url.pathname === '/api/applications') return response(application ? [application] : [])
      if (url.pathname === '/api/connectors' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        const metadata = body.metadata as { target?: string } | undefined
        const connector = { ...body, target: metadata?.target ?? 'unknown' }
        connectors.push(connector)
        return response(connector)
      }
      if (url.pathname.startsWith('/api/connectors/') && init?.method === 'PATCH') {
        const connector = connectors.find((item) => item.id === url.pathname.split('/').at(-1))!
        Object.assign(connector, JSON.parse(String(init.body)))
        return response(connector)
      }
      if (url.pathname === '/api/connectors') return response(connectors)
      if (url.pathname === '/api/sign-in-exp' && init?.method === 'PATCH') {
        signInExperience = { ...signInExperience, ...JSON.parse(String(init.body)) }
        return response(signInExperience)
      }
      if (url.pathname === '/api/sign-in-exp') return response(signInExperience)
      if (url.pathname === '/api/roles' && url.search) return response(role ? [role] : [])
      if (url.pathname === '/api/roles') {
        role = { id: 'admin-role', ...JSON.parse(String(init?.body)) }
        return response(role)
      }
      return response({}, 404)
    }

    const client = new LogtoAdminClaimClient(config, fetcher)
    await expect(client.reconcileSetup(baseDesired)).resolves.toMatchObject({
      changed: true,
      connectors: [{ target: 'mattermost', id: 'agentconnect-mattermost', created: true, changed: true }]
    })
    expect(connectors).toHaveLength(1)
    expect(connectors[0]).toMatchObject({
      id: 'agentconnect-mattermost',
      connectorId: 'oauth2',
      metadata: { target: 'mattermost', name: { en: 'Mattermost' } },
      config: {
        clientId: 'mm-oauth-client',
        clientSecret: 'mm-oauth-secret',
        authorizationEndpoint: 'https://chat.example.test/team/oauth/authorize',
        tokenEndpoint: 'https://chat.example.test/team/oauth/access_token',
        userInfoEndpoint: 'https://chat.example.test/team/api/v4/users/me',
        tokenEndpointResponseType: 'json',
        profileMap: { id: 'id', name: 'username', email: '__disabled_unverified_email__' }
      }
    })
    expect(connectors[0]!.config).not.toHaveProperty('scope')

    await expect(client.reconcileSetup(baseDesired)).resolves.toMatchObject({
      changed: false,
      connectors: [{ target: 'mattermost', id: 'agentconnect-mattermost', created: false, changed: false }]
    })
    await expect(client.inspectSetup(baseDesired)).resolves.toMatchObject({
      connectors: [{ target: 'mattermost', id: 'agentconnect-mattermost', exists: true, matches: true, diff: [] }]
    })

    // Config drift (e.g. scope, endpoint, or partial profileMap mismatch) is detected by inspectSetup and fixed by reconcileSetup.
    ;(connectors[0]!.config as Record<string, unknown>).scope = 'openid'
    await expect(client.inspectSetup(baseDesired)).resolves.toMatchObject({
      connectors: [{ target: 'mattermost', matches: false }]
    })
    await expect(client.reconcileSetup(baseDesired)).resolves.toMatchObject({
      changed: true,
      connectors: [{ target: 'mattermost', id: 'agentconnect-mattermost', created: false, changed: true }]
    })
    expect(connectors[0]!.config).not.toHaveProperty('scope')

    // Legacy empty-string scope (`scope: ''`) and partial profileMap drift are detected and repaired.
    ;(connectors[0]!.config as Record<string, unknown>).scope = ''
    await expect(client.inspectSetup(baseDesired)).resolves.toMatchObject({
      connectors: [{ target: 'mattermost', matches: false }]
    })
    await expect(client.reconcileSetup(baseDesired)).resolves.toMatchObject({
      changed: true,
      connectors: [{ target: 'mattermost', id: 'agentconnect-mattermost', created: false, changed: true }]
    })
    expect(connectors[0]!.config).not.toHaveProperty('scope')
    ;(connectors[0]!.config as Record<string, unknown>).profileMap = { id: 'id', email: 'email', name: 'username' }
    await expect(client.inspectSetup(baseDesired)).resolves.toMatchObject({
      connectors: [{ target: 'mattermost', matches: false }]
    })
    await expect(client.reconcileSetup(baseDesired)).resolves.toMatchObject({
      changed: true,
      connectors: [{ target: 'mattermost', id: 'agentconnect-mattermost', created: false, changed: true }]
    })
    expect((connectors[0]!.config as Record<string, unknown>).profileMap).toEqual({
      id: 'id',
      name: 'username',
      email: '__disabled_unverified_email__'
    })

    // Changing Mattermost serverUrl updates userInfoEndpoint/authorization/token endpoints cleanly in place.
    const movedServer = {
      ...baseDesired,
      mattermost: { ...baseDesired.mattermost, serverUrl: 'https://mm2.example.test/' }
    }
    await expect(client.inspectSetup(movedServer)).resolves.toMatchObject({
      connectors: [{ target: 'mattermost', matches: false }]
    })
    await expect(client.reconcileSetup(movedServer)).resolves.toMatchObject({
      changed: true,
      connectors: [{ target: 'mattermost', id: 'agentconnect-mattermost', created: false, changed: true }]
    })
    expect((connectors[0]!.config as Record<string, unknown>).userInfoEndpoint).toBe(
      'https://mm2.example.test/api/v4/users/me'
    )
    await expect(client.reconcileSetup(baseDesired)).resolves.toMatchObject({ changed: true })

    // Secret refresh updates clientSecret even when non-secret config already matches.
    await client.reconcileSetup(
      { ...baseDesired, mattermost: { ...baseDesired.mattermost, clientSecret: 'rotated-mm-secret' } },
      { refreshConnectorSecrets: true }
    )
    expect((connectors[0]!.config as Record<string, unknown>).clientSecret).toBe('rotated-mm-secret')
  })

  it('keeps mattermost oauth2 connector matching when Logto returns defaulted oauth2 fields', async () => {
    const serverUrl = 'https://chat.example.test/team'
    const desired = {
      applicationName: 'AgentConnect',
      redirectUris: ['http://localhost:3000/auth/callback'],
      postLogoutRedirectUris: ['http://localhost:3000/login'],
      socialProviders: ['mattermost'],
      mattermost: {
        clientId: 'mm-oauth-client',
        clientSecret: 'mm-oauth-secret',
        serverUrl
      }
    }
    const application = {
      id: 'browser-app',
      name: 'AgentConnect',
      type: 'SPA',
      oidcClientMetadata: {
        redirectUris: desired.redirectUris,
        postLogoutRedirectUris: desired.postLogoutRedirectUris
      },
      customData: { agentconnectSetup: { version: 1, resource: 'browser' } }
    }
    const signInExperience = {
      signIn: { methods: [] },
      signUp: { identifiers: [], password: false, verify: false, secondaryIdentifiers: [] },
      socialSignInConnectorTargets: ['mattermost'],
      singleSignOnEnabled: false,
      signInMode: 'SignInAndRegister'
    }
    const connectors = [
      {
        id: LOGTO_MATTERMOST_CONNECTOR_ID,
        connectorId: 'oauth2',
        target: 'mattermost',
        metadata: { target: 'mattermost', name: { en: 'Mattermost' } },
        config: {
          clientId: 'mm-oauth-client',
          clientSecret: '**********',
          responseType: 'code',
          grantType: 'authorization_code',
          tokenEndpointAuthMethod: 'client_secret_post',
          clientSecretJwtSigningAlgorithm: 'HS256',
          authorizationEndpoint: `${serverUrl}/oauth/authorize`,
          tokenEndpoint: `${serverUrl}/oauth/access_token`,
          userInfoEndpoint: `${serverUrl}/api/v4/users/me`,
          tokenEndpointResponseType: 'json',
          customConfig: {},
          profileMap: { id: 'id', name: 'username', email: '__disabled_unverified_email__' }
        }
      }
    ]
    let patched = false
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/oidc/token') return response({ access_token: 'management-token', expires_in: 3600 })
      if (url.pathname === '/api/applications') return response([application])
      if (url.pathname === '/api/connectors' && !init?.method) return response(connectors)
      if (url.pathname.startsWith('/api/connectors/') && init?.method === 'PATCH') {
        patched = true
        return response(connectors[0])
      }
      if (url.pathname === '/api/sign-in-exp') return response(signInExperience)
      if (url.pathname === '/api/roles') {
        return response([{ id: 'admin-role', name: 'ADMIN', type: 'User', isDefault: false }])
      }
      return response({}, 404)
    }

    const client = new LogtoAdminClaimClient(config, fetcher)
    await expect(client.inspectSetup(desired)).resolves.toMatchObject({
      connectors: [{ target: 'mattermost', id: LOGTO_MATTERMOST_CONNECTOR_ID, exists: true, matches: true, diff: [] }]
    })
    await expect(client.reconcileSetup(desired)).resolves.toMatchObject({
      changed: false,
      connectors: [{ target: 'mattermost', id: LOGTO_MATTERMOST_CONNECTOR_ID, created: false, changed: false }]
    })
    expect(patched).toBe(false)
  })
})

describe('Logto SSO connector', () => {
  function fakeLogto(
    options: {
      rejectConfig?: string
      accessTokenClaims?: Record<string, unknown>
      accountCenterFields?: Record<string, unknown>
    } = {}
  ) {
    let accessTokenClaims = options.accessTokenClaims
    let accountCenterFields: Record<string, unknown> = options.accountCenterFields ?? {
      social: 'Edit',
      email: 'ReadOnly'
    }
    const ssoConnectors: Record<string, unknown>[] = []
    let minted = 0
    const patches: Record<string, unknown>[] = []
    let application: Record<string, unknown> | undefined
    let signInExperience: Record<string, unknown> = {
      signIn: { methods: [] },
      signUp: { identifiers: [], password: false, verify: false },
      socialSignInConnectorTargets: [],
      singleSignOnEnabled: false,
      signInMode: 'SignInAndRegister'
    }
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/oidc/token') return response({ access_token: 'management-token', expires_in: 3600 })
      if (url.pathname === '/api/applications' && init?.method === 'POST') {
        application = { id: 'browser-app', ...JSON.parse(String(init.body)) }
        return response(application)
      }
      if (url.pathname === '/api/applications') return response(application ? [application] : [])
      if (url.pathname === '/api/connectors') return response([])
      if (url.pathname === '/api/sso-connectors' && init?.method === 'POST') {
        const connector = {
          id: `sso-${++minted}`,
          config: {},
          domains: [],
          ...JSON.parse(String(init.body))
        }
        ssoConnectors.push(connector)
        return response(connector)
      }
      if (url.pathname === '/api/sso-connectors') return response(ssoConnectors)
      if (url.pathname.startsWith('/api/sso-connectors/')) {
        const connector = ssoConnectors.find((item) => item.id === url.pathname.split('/').at(-1))
        if (!connector) return response({ code: 'entity.not_found', message: 'not found' }, 404)
        if (init?.method === 'DELETE') {
          ssoConnectors.splice(ssoConnectors.indexOf(connector), 1)
          return new Response(null, { status: 204 })
        }
        if (init?.method === 'PATCH') {
          if (options.rejectConfig)
            return response({ code: 'connector.invalid_config', message: options.rejectConfig }, 400)
          const patch = JSON.parse(String(init.body)) as Record<string, unknown>
          patches.push(patch)
          Object.assign(connector, patch)
        }
        return response(connector)
      }
      if (url.pathname === '/api/sign-in-exp' && init?.method === 'PATCH') {
        signInExperience = { ...signInExperience, ...JSON.parse(String(init.body)) }
        return response(signInExperience)
      }
      if (url.pathname === '/api/sign-in-exp') return response(signInExperience)
      if (url.pathname === '/api/account-center') {
        if (init?.method === 'PATCH') {
          accountCenterFields = (JSON.parse(String(init.body)) as { fields: Record<string, unknown> }).fields
        }
        return response({ enabled: true, fields: accountCenterFields })
      }
      if (url.pathname === '/api/configs/jwt-customizer/access-token') {
        if (init?.method === 'PUT') accessTokenClaims = JSON.parse(String(init.body)) as Record<string, unknown>
        return accessTokenClaims ? response(accessTokenClaims) : response({ code: 'entity.not_found' }, 404)
      }
      if (url.pathname === '/api/roles' && url.search)
        return response([{ id: 'r', name: 'ADMIN', type: 'User', isDefault: false }])
      return response({}, 404)
    }
    return {
      client: new LogtoAdminClaimClient(config, fetcher),
      ssoConnectors,
      patches,
      signInExperience: () => signInExperience,
      accessTokenClaims: () => accessTokenClaims,
      accountCenterFields: () => accountCenterFields
    }
  }

  const base = {
    applicationName: 'AgentConnect',
    redirectUris: ['http://localhost:3000/auth/callback'],
    postLogoutRedirectUris: ['http://localhost:3000/login'],
    socialProviders: []
  }

  it('creates the connector once without IdP settings and finds it again on retry', async () => {
    const logto = fakeLogto()
    await expect(
      logto.client.createSsoConnector({ providerName: 'OIDC', displayName: 'Example SSO' })
    ).resolves.toEqual({
      id: 'sso-1',
      created: true
    })
    await expect(
      logto.client.createSsoConnector({ providerName: 'OIDC', displayName: 'Example SSO' })
    ).resolves.toEqual({
      id: 'sso-1',
      created: false
    })
    expect(logto.ssoConnectors).toEqual([
      {
        id: 'sso-1',
        config: {},
        domains: [],
        providerName: 'OIDC',
        connectorName: 'agentconnect-sso',
        branding: { displayName: 'Example SSO' }
      }
    ])
    // Switching protocol replaces the managed connector rather than keeping two.
    await expect(
      logto.client.createSsoConnector({ providerName: 'SAML', displayName: 'Example SSO' })
    ).resolves.toEqual({
      id: 'sso-2',
      created: true
    })
    expect(logto.ssoConnectors).toMatchObject([
      { id: 'sso-2', providerName: 'SAML', connectorName: 'agentconnect-sso' }
    ])
  })

  it('applies the IdP settings, turns single sign-on on, and settles', async () => {
    const logto = fakeLogto()
    const { id } = await logto.client.createSsoConnector({ providerName: 'OIDC', displayName: 'Example SSO' })
    const desired = {
      ...base,
      sso: {
        connectorId: id,
        displayName: 'Example SSO',
        providerName: 'OIDC' as const,
        domains: ['example.test'],
        config: {
          issuer: 'https://idp.example.test',
          clientId: 'client',
          clientSecret: 'secret',
          trustUnverifiedEmail: true
        }
      }
    }

    await expect(logto.client.reconcileSetup(desired)).resolves.toMatchObject({
      sso: { id: 'sso-1', changed: true },
      signInExperienceChanged: true
    })
    expect(logto.patches).toEqual([
      { config: desired.sso.config, domains: ['example.test'], branding: { displayName: 'Example SSO' } }
    ])
    expect(logto.signInExperience()).toMatchObject({ singleSignOnEnabled: true, socialSignInConnectorTargets: [] })
    await expect(logto.client.reconcileSetup(desired)).resolves.toMatchObject({
      changed: false,
      sso: { id: 'sso-1', changed: false }
    })
    await expect(logto.client.inspectSetup(desired)).resolves.toMatchObject({
      sso: { id: 'sso-1', exists: true, matches: true },
      signInExperienceMatches: true
    })
    // Clearing an optional setting must reach Logto, which keeps whatever config it was last sent.
    const scoped = { ...desired, sso: { ...desired.sso, config: { ...desired.sso.config, scope: 'groups' } } }
    await logto.client.reconcileSetup(scoped)
    expect(logto.ssoConnectors[0]?.config).toMatchObject({ scope: 'groups' })
    await expect(logto.client.inspectSetup(desired)).resolves.toMatchObject({ sso: { matches: false } })
    await expect(logto.client.reconcileSetup(desired)).resolves.toMatchObject({ sso: { changed: true } })
    expect(logto.ssoConnectors[0]?.config).not.toHaveProperty('scope')
    // Leaving SSO turns Logto's single sign-on back off.
    await logto.client.reconcileSetup({ ...base, socialProviders: [] })
    expect(logto.signInExperience()).toMatchObject({ singleSignOnEnabled: false })
  })

  it('keeps single sign-on on for organizations’ connectors without touching them', async () => {
    const logto = fakeLogto()
    const owned = { id: 'org-sso', providerName: 'OIDC', connectorName: 'org-1', domains: ['example.test'] }
    logto.ssoConnectors.push(owned)
    const desired = { ...base, socialProviders: [], organizationSso: true }

    await logto.client.reconcileSetup(desired)
    expect(logto.signInExperience()).toMatchObject({ singleSignOnEnabled: true })
    expect(logto.patches).toEqual([])
    await expect(logto.client.inspectSetup(desired)).resolves.toMatchObject({
      sso: null,
      signInExperienceMatches: true
    })
    expect(logto.ssoConnectors).toEqual([owned])
    await logto.client.reconcileSetup({ ...base, socialProviders: [] })
    expect(logto.signInExperience()).toMatchObject({ singleSignOnEnabled: false })
  })

  it('deletes a removed managed connector, reports it until then, and leaves organizations’ connectors alone', async () => {
    const logto = fakeLogto()
    const owned = { id: 'org-sso', providerName: 'OIDC', connectorName: 'org-1', domains: ['example.test'] }
    logto.ssoConnectors.push(owned)
    await logto.client.createSsoConnector({ providerName: 'OIDC', displayName: 'Example SSO' })
    const desired = { ...base, socialProviders: [], organizationSso: true }

    // Between create and configure the document still holds the connector, so nothing is deleted.
    await logto.client.reconcileSetup(desired)
    expect(logto.ssoConnectors.map((connector) => connector.id)).toEqual(['org-sso', 'sso-1'])

    await expect(logto.client.inspectSetup({ ...desired, ssoRemoved: true })).resolves.toMatchObject({
      sso: { id: 'sso-1', exists: true, matches: false, diff: [{ field: 'SSO connector', expected: 'Removed' }] }
    })
    await expect(logto.client.reconcileSetup({ ...desired, ssoRemoved: true })).resolves.toMatchObject({
      changed: true,
      ssoConnectorsDeleted: ['sso-1']
    })
    expect(logto.ssoConnectors).toEqual([owned])
    await expect(logto.client.inspectSetup({ ...desired, ssoRemoved: true })).resolves.toMatchObject({ sso: null })
    await expect(logto.client.deleteManagedSsoConnectors()).resolves.toEqual([])
  })

  it('keeps members from editing their own address while organizations run their own SSO', async () => {
    const editable = { social: 'Edit', email: 'Edit', name: 'Off' }
    const logto = fakeLogto({ accountCenterFields: editable })
    const desired = { ...base, socialProviders: [], organizationSso: true }

    await expect(logto.client.inspectSetup(desired)).resolves.toMatchObject({
      accountEmail: {
        matches: false,
        diff: [{ field: 'Account center email', current: 'Edit', expected: 'ReadOnly or Off' }]
      }
    })
    await expect(logto.client.reconcileSetup(desired)).resolves.toMatchObject({ accountEmailChanged: true })
    // Only the address changes; the other permissions, social linking included, stay.
    expect(logto.accountCenterFields()).toEqual({ social: 'Edit', email: 'ReadOnly', name: 'Off' })
    await expect(logto.client.reconcileSetup(desired)).resolves.toMatchObject({ accountEmailChanged: false })
    await expect(logto.client.inspectSetup(desired)).resolves.toMatchObject({ accountEmail: { matches: true } })

    // Off is as good as read-only, and without the declaration the setting is not Setup's.
    const off = fakeLogto({ accountCenterFields: { social: 'Edit' } })
    await expect(off.client.inspectSetup(desired)).resolves.toMatchObject({ accountEmail: { matches: true } })
    const undeclared = fakeLogto({ accountCenterFields: editable })
    await expect(undeclared.client.inspectSetup({ ...base, socialProviders: [] })).resolves.toMatchObject({
      accountEmail: null
    })
    await undeclared.client.reconcileSetup({ ...base, socialProviders: [] })
    expect(undeclared.accountCenterFields()).toEqual(editable)
  })

  it('owns the access-token claims script only while organizations run their own SSO or sign-in links are on', async () => {
    const handWritten = { script: 'const getCustomJwtClaims = async () => ({ roles: [] })' }
    const logto = fakeLogto({ accessTokenClaims: handWritten })
    const desired = { ...base, socialProviders: [], organizationSso: true }

    await expect(logto.client.inspectSetup(desired)).resolves.toMatchObject({
      tokenClaims: {
        matches: false,
        diff: [{ field: 'Access token claims', current: 'Different script', expected: 'Managed script' }]
      }
    })
    await expect(logto.client.reconcileSetup(desired)).resolves.toMatchObject({ tokenClaimsChanged: true })
    expect(logto.accessTokenClaims()).toEqual({ script: ACCESS_TOKEN_CLAIMS_SCRIPT })
    await expect(logto.client.reconcileSetup(desired)).resolves.toMatchObject({ tokenClaimsChanged: false })
    await expect(logto.client.inspectSetup(desired)).resolves.toMatchObject({
      tokenClaims: { matches: true, diff: [] }
    })

    // Sign-in by an emailed link reads a claim of the same script, so it is Setup's then too.
    const links = fakeLogto({ accessTokenClaims: handWritten })
    const linked = { ...base, socialProviders: [], emailSignIn: true }
    await expect(links.client.inspectSetup(linked)).resolves.toMatchObject({ tokenClaims: { matches: false } })
    await expect(links.client.reconcileSetup(linked)).resolves.toMatchObject({ tokenClaimsChanged: true })
    expect(links.accessTokenClaims()).toEqual({ script: ACCESS_TOKEN_CLAIMS_SCRIPT })

    // Without the declaration the script is not Setup's, so it is neither checked nor replaced.
    const other = fakeLogto({ accessTokenClaims: handWritten })
    await expect(other.client.inspectSetup({ ...base, socialProviders: [] })).resolves.toMatchObject({
      tokenClaims: null
    })
    await expect(other.client.reconcileSetup({ ...base, socialProviders: [] })).resolves.toMatchObject({
      tokenClaimsChanged: false
    })
    expect(other.accessTokenClaims()).toEqual(handWritten)
    // A deployment with no script yet gets one.
    const empty = fakeLogto()
    await expect(empty.client.inspectSetup(desired)).resolves.toMatchObject({
      tokenClaims: { matches: false, diff: [{ current: 'Missing' }] }
    })
  })

  it('names a connector deleted in Logto and carries Logto’s reason for a refused setting', async () => {
    const missing = fakeLogto()
    const sso = {
      connectorId: 'sso-gone',
      displayName: 'Example SSO',
      providerName: 'SAML' as const,
      domains: [],
      config: { metadataUrl: 'https://idp.example.test/metadata' }
    }
    await expect(missing.client.reconcileSetup({ ...base, sso })).rejects.toMatchObject({
      code: 'SSO_CONNECTOR_MISSING'
    })
    await expect(missing.client.inspectSetup({ ...base, sso })).resolves.toMatchObject({
      sso: { id: 'sso-gone', exists: false, matches: false }
    })

    const refused = fakeLogto({ rejectConfig: 'connector config invalid' })
    const { id } = await refused.client.createSsoConnector({ providerName: 'SAML', displayName: 'Example SSO' })
    const error = await refused.client
      .reconcileSetup({ ...base, sso: { ...sso, connectorId: id } })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(LogtoManagementError)
    expect(error).toMatchObject({ code: 'SSO_CONNECTOR_REJECTED', status: 400 })
    expect((error as Error).message).toContain('connector config invalid')
    expect((error as Error).message).toContain('SSRF_ALLOWED_ADDRESSES')
  })
})
