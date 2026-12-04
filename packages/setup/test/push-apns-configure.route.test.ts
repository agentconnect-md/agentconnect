/** iOS push through the deployment's own APNs key (mobile-push.md §7.1): the .p8 checked before it is stored, write-only. */
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
  type DeploymentConfigStore,
  type DeploymentConfigValuesV1
} from '@agentconnect.md/control-plane/deployment-config-store'
import { buildSetupServer } from '../src/server/index.js'

const TEAM = 'EXAMPLE123'
const KEY_ID = 'KEYEXAMPLE'
const P8 = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString()

let running: FastifyInstance | undefined
afterEach(async () => {
  await running?.close()
  running = undefined
})

interface Replaced {
  values: DeploymentConfigValuesV1
  secrets?: Record<string, string | null>
}

function server(options: { values?: DeploymentConfigValuesV1; storedKey?: string } = {}) {
  const writes: Replaced[] = []
  const requests: string[] = []
  const admin = {
    schemaVersion: 1 as const,
    revision: 3,
    values: options.values ?? DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
    secrets: [] as { key: string; configured: boolean; fingerprint: string | null; updatedAt: Date | null }[],
    adminClaimedFor: null,
    updatedAt: new Date('2026-12-04T00:00:00.000Z')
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
      secrets: options.storedKey ? { 'push.apns.p8': options.storedKey } : {},
      updatedAt: admin.updatedAt
    }),
    markAdminClaimed: async () => {}
  } as unknown as DeploymentConfigStore
  const app = buildSetupServer({
    store,
    publicUrl: 'http://localhost:8091',
    fetch: (async (input: string | URL | Request) => {
      requests.push(String(input))
      throw new Error('no request is expected')
    }) as typeof fetch,
    now: () => new Date('2026-12-04T00:00:00.000Z'),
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

const configure = (app: FastifyInstance, apns: unknown) =>
  app.inject({ method: 'POST', url: '/api/v1/configure/push/apns', payload: { apns } })

const fcm = { projectId: 'example-push-project', appIds: ['com.example.app'] }
const apns = { teamId: TEAM, keyId: KEY_ID, topics: ['com.example.app'] }

describe('POST /api/v1/configure/push/apns', () => {
  it('checks the .p8, turns direct push on beside Firebase, and stores the key write-only', async () => {
    const { app, writes, requests } = server({
      values: { ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1, push: { mode: 'direct', fcm } }
    })
    // Line breaks lost in pasting, and lowercase IDs, are both forgiven.
    const response = await configure(app, {
      teamId: TEAM.toLowerCase(),
      keyId: KEY_ID,
      topics: ['com.example.app'],
      privateKey: P8.replace(/\n/g, ' ')
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ revision: 4, restartRequired: true })
    expect(requests).toEqual([])
    expect(writes[0]?.values.push).toEqual({ mode: 'direct', fcm, apns })
    expect(writes[0]?.secrets).toEqual({ 'push.apns.p8': P8 })
    expect(response.body).not.toContain('PRIVATE KEY')
  })

  it('refuses a key that is not an APNs key, or malformed IDs, and stores nothing', async () => {
    const { app, writes } = server()
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })
    const wrongKey = await configure(app, { ...apns, privateKey: rsa.toString() })
    expect(wrongKey.statusCode).toBe(400)
    expect(wrongKey.json().message).toContain('EC P-256')
    expect((await configure(app, { ...apns, teamId: 'TEAM', privateKey: P8 })).statusCode).toBe(400)
    expect((await configure(app, { ...apns, topics: ['not a bundle id'], privateKey: P8 })).statusCode).toBe(400)
    expect(writes).toEqual([])
  })

  it('keeps the stored key for the same Key ID and asks for one when it changes', async () => {
    const { app, writes } = server({
      values: { ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1, push: { mode: 'direct', apns } },
      storedKey: P8
    })
    const response = await configure(app, { ...apns, topics: ['com.example.app', 'com.example.beta'] })
    expect(response.statusCode).toBe(200)
    expect(writes[0]?.values.push?.apns?.topics).toEqual(['com.example.app', 'com.example.beta'])
    expect(writes[0]?.secrets).toBeUndefined()
    expect((await configure(app, { ...apns, keyId: 'KEYROTATED' })).statusCode).toBe(400)
  })

  it('removes APNs alone, and push altogether once no provider is left', async () => {
    const both = server({
      values: { ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1, push: { mode: 'direct', fcm, apns } },
      storedKey: P8
    })
    expect((await configure(both.app, null)).statusCode).toBe(200)
    expect(both.writes[0]?.values.push).toEqual({ mode: 'direct', fcm })
    expect(both.writes[0]?.secrets).toEqual({ 'push.apns.p8': null })
    await both.app.close()

    const only = server({ values: { ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1, push: { mode: 'direct', apns } } })
    expect((await configure(only.app, null)).statusCode).toBe(200)
    expect(only.writes[0]?.values.push).toBeNull()
  })

  it('turning Firebase off keeps APNs', async () => {
    const { app, writes } = server({
      values: { ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1, push: { mode: 'direct', fcm, apns } }
    })
    const response = await app.inject({ method: 'POST', url: '/api/v1/configure/push', payload: { push: null } })
    expect(response.statusCode).toBe(200)
    expect(writes[0]?.values.push).toEqual({ mode: 'direct', apns })
    expect(writes[0]?.secrets).toEqual({ 'push.fcm.serviceAccount': null })
  })
})
