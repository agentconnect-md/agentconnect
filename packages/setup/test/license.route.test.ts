import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import {
  DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
  deploymentAdminClaimKey,
  type DeploymentConfigStore,
  type DeploymentConfigValuesV1
} from '@agentconnect.md/control-plane/deployment-config-store'
import { buildSetupServer } from '../src/server/index.js'

const issuer = 'https://login.example.test/oidc'
const values: DeploymentConfigValuesV1 = {
  ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
  auth: {
    mode: 'oidc',
    audience: 'setup',
    browserClient: { appId: 'setup', apiResource: null },
    socialProviders: ['google'],
    sso: null
  }
}
const headers = { authorization: 'Bearer admin' }
const url = '/api/v1/license'
const payload = { activationKey: 'aclk_' + 'x'.repeat(43) }

it('only accepts the claimed deployment administrator and returns a redacted status', async () => {
  const admin = { values, adminClaimedFor: null as string | null }
  const activate = vi.fn(async () => {})
  const close = vi.fn(async () => {})
  const app = buildSetupServer({
    publicUrl: 'http://localhost:8091',
    localAuthBootstrap: {
      issuer,
      services: {
        web: 'https://console.example.test',
        controlPlane: 'https://api.example.test',
        relay: 'https://relay.example.test'
      }
    },
    verifyOidcToken: async (token) => ({ sub: 'operator', roles: token === 'admin' ? ['ADMIN'] : [] }),
    store: { getAdmin: async () => admin } as unknown as DeploymentConfigStore,
    license: {
      activate,
      close,
      read: async () => ({
        state: 'active',
        deploymentId: randomUUID(),
        capabilities: { reports: 'active' },
        certificate: 'sensitive',
        credential: 'sensitive',
        lastError: 'sensitive',
        rejected: [{ day: 'example' }]
      }),
      renew: async () => {
        throw new Error(payload.activationKey)
      }
    }
  })
  try {
    const request = { method: 'POST' as const, url: url + '/activate', headers, payload }
    expect((await app.inject(request)).statusCode).toBe(403)
    admin.adminClaimedFor = deploymentAdminClaimKey(values, issuer)
    expect((await app.inject(url)).statusCode).toBe(401)
    expect((await app.inject({ ...request, headers: { authorization: 'Bearer member' } })).statusCode).toBe(403)
    expect(
      (await app.inject({ ...request, payload: { ...payload, endpoint: 'https://example.test' } })).statusCode
    ).toBe(400)
    expect(activate).not.toHaveBeenCalled()
    const response = await app.inject(request)
    expect(activate).toHaveBeenCalledWith(payload.activationKey)
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.json()).toMatchObject({ state: 'active', capabilities: { reports: 'active' }, rejected: 1 })
    expect(response.body).not.toContain('sensitive')
    expect(response.body).not.toContain(payload.activationKey)
    const failed = await app.inject({ method: 'POST', url: url + '/renew', headers })
    expect(failed.statusCode).toBe(503)
    expect(failed.body).not.toContain(payload.activationKey)
  } finally {
    await app.close()
  }
  expect(close).toHaveBeenCalledOnce()
})
