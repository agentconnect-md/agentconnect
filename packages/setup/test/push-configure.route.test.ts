/** Mobile push through the deployment's own Firebase project (mobile-push.md §7.1): checked before it is stored, the key write-only. */
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
  type DeploymentConfigStore,
  type DeploymentConfigValuesV1
} from '@agentconnect.md/control-plane/deployment-config-store'
import { GOOGLE_OAUTH_TOKEN_URL } from '@agentconnect.md/control-plane/push-credential'
import { buildSetupServer } from '../src/server/index.js'

const PROJECT_ID = 'example-push-project'
const { privateKey: PRIVATE_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
})
const KEY = JSON.stringify({
  type: 'service_account',
  project_id: PROJECT_ID,
  private_key: PRIVATE_KEY,
  client_email: `push-sender@${PROJECT_ID}.iam.gserviceaccount.com`
})

let running: FastifyInstance | undefined
afterEach(async () => {
  await running?.close()
  running = undefined
})

interface Replaced {
  values: DeploymentConfigValuesV1
  secrets?: Record<string, string | null>
}

function server(options: { values?: DeploymentConfigValuesV1; storedKey?: string; google?: 'ok' | 'rejected' } = {}) {
  const writes: Replaced[] = []
  const requests: string[] = []
  const admin = {
    schemaVersion: 1 as const,
    revision: 3,
    values: options.values ?? DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
    secrets: [] as { key: string; configured: boolean; fingerprint: string | null; updatedAt: Date | null }[],
    adminClaimedFor: null,
    updatedAt: new Date('2026-12-03T00:00:00.000Z')
  }
  const store = {
    getAdmin: async () => admin,
    replace: async (input: Replaced & { expectedRevision: number }) => {
      writes.push({ values: input.values, ...(input.secrets ? { secrets: input.secrets } : {}) })
      admin.values = input.values
      admin.revision += 1
      return admin
    },
    getRuntime: async () => ({
      schemaVersion: 1 as const,
      revision: admin.revision,
      values: admin.values,
      secrets: options.storedKey ? { 'push.fcm.serviceAccount': options.storedKey } : {},
      updatedAt: admin.updatedAt
    }),
    markAdminClaimed: async () => {}
  } as unknown as DeploymentConfigStore
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input)
    requests.push(url)
    if (url !== GOOGLE_OAUTH_TOKEN_URL) throw new Error(`unexpected request to ${url}`)
    return options.google === 'rejected'
      ? Response.json({ error: 'invalid_grant' }, { status: 400 })
      : Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 })
  }) as typeof fetch
  const app = buildSetupServer({
    store,
    publicUrl: 'http://localhost:8091',
    fetch: fetchImpl,
    now: () => new Date('2026-12-03T00:00:00.000Z'),
    localAuthBootstrap: {
      issuer: 'http://localhost:3001/oidc',
      services: {
        web: 'https://console.example.test',
        controlPlane: 'https://api.example.test',
        relay: 'https://relay.example.test'
      }
    }
  })
  running = app
  return { app, writes, requests }
}

const configure = (app: FastifyInstance, push: unknown) =>
  app.inject({ method: 'POST', url: '/api/v1/configure/push', payload: { push } })

const configured: DeploymentConfigValuesV1 = {
  ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
  push: { mode: 'direct', fcm: { projectId: PROJECT_ID, appIds: ['com.example.app'] } }
}

describe('POST /api/v1/configure/push', () => {
  it('checks the key with Google, turns direct push on, and stores the key write-only', async () => {
    const { app, writes, requests } = server()
    const response = await configure(app, { projectId: PROJECT_ID, appIds: ['com.example.app'], serviceAccount: KEY })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ revision: 4, restartRequired: true })
    expect(requests).toEqual([GOOGLE_OAUTH_TOKEN_URL])
    expect(writes[0]?.values.push).toEqual(configured.push)
    expect(JSON.parse(writes[0]?.secrets?.['push.fcm.serviceAccount'] ?? '{}')).toEqual(JSON.parse(KEY))
    expect(response.body).not.toContain('PRIVATE KEY')
  })

  it('refuses a key of another project or one Google rejects, and stores nothing', async () => {
    const other = server()
    const mismatch = await configure(other.app, {
      projectId: 'other-push-project',
      appIds: ['com.example.app'],
      serviceAccount: KEY
    })
    expect(mismatch.statusCode).toBe(400)
    expect(other.writes).toEqual([])
    await other.app.close()

    const rejected = server({ google: 'rejected' })
    const refused = await configure(rejected.app, {
      projectId: PROJECT_ID,
      appIds: ['com.example.app'],
      serviceAccount: KEY
    })
    expect(refused.statusCode).toBe(400)
    expect(rejected.writes).toEqual([])
  })

  it('keeps the stored key of the same project when only the package names change', async () => {
    const { app, writes } = server({ values: configured, storedKey: KEY })
    const response = await configure(app, { projectId: PROJECT_ID, appIds: ['com.example.app', 'com.example.beta'] })
    expect(response.statusCode).toBe(200)
    expect(writes[0]?.values.push?.fcm?.appIds).toEqual(['com.example.app', 'com.example.beta'])
    expect(writes[0]?.secrets).toBeUndefined()
    const moved = await configure(app, { projectId: 'other-push-project', appIds: ['com.example.app'] })
    expect(moved.statusCode).toBe(400)
  })

  it('turns push off and drops the key', async () => {
    const { app, writes } = server({ values: configured, storedKey: KEY })
    const response = await configure(app, null)
    expect(response.statusCode).toBe(200)
    expect(writes[0]?.values.push).toBeNull()
    expect(writes[0]?.secrets).toEqual({ 'push.fcm.serviceAccount': null })
  })
})
