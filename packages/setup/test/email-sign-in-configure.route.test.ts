/** Setup → Email sign-in (email-link-sign-in.md §4, §10): the section is saved only while no connector in Logto can copy an unproven address, and the Turnstile secret is checked and write-only. */
import { Script } from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
  type DeploymentConfigStore,
  type DeploymentConfigValuesV1
} from '@agentconnect.md/control-plane/deployment-config-store'
import { DEFAULT_EMAIL_SIGN_IN_DOMAINS } from '@agentconnect.md/control-plane/email-sign-in-policy'
import { buildSetupServer } from '../src/server/index.js'
import { SETUP_HTML } from '../src/server/html.js'
import { TURNSTILE_VERIFY_URL } from '../src/turnstile-probe.js'

const SECRET = 'example-turnstile-secret'
const LOGTO = 'https://login.example.test'

const ready: DeploymentConfigValuesV1 = {
  ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
  auth: {
    mode: 'oidc',
    audience: 'web-app',
    browserClient: { appId: 'web-app', apiResource: null },
    socialProviders: ['github', 'azuread', 'feishu'],
    sso: null
  },
  logto: {
    managementAppId: 'm2m-1',
    managementResource: 'https://default.logto.app/api',
    browser: null,
    githubConnector: null
  },
  email: { mailDomain: 'mail.example.test', accountId: '0123456789abcdef0123456789abcdef' }
}

const BROWSER = { applicationName: 'AgentConnect', apiResource: null }

interface Connector {
  id: string
  connectorId: string
  type: 'Social' | 'Email'
  target: string
  name?: string
  /** Whether the installed connector offers the Disable Email Sync setting, and what it is set to. */
  disableEmailSync?: boolean
  config?: Record<string, unknown>
}

const FACTORIES: Record<string, string> = { github: 'github-universal', azuread: 'azuread-universal' }

const social = (
  target: string,
  disableEmailSync?: boolean,
  name?: string,
  over: Pick<Connector, 'connectorId' | 'config'> | object = {}
): Connector => ({
  id: `connector-${target}`,
  connectorId: FACTORIES[target] ?? 'oauth2',
  type: 'Social',
  target,
  ...(name ? { name } : {}),
  ...(disableEmailSync === undefined ? {} : { disableEmailSync }),
  ...over
})

const SAFE = [social('github'), social('azuread', true), social('feishu-oauth', true, 'Feishu')]

let running: FastifyInstance | undefined
afterEach(async () => {
  await running?.close()
  running = undefined
})

interface Replaced {
  values: DeploymentConfigValuesV1
  secrets?: Record<string, string | null>
}

function server(
  opts: {
    values?: DeploymentConfigValuesV1
    secrets?: Record<string, string>
    connectors?: Connector[]
    /** The SSO connectors Logto holds. */
    ssoConnectors?: Array<Record<string, unknown>>
    /** The secret key Cloudflare knows. */
    knownSecret?: string
    logtoDown?: boolean
    cloudflareDown?: boolean
    /** Runs while the Turnstile check is in flight, as another request would. */
    duringProbe?: (connectors: Connector[]) => void
  } = {}
) {
  const writes: Replaced[] = []
  const probed: string[] = []
  const reconciles: Array<boolean | undefined> = []
  const sealed = new Map(Object.entries({ 'logto.managementAppSecret': 'm2m-secret', ...opts.secrets }))
  const connectors = [...(opts.connectors ?? SAFE)]
  const rows = () =>
    [...sealed.keys()].map((key) => ({
      key,
      configured: true,
      fingerprint: 'sha256:fingerprint' as string | null,
      updatedAt: new Date(0) as Date | null
    }))
  const admin = {
    schemaVersion: 1 as const,
    revision: 4,
    values: opts.values ?? ready,
    secrets: rows(),
    adminClaimedFor: null,
    updatedAt: new Date(0)
  }
  const store = {
    getAdmin: async () => admin,
    replace: async (input: Replaced & { expectedRevision: number }) => {
      writes.push({ values: input.values, ...(input.secrets ? { secrets: input.secrets } : {}) })
      admin.values = input.values
      admin.revision += 1
      for (const [key, value] of Object.entries(input.secrets ?? {})) {
        if (value === null) sealed.delete(key)
        else sealed.set(key, value)
      }
      admin.secrets = rows()
      return admin
    },
    getRuntime: async () => ({ values: admin.values, secrets: Object.fromEntries(sealed), revision: admin.revision }),
    markAdminClaimed: async () => {}
  } as unknown as DeploymentConfigStore
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input)
    if (url === TURNSTILE_VERIFY_URL) {
      if (opts.cloudflareDown) throw new TypeError('fetch failed')
      const secret = new URLSearchParams(String(init.body)).get('secret')!
      probed.push(secret)
      opts.duringProbe?.(connectors)
      return Response.json({
        success: false,
        'error-codes': [secret === (opts.knownSecret ?? SECRET) ? 'invalid-input-response' : 'invalid-input-secret']
      })
    }
    if (!url.startsWith(LOGTO) || opts.logtoDown) throw new TypeError('fetch failed')
    if (url.endsWith('/oidc/token')) return Response.json({ access_token: 'token', expires_in: 3600 })
    if (url.endsWith('/api/connectors')) {
      return Response.json(
        connectors.map((connector) => ({
          id: connector.id,
          connectorId: connector.connectorId,
          type: connector.type,
          target: connector.target,
          ...(connector.name ? { name: { en: connector.name } } : {}),
          config: {
            ...connector.config,
            ...(connector.disableEmailSync === undefined ? {} : { disableEmailSync: connector.disableEmailSync })
          },
          formItems: connector.disableEmailSync === undefined ? [] : [{ key: 'disableEmailSync' }]
        }))
      )
    }
    if (url.endsWith('/api/sso-connectors')) return Response.json(opts.ssoConnectors ?? [])
    return new Response('{}', { status: 404 })
  }) as typeof fetch
  const app = buildSetupServer({
    store,
    publicUrl: 'http://localhost:8091',
    fetch: fetchImpl,
    makeLogtoSetupClient: () => ({
      reconcileSetup: async (_desired, options) => {
        reconciles.push(options?.noAddressCopying)
        return {
          changed: true,
          application: { id: 'web-app', created: false, changed: false },
          connectors: [],
          sso: null,
          ssoConnectorsDeleted: [],
          signInExperienceChanged: true,
          tokenClaimsChanged: false,
          accountEmailChanged: false,
          adminRoleCreated: false
        }
      },
      createSsoConnector: async () => {
        throw new Error('not used here')
      },
      deleteManagedSsoConnectors: async () => []
    }),
    localAuthBootstrap: {
      issuer: `${LOGTO}/oidc`,
      services: {
        web: 'https://console.example.test',
        controlPlane: 'https://api.example.test',
        relay: 'https://relay.example.test'
      }
    }
  })
  running = app
  return { app, writes, probed, reconciles }
}

const configure = (app: FastifyInstance, emailSignIn: unknown) =>
  app.inject({ method: 'POST', url: '/api/v1/configure/email-sign-in', payload: { emailSignIn } })

describe('POST /api/v1/configure/email-sign-in', () => {
  it('saves the allowed domains with the default daily limit and asks for a restart', async () => {
    const { app, writes } = server()
    const response = await configure(app, { allowedDomains: [' Example.TEST ', 'mail.example.test'] })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ revision: 5, restartRequired: true, mailConnector: false })
    expect(writes).toHaveLength(1)
    expect(writes[0]!.values.emailSignIn).toEqual({
      allowedDomains: ['example.test', 'mail.example.test'],
      allowHostedMail: false,
      dailySendLimit: 5000,
      addressDailyLimit: 20,
      addressSourceDailyLimit: 5,
      addressTenMinuteLimit: 3,
      sourceTenMinuteLimit: 10
    })
    // Business mail is saved only when the operator asks for it, and only behind a Turnstile site.
    const hosted = server()
    const bare = await configure(hosted.app, { allowedDomains: ['example.test'], allowHostedMail: true })
    expect(bare.statusCode).toBe(400)
    expect(bare.json().message).toBe('email sign-in allows hosted mail only with a Turnstile site')
    expect(hosted.writes).toHaveLength(0)
    const guarded = { allowedDomains: ['example.test'], allowHostedMail: true, turnstileSiteKey: 'site-1' }
    expect((await configure(hosted.app, { ...guarded, turnstileSecretKey: SECRET })).statusCode).toBe(200)
    expect(hosted.writes[0]!.values.emailSignIn).toMatchObject({ allowHostedMail: true, turnstileSiteKey: 'site-1' })
    // No Turnstile site: a secret left from an earlier one is cleared.
    expect(writes[0]!.secrets).toEqual({ 'emailSignIn.turnstileSecretKey': null })
  })

  it('refuses while Logto copies an unproven address onto accounts, whatever the connector is called', async () => {
    const copying = server({
      connectors: [social('github', false), social('azuread', false), social('feishu-oauth', false, 'Feishu')]
    })
    const response = await configure(copying.app, { allowedDomains: ['example.test'] })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({
      code: 'EMAIL_SYNC_ON',
      diff: [
        { field: 'azuread connector Disable Email Sync', current: 'Off', expected: 'On' },
        { field: 'Feishu connector Disable Email Sync', current: 'Off', expected: 'On' }
      ]
    })
    expect(copying.writes).toHaveLength(0)

    // A Logto that cannot switch copying off is no better than one that has it on.
    const old = server({ connectors: [social('azuread'), social('feishu-oauth', true, 'Feishu')] })
    const refused = await configure(old.app, { allowedDomains: ['example.test'] })
    expect(refused.statusCode).toBe(409)
    expect(refused.json().diff).toEqual([
      {
        field: 'azuread connector',
        current: 'Logto cannot switch Disable Email Sync',
        expected: 'Logto 1.46.0 or later, or the connector deleted'
      }
    ])
    expect(old.writes).toHaveLength(0)
  })

  it('reads the SSO connector Logto holds, not the one the document describes', async () => {
    const managed = (providerName: string, trustUnverifiedEmail: boolean) => ({
      id: 'sso-1',
      providerName,
      connectorName: 'agentconnect-sso',
      domains: [],
      branding: {},
      config: { trustUnverifiedEmail }
    })
    // Saved as not trusting, and not reconciled yet: Logto still passes on an address nobody verified.
    const trusting = server({ ssoConnectors: [managed('OIDC', true)] })
    const refused = await configure(trusting.app, { allowedDomains: ['example.test'] })
    expect(refused.statusCode).toBe(409)
    expect(refused.json().diff).toEqual([expect.objectContaining({ field: 'Logto SSO connector agentconnect-sso' })])
    expect(trusting.writes).toHaveLength(0)
    expect(
      (await configure(server({ ssoConnectors: [managed('SAML', false)] }).app, { allowedDomains: ['example.test'] }))
        .statusCode
    ).toBe(409)
    // One made by hand in Logto signs in like Setup's own, whatever it is called.
    for (const byHand of [
      { ...managed('SAML', false), connectorName: 'legacy' },
      { ...managed('OIDC', true), connectorName: 'by-hand' }
    ]) {
      const held = await configure(server({ ssoConnectors: [byHand] }).app, { allowedDomains: ['example.test'] })
      expect(held.statusCode).toBe(409)
      expect(held.json().diff[0].field).toBe(`Logto SSO connector ${byHand.connectorName}`)
    }
    // An organization's own is held to the organization rule by the Control Plane.
    const others = server({
      ssoConnectors: [managed('OIDC', false), { ...managed('SAML', true), connectorName: 'org-1' }]
    })
    expect((await configure(others.app, { allowedDomains: ['example.test'] })).statusCode).toBe(200)
  })

  it('holds the whole-document save to the same rule when it turns the feature on', async () => {
    const emailSignIn = {
      allowedDomains: ['example.test'],
      allowHostedMail: false,
      dailySendLimit: 5000,
      addressDailyLimit: 20,
      addressSourceDailyLimit: 5,
      addressTenMinuteLimit: 3,
      sourceTenMinuteLimit: 10
    }
    const put = (app: FastifyInstance, values: DeploymentConfigValuesV1) =>
      app.inject({ method: 'PUT', url: '/api/v1/deployment-config', payload: { expectedRevision: 4, values } })

    const copying = server({ connectors: [social('azuread', false)] })
    const refused = await put(copying.app, { ...ready, emailSignIn })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'EMAIL_SYNC_ON' })
    expect(copying.writes).toHaveLength(0)
    // The rest of the document is saved as before.
    expect((await put(copying.app, ready)).statusCode).toBe(200)

    const down = server({ logtoDown: true })
    expect((await put(down.app, { ...ready, emailSignIn })).statusCode).toBe(502)
    expect(down.writes).toHaveLength(0)

    const safe = server()
    expect((await put(safe.app, { ...ready, emailSignIn })).statusCode).toBe(200)
    expect(safe.writes[0]!.values.emailSignIn).toEqual(emailSignIn)

    // Already on, with a connector that came to copy since: the section cannot be changed, and the rest still can.
    const on = { ...ready, emailSignIn }
    const drifted = server({ values: on, connectors: [social('azuread', false)] })
    const wider = { ...emailSignIn, allowedDomains: ['example.test', 'other.example.test'] }
    expect((await put(drifted.app, { ...on, emailSignIn: wider })).statusCode).toBe(409)
    expect(drifted.writes).toHaveLength(0)
    expect((await put(drifted.app, on)).statusCode).toBe(200)
  })

  it('checks a connector the deployment no longer offers: Logto still signs in through it', async () => {
    const values: DeploymentConfigValuesV1 = { ...ready, auth: { ...ready.auth, socialProviders: ['github'] } as never }
    for (const left of [social('azuread', false), social('azuread')]) {
      const { app, writes } = server({ values, connectors: [social('github', false), left] })
      const response = await configure(app, { allowedDomains: ['example.test'] })
      expect(response.statusCode).toBe(409)
      expect(response.json().code).toBe('EMAIL_SYNC_ON')
      expect(response.json().message).toContain('until it is deleted in Logto')
      expect(writes).toHaveLength(0)
    }
  })

  it('checks every connector Logto holds, renamed, hand-made or demo, and passes those that keep no unproven address', async () => {
    const refused = async (connector: Connector, field: string) => {
      const { app, writes } = server({ connectors: [...SAFE, connector] })
      const response = await configure(app, { allowedDomains: ['example.test'] })
      expect(response.statusCode, field).toBe(409)
      expect(response.json().diff[0].field, field).toContain(field)
      expect(writes).toHaveLength(0)
    }
    // A regional connector under another name is no less a connector.
    await refused(social('feishu-oauth', false, 'Feishu (old)'), 'Feishu (old)')
    await refused(social('custom'), 'custom')
    await refused(
      social('corp', undefined, 'Corp', { connectorId: 'oidc', config: { trustUnverifiedEmail: true } }),
      'Corp'
    )
    await refused({ ...social('demo', undefined, 'Demo'), connectorId: 'logto-social-demo' }, 'Demo')

    const { app } = server({
      connectors: [
        ...SAFE,
        social('gitlab', undefined, 'GitLab', { connectorId: 'oidc', config: { trustUnverifiedEmail: false } }),
        social('mattermost', undefined, 'Mattermost', {
          config: { profileMap: { id: 'id', email: '__disabled_unverified_email__' } }
        }),
        social('custom', true)
      ]
    })
    expect((await configure(app, { allowedDomains: ['example.test'] })).statusCode).toBe(200)
  })

  it('counts a provider saved to be offered at the next Logto reconcile', async () => {
    const pending: DeploymentConfigValuesV1 = {
      ...ready,
      auth: { ...ready.auth, socialProviders: ['github'] } as never,
      logto: { ...ready.logto!, browser: { ...BROWSER, socialProviders: ['github', 'azuread'] } }
    }
    const { app, writes } = server({ values: pending, connectors: [social('github'), social('azuread', false)] })
    const response = await configure(app, { allowedDomains: ['example.test'] })
    expect(response.statusCode).toBe(409)
    expect(response.json().code).toBe('EMAIL_SYNC_ON')
    expect(writes).toHaveLength(0)
  })

  it('reads the connectors when it writes, so one created while the save waited is not missed', async () => {
    // Microsoft is saved to be offered and has no connector yet; a reconcile creates it on an old Logto while Cloudflare is being asked.
    const staged: DeploymentConfigValuesV1 = {
      ...ready,
      auth: { ...ready.auth, socialProviders: ['github'] } as never,
      logto: { ...ready.logto!, browser: { ...BROWSER, socialProviders: ['github', 'azuread'] } }
    }
    const { app, writes } = server({
      values: staged,
      connectors: [social('github')],
      duringProbe: (connectors) => connectors.push(social('azuread'))
    })
    const response = await configure(app, {
      allowedDomains: ['example.test'],
      turnstileSiteKey: 'site-1',
      turnstileSecretKey: SECRET
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().code).toBe('EMAIL_SYNC_ON')
    expect(writes).toHaveLength(0)
  })

  it('has the Logto reconcile test a provider added after the feature was turned on', async () => {
    const browser = { ...BROWSER, socialProviders: ['azuread', 'feishu', 'discord'] }
    const emailSignIn = {
      allowedDomains: ['example.test'],
      allowHostedMail: false,
      dailySendLimit: 5000,
      addressDailyLimit: 20,
      addressSourceDailyLimit: 5,
      addressTenMinuteLimit: 3,
      sourceTenMinuteLimit: 10
    }
    const on = server({ values: { ...ready, logto: { ...ready.logto!, browser }, emailSignIn } })
    expect((await on.app.inject({ method: 'POST', url: '/api/v1/reconcile/logto', payload: {} })).statusCode).toBe(200)
    expect(on.reconciles).toEqual([true])

    // Without sign-in links the reconcile asks for no such test.
    const off = server({ values: { ...ready, logto: { ...ready.logto!, browser } } })
    expect((await off.app.inject({ method: 'POST', url: '/api/v1/reconcile/logto', payload: {} })).statusCode).toBe(200)
    expect(off.reconciles).toEqual([undefined])
  })

  it('says when Logto has a mail connector of its own', async () => {
    const { app } = server({
      connectors: [...SAFE, { id: 'mail', connectorId: 'simple-mail-transfer-protocol', type: 'Email', target: 'smtp' }]
    })
    const response = await configure(app, { allowedDomains: ['example.test'] })
    expect(response.statusCode).toBe(200)
    expect(response.json().mailConnector).toBe(true)
  })

  it('checks a Turnstile secret with Cloudflare, seals it, and keeps it for the same site', async () => {
    const { app, writes, probed } = server()
    const input = { allowedDomains: ['example.test'], turnstileSiteKey: 'site-1' }

    const missing = await configure(app, input)
    expect(missing.statusCode).toBe(400)
    expect(missing.json().message).toBe('a new Turnstile site requires its secret key')

    const wrong = await configure(app, { ...input, turnstileSecretKey: 'not-the-secret' })
    expect(wrong.statusCode).toBe(400)
    expect(wrong.json().message).toContain('does not know this Turnstile secret key')
    expect(writes).toHaveLength(0)

    expect((await configure(app, { ...input, turnstileSecretKey: SECRET })).statusCode).toBe(200)
    expect(probed).toEqual(['not-the-secret', SECRET])
    expect(writes[0]).toMatchObject({
      values: { emailSignIn: { turnstileSiteKey: 'site-1' } },
      secrets: { 'emailSignIn.turnstileSecretKey': SECRET }
    })

    // The same site keeps its sealed secret; another site needs its own.
    const limits = {
      dailySendLimit: 50,
      addressDailyLimit: 8,
      addressSourceDailyLimit: 2,
      addressTenMinuteLimit: 4,
      sourceTenMinuteLimit: 30
    }
    expect((await configure(app, { ...input, ...limits })).statusCode).toBe(200)
    expect(writes[1]!.values.emailSignIn).toMatchObject({ ...limits, turnstileSiteKey: 'site-1' })
    expect(writes[1]!.secrets).toBeUndefined()
    expect((await configure(app, { ...input, turnstileSiteKey: 'site-2' })).statusCode).toBe(400)
  })

  it('saves nothing when Cloudflare or Logto cannot be reached', async () => {
    const cloudflare = server({ cloudflareDown: true })
    const unchecked = await configure(cloudflare.app, {
      allowedDomains: ['example.test'],
      turnstileSiteKey: 'site-1',
      turnstileSecretKey: SECRET
    })
    expect(unchecked.statusCode).toBe(502)
    const logto = server({ logtoDown: true })
    expect((await configure(logto.app, { allowedDomains: ['example.test'] })).statusCode).toBe(502)
    expect([...cloudflare.writes, ...logto.writes]).toHaveLength(0)
  })

  it('explains what the deployment still lacks, and what is no domain', async () => {
    const noMail = server({ values: { ...ready, email: null } })
    const refused = await configure(noMail.app, { allowedDomains: ['example.test'] })
    expect(refused.statusCode).toBe(400)
    expect(refused.json().message).toBe('email sign-in requires the deployment mail domain')

    const { app, writes } = server()
    const notDomain = await configure(app, { allowedDomains: ['someone@example.test'] })
    expect(notDomain.statusCode).toBe(400)
    expect(notDomain.json().message).toBe('enter email domains such as example.com, without an address or a path')
    expect((await configure(app, { allowedDomains: [] })).statusCode).toBe(400)
    expect(writes).toHaveLength(0)

    const noLogto = server({ values: { ...ready, logto: null } })
    expect((await configure(noLogto.app, { allowedDomains: ['example.test'] })).statusCode).toBe(409)
  })

  it('turns the feature off and clears the Turnstile secret', async () => {
    const { app, writes } = server({
      values: {
        ...ready,
        emailSignIn: {
          allowedDomains: ['example.test'],
          allowHostedMail: false,
          dailySendLimit: 5000,
          addressDailyLimit: 20,
          addressSourceDailyLimit: 5,
          addressTenMinuteLimit: 3,
          sourceTenMinuteLimit: 10,
          turnstileSiteKey: 's'
        }
      },
      secrets: { 'emailSignIn.turnstileSecretKey': SECRET }
    })
    const response = await configure(app, null)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ revision: 5, restartRequired: true })
    expect(writes[0]).toEqual({
      values: { ...ready, emailSignIn: null },
      secrets: { 'emailSignIn.turnstileSecretKey': null }
    })
  })
})

describe('the Setup page’s Email sign-in section', () => {
  it('ships a script that parses, the starting list, and every control it wires', () => {
    const script = /<script>([\s\S]*?)<\/script>/.exec(SETUP_HTML)?.[1]
    expect(script).toBeTruthy()
    expect(() => new Script(`(async () => {${script}\n})`)).not.toThrow()
    expect(script).toContain(`const defaultEmailSignInDomains = ${JSON.stringify(DEFAULT_EMAIL_SIGN_IN_DOMAINS)};`)
    for (const id of [
      'email-sign-in-section',
      'email-sign-in-match',
      'email-sign-in-status',
      'email-sign-in-drift',
      'email-sign-in-domains',
      'email-sign-in-hosted-mail',
      'email-sign-in-limit',
      'email-sign-in-site-key',
      'email-sign-in-secret',
      'save-email-sign-in',
      'reset-email-sign-in-domains',
      'clear-email-sign-in',
      'email-sign-in-off-confirm',
      'confirm-clear-email-sign-in',
      'cancel-clear-email-sign-in'
    ]) {
      expect(SETUP_HTML, id).toContain(`id="${id}"`)
    }
    // Turning it off asks in the page, never through a browser dialog.
    const off = /async function clearEmailSignIn\(\) \{[\s\S]*?\n    \}/.exec(script!)?.[0]
    expect(off).toBeTruthy()
    expect(off).not.toContain('window.confirm')
  })
})
