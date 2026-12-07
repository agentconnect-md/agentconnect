// @vitest-environment happy-dom
/** The Setup page's iOS push fields against the real routes: a saved .p8 is shown redacted, and clearing iOS keeps Android. */
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { HTMLElement, HTMLInputElement, Window } from 'happy-dom'
import {
  DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
  type DeploymentConfigStore,
  type DeploymentConfigValuesV1,
  type PushProviderStatusRecord
} from '@agentconnect.md/control-plane/deployment-config-store'
import { buildSetupServer } from '../src/server/index.js'
import { SETUP_HTML } from '../src/server/html.js'
import type { StartupPush } from '../src/startup-push.js'

const P8 = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString()
const FCM = { projectId: 'example-push-project', appIds: ['com.example.app'] }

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

function server(
  values: DeploymentConfigValuesV1,
  initial: Record<string, string>,
  startupPush?: StartupPush,
  pushStatus: PushProviderStatusRecord[] = []
) {
  const sealed = new Map(Object.entries(initial))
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
    getRuntime: async () => ({ values: admin.values, secrets: Object.fromEntries(sealed) }),
    markAdminClaimed: async () => {}
  } as unknown as DeploymentConfigStore
  const app = buildSetupServer({
    store,
    publicUrl: 'http://localhost:8091',
    fetch: (async () => Response.json({}, { status: 500 })) as typeof fetch,
    ...(startupPush ? { startupPush } : {}),
    pushStatus: { list: async () => pushStatus },
    localAuthBootstrap: {
      issuer: 'https://login.example.test/oidc',
      services: {
        web: 'https://console.example.test',
        controlPlane: 'https://api.example.test',
        relay: 'https://relay.example.test'
      }
    }
  })
  running = app
  return { app, admin, sealed }
}

async function openPage(app: FastifyInstance) {
  const statusReads = { count: 0 }
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const url = String(input)
    if (url === '/api/v1/auth-config') return Response.json({ mode: 'oidc', claimAvailable: false })
    if (url === '/api/v1/check/logto') return Response.json({ findings: [] })
    if (url === '/api/v1/deployment-config' && !init.method) statusReads.count += 1
    const reply = await app.inject({
      method: (init.method ?? 'GET') as 'GET',
      url,
      ...(init.body ? { payload: String(init.body), headers: { 'content-type': 'application/json' } } : {})
    })
    return new Response(reply.body, { status: reply.statusCode, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('confirm', () => true)
  sessionStorage.setItem('agentconnect.setup.token', 'example-id-token')
  const body = /<body>([\s\S]*)<script>/.exec(SETUP_HTML)![1]!
  const script = /<script>([\s\S]*?)<\/script>/.exec(SETUP_HTML)![1]!
  page.document.body.innerHTML = body
  new Function(script)()
  await vi.waitFor(() => expect(byId('setup').hidden).toBe(false))
  await vi.waitFor(() => expect(statusReads.count).toBeGreaterThanOrEqual(2))
}

const page = globalThis as unknown as Window
const byId = (id: string) => page.document.getElementById(id) as HTMLElement
const input = (id: string, value: string) => {
  ;(byId(id) as HTMLInputElement).value = value
}

describe('Setup page: iOS push', () => {
  it('saves the APNs key beside Firebase, shows it redacted, and clears iOS alone', async () => {
    const { app, admin, sealed } = server(
      { ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1, push: { mode: 'direct', fcm: FCM } },
      { 'push.fcm.serviceAccount': '{}' }
    )
    await openPage(app)
    expect(byId('apns-match').textContent).toBe('Off')

    input('apns-team-id-input', 'EXAMPLE123')
    input('apns-key-id-input', 'KEYEXAMPLE')
    input('apns-topics-input', 'com.example.app')
    input('apns-key', P8)
    byId('save-apns').click()
    await vi.waitFor(() => expect(byId('apns-match').textContent).toBe('On'))
    expect(admin.values.push).toEqual({
      mode: 'direct',
      fcm: FCM,
      apns: { teamId: 'EXAMPLE123', keyId: 'KEYEXAMPLE', topics: ['com.example.app'] }
    })
    expect(sealed.get('push.apns.p8')).toBe(P8)
    expect(byId('apns-key-display').textContent).toBe('***')
    expect((byId('apns-key') as HTMLInputElement).value).toBe('')
    expect(page.document.body.innerHTML).not.toContain(P8.split('\n')[1]!)

    byId('clear-apns').click()
    await vi.waitFor(() => expect(byId('apns-match').textContent).toBe('Off'))
    expect(admin.values.push).toEqual({ mode: 'direct', fcm: FCM })
    expect(sealed.has('push.apns.p8')).toBe(false)
    expect(sealed.has('push.fcm.serviceAccount')).toBe(true)
    expect(byId('push-match').textContent).toBe('On')
  })
})

describe('Setup page: push configured by the chart', () => {
  const CHART_PUSH: StartupPush = {
    fcm: FCM,
    apns: { teamId: 'EXAMPLE123', keyId: 'KEYEXAMPLE', topics: ['com.example.app'] }
  }
  const CHART = 'Configured by the deployment (chart)'
  // Setup cannot see the chart's Secret, so it never claims the key is there.
  const CHART_KEY = 'In the chart\u2019s Secret (not visible here)'

  it("shows the chart's push read-only while the document has no push section", async () => {
    const { app } = server({ ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1 }, {}, CHART_PUSH)
    await openPage(app)
    expect(byId('push-match').textContent).toBe('Chart')
    expect(byId('push-match').className).toBe('badge')
    expect(byId('apns-match').textContent).toBe('Chart')
    expect(byId('push-project-id').textContent).toBe('example-push-project')
    expect(byId('push-app-ids').textContent).toBe('com.example.app')
    expect(byId('push-key-display').textContent).toBe(CHART_KEY)
    expect(byId('apns-team-id').textContent).toBe('EXAMPLE123')
    expect(byId('apns-topics').textContent).toBe('com.example.app')
    expect(byId('apns-key-display').textContent).toBe(CHART_KEY)
    expect(byId('push-status').textContent).toContain(CHART)
    for (const id of [
      'save-push',
      'save-apns',
      'clear-push',
      'clear-apns',
      'push-config-controls',
      'apns-config-controls'
    ])
      expect(byId(id).hidden, id).toBe(true)
  })

  it('leaves a provider the chart does not set off, and still read-only', async () => {
    const { app } = server({ ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1 }, {}, { fcm: FCM, apns: null })
    await openPage(app)
    expect(byId('push-match').textContent).toBe('Chart')
    expect(byId('apns-match').textContent).toBe('Off')
    expect(byId('apns-key-display').textContent).toBe('Not configured')
    expect(byId('save-apns').hidden).toBe(true)
  })

  it("shows the document's push section, which replaces the chart's values", async () => {
    const { app } = server(
      { ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1, push: { mode: 'direct', fcm: FCM } },
      { 'push.fcm.serviceAccount': '{}' },
      CHART_PUSH
    )
    await openPage(app)
    expect(byId('push-match').textContent).toBe('On')
    expect(byId('apns-match').textContent).toBe('Off')
    expect(byId('apns-team-id').textContent).toBe('Not configured')
    expect(byId('push-status').textContent).toBe(
      'Android push is on through example-push-project. This section replaces the chart\u2019s push values.'
    )
    expect(byId('save-apns').hidden).toBe(false)
  })
})

describe('Setup page: push health the Control Plane reports', () => {
  it('shows refused APNs credentials with when and why, and the last Firebase delivery', async () => {
    const at = new Date('2026-12-07T10:00:00.000Z')
    const { app } = server(
      { ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1 },
      {},
      { fcm: FCM, apns: { teamId: 'EXAMPLE123', keyId: 'KEYEXAMPLE', topics: ['com.example.app'] } },
      [
        {
          provider: 'apns',
          state: 'refused',
          detail: 'InvalidProviderToken',
          lastSentAt: null,
          lastFailureAt: at,
          updatedAt: at
        },
        { provider: 'fcm', state: 'ready', detail: null, lastSentAt: at, lastFailureAt: null, updatedAt: at }
      ]
    )
    await openPage(app)
    expect(byId('apns-match').textContent).toBe('Credentials refused')
    expect(byId('apns-health').hidden).toBe(false)
    expect(byId('apns-health').textContent).toContain('APNs refused the credentials')
    expect(byId('apns-health').textContent).toContain('InvalidProviderToken')
    expect(byId('push-match').textContent).toBe('Chart')
    expect(byId('push-health').textContent).toContain('Last delivered')
  })

  it('says nothing about health while the Control Plane reports no provider', async () => {
    const { app } = server({ ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1 }, {})
    await openPage(app)
    expect(byId('push-health').hidden).toBe(true)
    expect(byId('apns-health').hidden).toBe(true)
    expect(byId('push-match').textContent).toBe('Off')
  })
})
