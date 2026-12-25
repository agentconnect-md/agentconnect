// @vitest-environment happy-dom
/** The Setup page's Email sign-in section against the real routes: it offers the starting list, shows what a refusal names, and asks in the page before turning the feature off. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { HTMLElement, HTMLInputElement, Window } from 'happy-dom'
import {
  DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
  type DeploymentConfigStore,
  type DeploymentConfigValuesV1
} from '@agentconnect.md/control-plane/deployment-config-store'
import { DEFAULT_EMAIL_SIGN_IN_DOMAINS } from '@agentconnect.md/control-plane/email-sign-in-policy'
import { buildSetupServer } from '../src/server/index.js'
import { SETUP_HTML } from '../src/server/html.js'

const LOGTO = 'https://login.example.test'

const ready: DeploymentConfigValuesV1 = {
  ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
  auth: {
    mode: 'oidc',
    audience: 'web-app',
    browserClient: { appId: 'web-app', apiResource: null },
    socialProviders: ['github', 'azuread'],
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

let running: FastifyInstance | undefined
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await running?.close()
  running = undefined
})

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
})

function server(values: DeploymentConfigValuesV1, microsoftCopies: boolean, reconcileFails = false) {
  const reconciles: Array<boolean | undefined> = []
  const sealed = new Map<string, string>([['logto.managementAppSecret', 'm2m-secret']])
  const rows = () =>
    [...sealed.keys()].map((key) => ({
      key,
      configured: true,
      fingerprint: 'sha256:fingerprint',
      updatedAt: new Date(0)
    }))
  const admin = {
    schemaVersion: 1 as const,
    revision: 4,
    values,
    secrets: rows(),
    adminClaimedFor: null,
    updatedAt: new Date(0)
  }
  const store = {
    getAdmin: async () => admin,
    replace: async (input: { values: DeploymentConfigValuesV1; secrets?: Record<string, string | null> }) => {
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
  const logto = (async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/oidc/token')) return Response.json({ access_token: 'token', expires_in: 3600 })
    if (url === `${LOGTO}/api/connectors`) {
      return Response.json([
        {
          id: 'connector-azuread',
          connectorId: 'azuread-universal',
          type: 'Social',
          target: 'azuread',
          config: { disableEmailSync: !microsoftCopies },
          formItems: [{ key: 'disableEmailSync' }]
        }
      ])
    }
    if (url === `${LOGTO}/api/sso-connectors`) return Response.json([])
    return new Response('{}', { status: 404 })
  }) as typeof fetch
  const app = buildSetupServer({
    store,
    publicUrl: 'http://localhost:8091',
    fetch: logto,
    makeLogtoSetupClient: () => ({
      reconcileSetup: async (desired) => {
        reconciles.push(desired.emailSignIn)
        if (reconcileFails) throw new Error('logto down')
        return {
          changed: true,
          application: { id: 'web-app', created: false, changed: false },
          connectors: [],
          sso: null,
          ssoConnectorsDeleted: [],
          signInExperienceChanged: false,
          tokenClaimsChanged: true,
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
  return { app, admin, reconciles }
}

const page = globalThis as unknown as Window
const byId = (id: string) => page.document.getElementById(id) as HTMLElement
const field = (id: string) => byId(id) as HTMLInputElement

/** Boots the page with its requests answered by the real routes, as a signed-in administrator. */
async function openPage(app: FastifyInstance) {
  const confirm = vi.fn(() => false)
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const url = String(input)
    // The page signs in through OIDC; the routes underneath run without authentication.
    if (url === '/api/v1/auth-config') return Response.json({ mode: 'oidc', claimAvailable: false })
    if (url === '/api/v1/check/logto') return Response.json({ findings: [] })
    const reply = await app.inject({
      method: (init.method ?? 'GET') as 'GET',
      url,
      ...(init.body ? { payload: String(init.body), headers: { 'content-type': 'application/json' } } : {})
    })
    return new Response(reply.body, { status: reply.statusCode, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('confirm', confirm)
  sessionStorage.setItem('agentconnect.setup.token', 'example-id-token')
  page.document.body.innerHTML = /<body>([\s\S]*)<script>/.exec(SETUP_HTML)![1]!
  new Function(/<script>([\s\S]*?)<\/script>/.exec(SETUP_HTML)![1]!)()
  await vi.waitFor(() => expect(byId('setup').hidden).toBe(false))
  await vi.waitFor(() => expect(byId('email-sign-in-status').textContent).not.toBe(''))
  return { confirm }
}

describe('Setup page: Email sign-in', () => {
  it('offers the starting list while off, and turns on with what the operator kept', async () => {
    const { app, admin, reconciles } = server(ready, false)
    await openPage(app)
    expect(byId('email-sign-in-match').textContent).toBe('Off')
    expect(field('email-sign-in-domains').value.split('\n')).toEqual([...DEFAULT_EMAIL_SIGN_IN_DOMAINS])
    expect(byId('save-email-sign-in').textContent).toBe('Turn on email sign-in')
    expect(byId('clear-email-sign-in').hidden).toBe(true)

    field('email-sign-in-domains').value = ' Example.test,\n@mail.example.test \n'
    field('email-sign-in-limit').value = '200'
    // One source's share is refused in the page while it is more than the address's day.
    field('email-sign-in-address-limit').value = '4'
    byId('save-email-sign-in').click()
    await vi.waitFor(() => expect(byId('message').className).toBe('error'))
    expect(admin.values.emailSignIn ?? null).toBeNull()
    field('email-sign-in-source-limit').value = '2'
    field('email-sign-in-source-short-limit').value = '30'
    // Business mail is the operator's choice, off until ticked, and refused in the page without a Turnstile site.
    expect(field('email-sign-in-hosted-mail').checked).toBe(false)
    field('email-sign-in-hosted-mail').checked = true
    byId('save-email-sign-in').click()
    await vi.waitFor(() => expect(byId('message').textContent).toContain('Business mail needs a Turnstile site'))
    expect(admin.values.emailSignIn ?? null).toBeNull()
    field('email-sign-in-hosted-mail').checked = false
    byId('save-email-sign-in').click()
    await vi.waitFor(() => expect(byId('email-sign-in-match').textContent).toBe('On'))
    expect(admin.values.emailSignIn).toEqual({
      allowedDomains: ['example.test', 'mail.example.test'],
      allowHostedMail: false,
      dailySendLimit: 200,
      addressDailyLimit: 4,
      addressSourceDailyLimit: 2,
      addressTenMinuteLimit: 3,
      sourceTenMinuteLimit: 30
    })
    expect(field('email-sign-in-address-limit').value).toBe('4')
    expect(field('email-sign-in-source-limit').value).toBe('2')
    expect(byId('email-sign-in-status').textContent).toBe(
      'Links go to addresses on 2 domains, at most 200 a day, without Turnstile.'
    )
    expect(field('email-sign-in-hosted-mail').checked).toBe(false)
    expect(field('email-sign-in-domains').value).toBe('example.test\nmail.example.test')
    expect(byId('save-email-sign-in').textContent).toBe('Save email sign-in')
    expect(byId('message').textContent).toBe('Email sign-in saved. Restart AgentConnect to apply it.')
    // Saving reconciled Logto with the feature on: that is what installs the claim a link sign-in is admitted by.
    expect(reconciles).toEqual([true])

    // The starting list is one click away again.
    byId('reset-email-sign-in-domains').click()
    expect(field('email-sign-in-domains').value.split('\n')).toEqual([...DEFAULT_EMAIL_SIGN_IN_DOMAINS])
  })

  it('says so when Logto could not be reconciled after the save', async () => {
    const { app, admin } = server(ready, false, true)
    await openPage(app)
    byId('save-email-sign-in').click()
    await vi.waitFor(() => expect(byId('message').textContent).toContain('The Logto reconcile failed'))
    expect(byId('message').className).toBe('error')
    expect(admin.values.emailSignIn).toBeTruthy()
  })

  it('shows which connector is in the way when the save is refused', async () => {
    const { app, admin } = server(ready, true)
    await openPage(app)
    byId('save-email-sign-in').click()
    await vi.waitFor(() => expect(byId('email-sign-in-drift').hidden).toBe(false))
    expect(byId('email-sign-in-drift').textContent).toContain('Cannot be turned on yet')
    expect(byId('email-sign-in-drift').textContent).toContain('azuread connector Disable Email Sync')
    expect(byId('message').className).toBe('error')
    expect(admin.values.emailSignIn ?? null).toBeNull()
    expect(byId('email-sign-in-match').textContent).toBe('Off')
  })

  it('asks in the page before turning off, and never through a browser dialog', async () => {
    const on = {
      ...ready,
      emailSignIn: {
        allowedDomains: ['example.test'],
        allowHostedMail: false,
        dailySendLimit: 5000,
        addressDailyLimit: 20,
        addressSourceDailyLimit: 5,
        addressTenMinuteLimit: 3,
        sourceTenMinuteLimit: 10
      }
    }
    const { app, admin } = server(on, false)
    const { confirm } = await openPage(app)
    expect(byId('email-sign-in-match').textContent).toBe('On')
    expect(byId('clear-email-sign-in').hidden).toBe(false)
    expect(byId('email-sign-in-off-confirm').hidden).toBe(true)

    byId('clear-email-sign-in').click()
    expect(byId('email-sign-in-off-confirm').hidden).toBe(false)
    expect(byId('clear-email-sign-in').hidden).toBe(true)
    byId('cancel-clear-email-sign-in').click()
    expect(byId('email-sign-in-off-confirm').hidden).toBe(true)
    expect(admin.values.emailSignIn).toBeTruthy()

    byId('clear-email-sign-in').click()
    byId('confirm-clear-email-sign-in').click()
    await vi.waitFor(() => expect(byId('email-sign-in-match').textContent).toBe('Off'))
    expect(admin.values.emailSignIn).toBeNull()
    expect(byId('email-sign-in-off-confirm').hidden).toBe(true)
    expect(confirm).not.toHaveBeenCalled()
  })
})
