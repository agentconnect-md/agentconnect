// Starts a daemon with one agent whose sessions run in a VM or a pod, for tests of the skills that agent gets.
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, vi } from 'vitest'
import { AGENT_SKILL_STATUS_V1_FEATURE } from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { EvaluationEventCollector } from '../src/evaluation/index.js'
import { createExecHandler } from '../src/shim/exec-handler.js'
import { DEFAULT_SHIM_PATHS } from '../src/shim/sandbox-paths.js'
import { publishAcceptedDreamSkill } from '../src/skills/dream-skills.js'
import { LocalStore } from '../src/store/local-store.js'
import { fakeControlPlane } from './fakes/control-plane.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { fakeVm, fakeVmManager } from './fixtures/microsandbox-vm.js'
import { removeTreeSync } from './tree-support.js'

const AGENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RUNTIME = { command: 'node', args: ['unused'], env: [] }

type DaemonOptions = NonNullable<ConstructorParameters<typeof Daemon>[0]>

/** The `agent.json` fields a test sets on its agent. */
interface AgentSkills {
  skills?: Array<{ name: string; source: string; skills: string[] }>
  managedSkills?: Array<{ id: string; name: string; revision: number; digest: string }>
}

/** An agent in a VM. The guest is this process, but its shim, skill handler and skills CLI are the real ones. */
export async function startAgentInVm(skills: AgentSkills = {}) {
  const controlPlane = await fakeControlPlane([AGENT_SKILL_STATUS_V1_FEATURE])
  onTestFinished(() => controlPlane.close())
  const files = writeAgentFiles(
    { execution: 'microsandbox', ...skills },
    { sandbox: { microsandbox: { image: 'registry.example.test/runtime:test' } }, ...controlPlane.config }
  )
  const daemon = await startDaemon(files.root, vmOptions(files.root))
  await vi.waitFor(() => {
    if (!controlPlane.payloadOf('register')) throw new Error('the daemon has not registered yet')
  })

  return {
    send: (text: string) => send(daemon, text),
    /** Publish a Dream skill as its review does, and return the directory that holds it. */
    acceptDreamSkill: async (name: string) => {
      const staged = join(files.root, `staged-${name}`)
      mkdirSync(staged, { mode: 0o700 })
      writeFileSync(join(staged, 'SKILL.md'), `---\nname: ${name}\ndescription: fixture\n---\n# Fixture\n`)
      return (await publishAcceptedDreamSkill({ agentDir: files.agentDir, sourceDir: staged, name })).sourceDir
    },
    /** The skills the runtime finds in the agent's workspace. */
    installedSkills: () => {
      try {
        return readdirSync(join(files.workspace, '.claude/skills'))
      } catch {
        return []
      }
    },
    /** The skill status the control plane received, if any. */
    reportedSkillStatus: () => controlPlane.payloadOf('agent/skill-status')
  }
}

/** An agent in a pool pod that can take skills, unless the test says what is missing. The member holds no duty. */
export async function startAgentInPod(
  skills: AgentSkills,
  { podHasIdentity = true, imageTakesSkills = true, runtimeTakesSkills = true } = {}
) {
  const files = writeAgentFiles(skills, { controlPlane: { enabled: false } })
  const options = await podOptions({
    shimGenerationFor: () => 1,
    ...(podHasIdentity ? { workspaceIncarnationFor: () => 'workspace:a' } : {}),
    ...(imageTakesSkills ? { skillClientFor: () => ({}) } : {})
  })
  const daemon = await startDaemon(files.root, options, runtimeTakesSkills ? 'claude-code' : null)

  return { send: (text: string) => send(daemon, text) }
}

const send = (daemon: Daemon, text: string) =>
  daemon.runEvaluationTurn({ agentId: AGENT_ID, conversationId: 'conversation-1', text })

/** A daemon root holding `config.json` and one agent. */
function writeAgentFiles(agent: AgentSkills & { execution?: string }, config: Record<string, unknown>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ac-sandbox-skill-')))
  onTestFinished(() => removeTreeSync(root))
  const agentDir = join(root, 'agents', AGENT_ID)
  const workspace = join(agentDir, 'workspace')
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(root, 'config.json'), JSON.stringify({ version: 1, ...config }))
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

/** A daemon whose runtime answers every prompt with "Done". */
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
        newSession: async () => 'acp-1',
        hasSession: () => true,
        prompt: async (id: string) => {
          onUpdate(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } })
          return { stopReason: 'end_turn' }
        }
      }) as never,
    ...options
  })
  onTestFinished(() => daemon.stop())
  await daemon.start()
  return daemon
}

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
  onTestFinished(() => vm.close())
  const { manager, stop } = fakeVmManager({ vm })
  onTestFinished(() => stop())
  const image = { runtimes: [{ id: 'claude' }], mcpBridge: { command: '/usr/bin/node', args: ['/opt/bridge.js'] } }
  return {
    sandboxMechanism: null,
    microsandboxHost: () => undefined,
    probeRuntimes: async () => [],
    installMicrosandbox: async () =>
      Object.assign(manager, {
        recover: async () => {},
        prepare: async () => image,
        environment: () => undefined,
        suspendUnlessBusy: async () => {},
        stopAll: async () => {}
      }) as never
  }
}

/** A pool member over a cluster with one bound pod, which answers for skills as `pod` says. */
async function podOptions(pod: Record<string, unknown>): Promise<DaemonOptions> {
  const store = await LocalStore.open(':memory:')
  const plane = {
    memberId: 'member-a',
    runtimeImage: async () => 'runtime:test',
    probeRuntimes: async () => ({ runtimes: [{ id: 'claude' }] }),
    workspacesOffDisk: true,
    workspaceFsFor: () => undefined,
    workspaceRootFor: () => '/agent',
    sandboxBound: () => true,
    withSandbox: async (_subject: string, work: () => Promise<unknown>) => await work(),
    ensureChannel: async () => {},
    stop: async () => {}
  }
  return {
    k8s: true,
    startControlPlane: async () => {},
    openDataPlane: async () => ({ store, transcripts: {}, close: async () => store.close() }) as never,
    startK8sPlane: async () => ({ ...plane, ...pod }) as never
  }
}
