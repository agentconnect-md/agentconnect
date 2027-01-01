import { describe, expect, it, vi } from 'vitest'
import { FakeClock } from '@agentconnect.md/connection'
import { agentWarmPools, parseDedicatedWarmPools } from '../src/k8s/agent-warm-pools.js'
import { K8sDriver } from '../src/k8s/driver.js'
import { sessionSandboxSubject } from '../src/k8s/sandbox-identity.js'
import { k8sPlaneSettings } from '../src/k8s/runtime-plane.js'
import type { Sandbox, SandboxClaim, SandboxFence } from '../src/k8s/sandbox-api.js'
import type { ShimConnection } from '../src/shim/connection.js'
import { fakeGenerations } from './fake-generations.js'
import { fenceFakeSandbox } from './fake-sandbox-fence.js'

const AUDIT = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

/** A driver over one Sandbox, optionally already claimed from `existingPool`. */
function setup(options: { dedicated?: Record<string, string[]>; existingPool?: string; mode?: 'Suspended' } = {}) {
  let sandbox = {
    metadata: { name: 'sb-1', uid: 'uid-1' },
    spec: {
      operatingMode: options.mode ?? 'Running',
      podTemplate: { spec: { containers: [{ name: 'runtime', image: 'runtime:old' }] } }
    },
    status: { conditions: [{ type: 'Ready', status: 'True' }], podIPs: ['10.0.0.8'] }
  } as Sandbox
  const claims = new Map<string, SandboxClaim>()
  if (options.existingPool) {
    claims.set(`agent-${AUDIT}`, {
      metadata: { name: `agent-${AUDIT}`, uid: 'claim-1' },
      spec: { warmPoolRef: { name: options.existingPool } },
      status: { sandbox: { name: 'sb-1' } }
    })
  }
  const setMode = (mode: 'Running' | 'Suspended') =>
    (sandbox = { ...sandbox, spec: { ...sandbox.spec, operatingMode: mode } })
  const api = {
    fenceSandbox: async (_name: string, fence: SandboxFence) => fenceFakeSandbox(sandbox, fence),
    ensureClaim: vi.fn(async (claim: SandboxClaim & { metadata: { name: string } }) => {
      const existing = claims.get(claim.metadata.name)
      if (existing) return { claim: existing, created: false }
      const created = { ...claim, status: { sandbox: { name: 'sb-1' } } }
      claims.set(claim.metadata.name, created)
      return { claim: created, created: true }
    }),
    stampClaim: vi.fn(async (name: string) => ({ claim: claims.get(name)! })),
    getClaim: vi.fn(async (name: string) => claims.get(name)!),
    getSandbox: vi.fn(async () => sandbox),
    getWarmPool: vi.fn(async (name: string) => ({ spec: { sandboxTemplateRef: { name: `${name}-template` } } })),
    getSandboxTemplate: vi.fn(async (name: string) => ({
      spec: { podTemplate: { spec: { containers: [{ name: 'runtime', image: `image-of-${name}` }] } } }
    })),
    resumeWithRuntimeImage: vi.fn(async () => setMode('Running')),
    setOperatingMode: vi.fn(async (_name: string, desired: 'Running' | 'Suspended') => setMode(desired))
  }
  const connectChannel = vi.fn(
    async () =>
      ({
        binding: { agentId: AUDIT, generation: 1, grants: ['acp'], podName: 'p', podUid: 'u' },
        issuedCredential: 'cred',
        send: () => {},
        onFrame: () => {},
        close: () => {}
      }) as unknown as ShimConnection
  )
  const driver = new K8sDriver({
    api: api as never,
    orgForAgent: () => 'org-1',
    warmPoolName: 'shared',
    ...(options.dedicated ? { dedicatedWarmPools: options.dedicated } : {}),
    generations: fakeGenerations(),
    clock: new FakeClock(),
    log: { info: () => {}, warn: () => {}, debug: () => {} },
    connectChannel
  })
  return { driver, api, claims, connectChannel, mode: () => sandbox.spec?.operatingMode }
}

describe('dedicated warm pool settings', () => {
  const base = { AC_K8S_WARM_POOL: 'shared', AC_K8S_SANDBOX_NAMESPACE: 'agents', AC_K8S_MEMBER_ID: 'member-a' }

  it('reads the operator setting and stays absent when it is unset or blank', () => {
    expect(k8sPlaneSettings(base).dedicatedWarmPools).toBeUndefined()
    expect(k8sPlaneSettings({ ...base, AC_K8S_AGENT_WARM_POOLS: ' ' }).dedicatedWarmPools).toBeUndefined()
    const env = { ...base, AC_K8S_AGENT_WARM_POOLS: JSON.stringify({ audit: [AUDIT.toUpperCase()], idle: [] }) }
    expect(k8sPlaneSettings(env).dedicatedWarmPools).toEqual({ audit: [AUDIT], idle: [] })
  })

  it.each(['{', '[]', '"audit"', '{"audit":"x"}', '{"audit":["error-audit"]}', `{" audit":["${AUDIT}"]}`])(
    'refuses to start on %s',
    (raw) => expect(() => parseDedicatedWarmPools(raw)).toThrow(/AC_K8S_AGENT_WARM_POOLS/)
  )

  it('refuses an agent in two pools, and a shared pool that is also dedicated', () => {
    expect(() => agentWarmPools('shared', { a: [AUDIT], b: [AUDIT] })).toThrow(/assigned to warm pools a and b/)
    expect(() => agentWarmPools('shared', { shared: [AUDIT] })).toThrow(/cannot also be dedicated/)
  })
})

describe('dedicated warm pool claims', () => {
  it('claims an assigned agent and its sessions from its pool, and everyone else from the shared one', async () => {
    const { driver, claims } = setup({ dedicated: { audit: [AUDIT] } })
    await driver.ensureSandbox(AUDIT)
    await driver.ensureSandbox(sessionSandboxSubject(AUDIT, 'session-0123456789abcdef'))
    await driver.ensureSandbox(OTHER)
    expect([...claims.values()].map((claim) => claim.spec?.warmPoolRef?.name)).toEqual(['audit', 'audit', 'shared'])
  })

  it('resumes onto the image of its own pool', async () => {
    const { driver, api } = setup({ dedicated: { audit: [AUDIT] }, existingPool: 'audit', mode: 'Suspended' })
    await driver.ensureBoundChannel(AUDIT)
    expect(api.resumeWithRuntimeImage).toHaveBeenCalledWith(
      'sb-1',
      expect.objectContaining({ targetImage: 'image-of-audit-template' }),
      expect.anything()
    )
  })

  it.each([
    ['moved into a dedicated pool', { audit: [AUDIT] }, 'shared'],
    ['moved out of a dedicated pool', { audit: [] }, 'audit'],
    ['moved between dedicated pools', { audit: [], other: [AUDIT] }, 'audit']
  ])('never wakes or dials the old sandbox of an agent %s', async (_case, dedicated, existingPool) => {
    const { driver, api, connectChannel } = setup({ dedicated, existingPool, mode: 'Suspended' })
    await expect(driver.ensureBoundChannel(AUDIT)).rejects.toThrow(/an operator must delete the claim/)
    await expect(driver.resumeBoundChannel(AUDIT, 'claim-1')).rejects.toThrow(/an operator must delete the claim/)
    expect(connectChannel).not.toHaveBeenCalled()
    expect(api.resumeWithRuntimeImage).not.toHaveBeenCalled()
  })

  it('refuses a running sandbox taken over from another member, and suspends it', async () => {
    const { driver, connectChannel, mode } = setup({ dedicated: { audit: [] }, existingPool: 'audit' })
    expect(await driver.adopt(AUDIT)).toBeDefined()
    await expect(driver.ensureBoundChannel(AUDIT)).rejects.toThrow(/an operator must delete the claim/)
    expect(connectChannel).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(mode()).toBe('Suspended'))
  })

  it('keeps existing sandboxes usable when only the shared pool was renamed', async () => {
    const { driver, connectChannel } = setup({ dedicated: { audit: [OTHER] }, existingPool: 'old-shared' })
    await driver.ensureBoundChannel(AUDIT)
    expect(connectChannel).toHaveBeenCalledTimes(1)
  })
})
