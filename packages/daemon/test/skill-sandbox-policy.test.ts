import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { persistSkillSandboxRequirement } from '../src/skills/skill-sandbox-policy.js'

it('writes the skill sandbox marker once and accepts the one already there', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ac-skill-sandbox-policy-'))
  try {
    await persistSkillSandboxRequirement(root)
    await persistSkillSandboxRequirement(root)
    expect(await readFile(join(root, 'skill-installs', 'sandbox-required-v1'), 'utf8')).toBe('1\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
