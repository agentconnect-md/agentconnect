// The skills an agent gets when its session runs in a VM or a pod.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { startAgentInPod, startAgentInVm } from './sandbox-skill-support.js'
import { WAIT } from './wait-support.js'

// Nothing listens on this port, so fetching the Source fails at once.
const UNREACHABLE_SOURCE = { name: 'unreachable', source: 'https://127.0.0.1:1/acme/skills.git', skills: [] }

const MANAGED_SKILL = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  name: 'managed-a',
  revision: 1,
  digest: `sha256:${'a'.repeat(64)}`
}

// The guest's shim is Linux code, and here it runs on the test host.
describe.skipIf(process.platform === 'win32')('an agent in a VM', () => {
  it('runs without a Git Source that fails, and reports it to the control plane', async () => {
    const agent = await startAgentInVm({ skills: [UNREACHABLE_SOURCE] })

    const reply = await agent.send('hello')

    expect(reply.output).toBe('Done')
    await vi.waitFor(
      () =>
        expect(agent.reportedSkillStatus()).toMatchObject({
          failed: [{ name: 'unreachable', code: 'resolution_failed' }]
        }),
      WAIT
    )
  })

  it('gets its accepted Dream skill when a managed skill cannot be read', async () => {
    const agent = await startAgentInVm({ managedSkills: [MANAGED_SKILL] })
    await agent.acceptDreamSkill('deploy-staging')

    const reply = await agent.send('hello')

    expect(reply.output).toBe('Done')
    expect(agent.installedSkills()).toEqual(['deploy-staging'])
  })

  it('runs without a Dream skill that changed after it was accepted', async () => {
    const agent = await startAgentInVm()
    const accepted = await agent.acceptDreamSkill('deploy-staging')
    writeFileSync(join(accepted, 'SKILL.md'), '# changed\n')

    const reply = await agent.send('hello')

    expect(reply.output).toBe('Done')
    expect(agent.installedSkills()).toEqual([])
  })
})

describe('an agent in a pod does not start without its configured skill', () => {
  const skills = { managedSkills: [MANAGED_SKILL] }

  it('when the pod reports no workspace identity', async () => {
    // With no skill support either, this error can only come from the missing identity.
    const agent = await startAgentInPod(skills, { podHasIdentity: false, imageTakesSkills: false })

    const reply = agent.send('hello')

    await expect(reply).rejects.toThrow('cluster skill preparation authority is unavailable')
  })

  it('when the pod image cannot install skills', async () => {
    const agent = await startAgentInPod(skills, { imageTakesSkills: false })

    const reply = agent.send('hello')

    await expect(reply).rejects.toThrow('cluster runtime lacks skill installation support')
  })

  it('when the runtime cannot load skills', async () => {
    const agent = await startAgentInPod(skills, { runtimeTakesSkills: false })

    const reply = agent.send('hello')

    await expect(reply).rejects.toThrow('cluster runtime lacks skill installation support')
  })

  it('when this daemon does not hold the duty for the agent', async () => {
    const agent = await startAgentInPod(skills)

    const reply = agent.send('hello')

    await expect(reply).rejects.toThrow('cluster skill preparation authority is unavailable')
  })
})
