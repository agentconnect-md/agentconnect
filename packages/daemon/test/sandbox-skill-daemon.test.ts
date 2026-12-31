// What a daemon does with an agent's skills when it prepares a sandbox, driven through its options and read from its control-plane socket and the workspace.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { AGENT_SKILL_STATUS_V1_FEATURE, buildEnvelope } from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { EvaluationEventCollector } from '../src/evaluation/index.js'
import { createExecHandler } from '../src/shim/exec-handler.js'
import { DEFAULT_SHIM_PATHS } from '../src/shim/sandbox-paths.js'
import { publishAcceptedDreamSkill } from '../src/skills/dream-skills.js'
import { LocalStore } from '../src/store/local-store.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { fakeVm, fakeVmManager } from './fixtures/microsandbox-vm.js'
import { removeTreeSync } from './tree-support.js'

const AGENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const DAEMON_ID = '22222222-2222-4222-8222-222222222222'
const RUNTIME = { command: 'node', args: ['unused'], env: [] }
// Nothing listens there, so the Source fails without a network.
const UNREACHABLE = { name: 'unreachable', source: 'https://127.0.0.1:1/acme/skills.git', skills: [] }
const VM_CONFIG = { sandbox: { microsandbox: { image: 'registry.example.test/runtime:test' } } }
const managedSkill = () => ({ id: randomUUID(), name: 'managed-a', revision: 1, digest: `sha256:${'a'.repeat(64)}` })

type DaemonOptions = NonNullable<ConstructorParameters<typeof Daemon>[0]>

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function scaffold(agent: Record<string, unknown>, config: Record<string, unknown> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ac-sandbox-skill-')))
  cleanups.push(() => removeTreeSync(root))
  const agentDir = join(root, 'agents', AGENT_ID)
  const workspace = join(agentDir, 'workspace')
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(root, 'config.json'), JSON.stringify({ version: 1, controlPlane: { enabled: false }, ...config }))
  writeFileSync(
    join(agentDir, 'agent.json'),
    JSON.stringify({
      id: AGENT_ID,
      name: 'Example agent',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: workspace },
      integrations: [],
      memory: { provider: 'none' },
      ...agent
    })
  )
  return { root, agentDir, workspace }
}

async function startDaemon(root: string, options: DaemonOptions, skillsAgentId: string | null = 'claude-code') {
  const daemon = new Daemon({
    root,
    slackAppFactory: fakeSlackAppFactory(),
    evaluation: { observer: new EvaluationEventCollector(), runId: 'sandbox-skills' },
    resolveCatalog: async () => ({
      entries: {
        claude: { runtime: RUNTIME, source: 'registry', name: 'Claude Code', version: '1.0.0', skillsAgentId }
      },
      runtimes: { claude: RUNTIME }
    }),
    hostFactory: (_agent, onUpdate) =>
      ({
        start: async () => {},
        stop: async () => {},
        cancel: async () => {},
        newSession: async () => 'acp-1',
        loadSession: async () => true,
        hasSession: () => true,
        prompt: async (id: string) => {
          onUpdate(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } })
          return { stopReason: 'end_turn' }
        }
      }) as never,
    ...options
  })
  cleanups.push(() => daemon.stop())
  await daemon.start()
  return daemon
}

const turn = (daemon: Daemon) =>
  daemon.runEvaluationTurn({ agentId: AGENT_ID, conversationId: 'conversation-1', text: 'hello' })

/** A control plane that registers the daemon and records every frame it sends. */
async function fakeControlPlane() {
  const frames: Array<{ id: string; type: string; payload: unknown }> = []
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, handleProtocols: (names) => [...names][0] ?? false })
  await new Promise<void>((resolve) => server.once('listening', resolve))
  cleanups.push(() => {
    for (const client of server.clients) client.terminate()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  server.on('connection', (socket) =>
    socket.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as (typeof frames)[number]
      frames.push(frame)
      if (frame.type === 'auth') {
        const ok = { daemonId: DAEMON_ID, sessionEpoch: 1, heartbeatSec: 20, serverTime: new Date(0).toISOString() }
        socket.send(JSON.stringify(buildEnvelope('auth/ok', ok as never, { corr: frame.id })))
      }
      if (frame.type === 'register') {
        const ok = {
          routingEpoch: 1,
          serverFeatures: [AGENT_SKILL_STATUS_V1_FEATURE],
          assignments: [],
          crons: [],
          leases: [],
          drop: { assignments: [], crons: [] }
        }
        socket.send(JSON.stringify(buildEnvelope('register/ok', ok as never, { corr: frame.id })))
      }
    })
  )
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { frames, config: { daemonId: DAEMON_ID, controlPlane: { enabled: true, url, key: 'example-key' } } }
}

/** A VM strategy whose guest is this process: the shim, its skill handler and the skills CLI are the real ones. */
function vmOptions(root: string): DaemonOptions {
  const guest = join(root, 'guest')
  mkdirSync(guest)
  const handler = createExecHandler({
    workspaceRoot: join(root, 'agents'),
    paths: { ...DEFAULT_SHIM_PATHS, skillStagingDir: join(guest, 'staging') }
  } as never)
  const vm = fakeVm(
    { agent: join(guest, 'agent.sock'), mcp: join(guest, 'mcp.sock') },
    { serve: async (capability, payload) => await handler(capability as never, payload) }
  )
  const { manager, stop } = fakeVmManager({ vm })
  cleanups.push(
    () => vm.close(),
    () => stop()
  )
  return {
    sandboxMechanism: null,
    microsandboxHost: () => undefined,
    installMicrosandbox: async () =>
      Object.assign(manager, {
        recover: async () => {},
        prepare: async () => ({
          runtimes: [{ id: 'claude' }],
          mcpBridge: { command: '/usr/bin/node', args: ['/opt/bridge.js'] }
        }),
        environment: () => undefined,
        environmentIds: async () => [],
        staleImageIds: async () => [],
        collectImages: async () => {},
        collectSessionDisks: async () => {},
        recordModels: async () => {},
        refreshEnvironment: async () => {},
        suspendIdle: async () => {},
        suspendUnlessBusy: async () => {},
        stopAll: async () => {}
      }) as never,
    probeRuntimes: async () => []
  }
}

/** A pool member over a cluster this test answers for. */
async function poolOptions(plane: Record<string, unknown>): Promise<DaemonOptions> {
  const store = await LocalStore.open(':memory:')
  return {
    k8s: true,
    startControlPlane: async () => {},
    openDataPlane: (async () => ({
      store,
      transcripts: {
        appendTranscript: () => {},
        insertToolCall: () => {},
        updateToolCall: () => {},
        currentTranscriptRevision: async () => 0
      },
      close: async () => store.close()
    })) as never,
    startK8sPlane: (async () => ({
      driver: { claimName: (id: string) => id },
      memberId: 'member-a',
      runtimeImage: async () => 'runtime:test',
      probeRuntimes: async () => ({ runtimes: [{ id: 'claude' }] }),
      listener: { listeningPort: () => 0 },
      workspacesOffDisk: true,
      gitRunnerFor: () => undefined,
      workspaceFsFor: () => undefined,
      workspaceRootFor: () => '/agent',
      launched: () => [],
      boundSubjects: () => [],
      sandboxBound: () => true,
      adoptUntracked: async () => [],
      armedIn: async () => false,
      suspendIdle: async () => 'absent',
      suspendStalled: async () => 'absent',
      discardAgent: async () => {},
      stop: async () => {},
      withSandbox: async (_subject: string, work: () => Promise<unknown>) => await work(),
      ensureChannel: async () => {},
      ...plane
    })) as never
  }
}

async function acceptDreamSkill(root: string, agentDir: string, name: string) {
  const sourceDir = join(root, `staged-${name}`)
  mkdirSync(sourceDir, { mode: 0o700 })
  writeFileSync(join(sourceDir, 'SKILL.md'), `---\nname: ${name}\ndescription: fixture\n---\n# Fixture\n`)
  return await publishAcceptedDreamSkill({ agentDir, sourceDir, name })
}

// The guest's shim and its skill publisher are Linux code run on the test host.
describe.skipIf(process.platform === 'win32')("an agent's skills in a VM", () => {
  it('tells the control plane which Git Source failed, and the session still runs', async () => {
    const cp = await fakeControlPlane()
    const { root } = scaffold({ execution: 'microsandbox', skills: [UNREACHABLE] }, { ...VM_CONFIG, ...cp.config })
    const daemon = await startDaemon(root, vmOptions(root))
    await vi.waitFor(() => expect(cp.frames.map((frame) => frame.type)).toContain('register'))

    const result = await turn(daemon)

    expect(result.output).toBe('Done')
    await vi.waitFor(() =>
      expect(cp.frames.find((frame) => frame.type === 'agent/skill-status')?.payload).toMatchObject({
        agentId: AGENT_ID,
        failed: [{ name: 'unreachable', code: 'resolution_failed' }]
      })
    )
  })

  it('installs an accepted Dream skill while a managed one cannot be read', async () => {
    const { root, agentDir, workspace } = scaffold(
      { execution: 'microsandbox', managedSkills: [managedSkill()] },
      VM_CONFIG
    )
    await acceptDreamSkill(root, agentDir, 'deploy-staging')
    const daemon = await startDaemon(root, vmOptions(root))

    const result = await turn(daemon)

    expect(result.output).toBe('Done')
    expect(readFileSync(join(workspace, '.claude/skills/deploy-staging/SKILL.md'), 'utf8')).toContain('# Fixture')
    expect(existsSync(join(workspace, '.claude/skills/managed-a'))).toBe(false)
  })

  it('leaves out accepted Dream skills whose bytes changed after review', async () => {
    const { root, agentDir, workspace } = scaffold({ execution: 'microsandbox' }, VM_CONFIG)
    const accepted = await acceptDreamSkill(root, agentDir, 'deploy-staging')
    writeFileSync(join(accepted.sourceDir, 'SKILL.md'), '# tampered\n')
    const daemon = await startDaemon(root, vmOptions(root))

    const result = await turn(daemon)

    expect(result.output).toBe('Done')
    expect(existsSync(join(workspace, '.claude/skills/deploy-staging'))).toBe(false)
  })
})

describe("an agent's skills in a pod", () => {
  const bound = { workspaceIncarnationFor: () => 'workspace:a', shimGenerationFor: () => 1 }

  it.each([
    ['the pod reported no workspace identity', {}, 'claude-code', 'authority is unavailable'],
    ['the image takes no skills', bound, 'claude-code', 'lacks skill installation support'],
    ['the runtime takes no skills', { ...bound, skillClientFor: () => ({}) }, null, 'lacks skill installation support'],
    ['this member holds no duty', { ...bound, skillClientFor: () => ({}) }, 'claude-code', 'authority is unavailable']
  ])('refuses to start without a configured skill when %s', async (_reason, plane, skillsAgentId, refusal) => {
    const { root } = scaffold({ managedSkills: [managedSkill()] })
    const daemon = await startDaemon(root, await poolOptions(plane), skillsAgentId)

    const refused = turn(daemon)

    await expect(refused).rejects.toThrow(refusal)
  })
})
