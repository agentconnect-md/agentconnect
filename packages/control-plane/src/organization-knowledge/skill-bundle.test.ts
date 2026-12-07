import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { unzipSync } from 'fflate'
import { packageSkillBundle, RESERVED_SKILL_NAMES, SkillBundleValidationError } from './skill-bundle.js'

const manifest = `---
name: deploy-helper
description: Deploy the service safely.
---

# Deploy helper
`

describe('packageSkillBundle', () => {
  it('produces a deterministic official one-root .skill ZIP', () => {
    const files = [
      { path: 'scripts/deploy.sh', encoding: 'utf8' as const, content: '#!/bin/sh\necho deploy\n' },
      { path: 'SKILL.md', encoding: 'utf8' as const, content: manifest }
    ]
    const first = packageSkillBundle(files, 'deploy-helper')
    const second = packageSkillBundle([...files].reverse(), 'deploy-helper')

    expect(first.digest).toBe(second.digest)
    expect(first.manifest).toMatchObject({ name: 'deploy-helper', description: 'Deploy the service safely.' })
    expect(Object.keys(unzipSync(first.archive)).sort()).toEqual([
      'deploy-helper/SKILL.md',
      'deploy-helper/scripts/deploy.sh'
    ])
  })

  it('packages the same bytes whatever the server timezone', async () => {
    // A process reads TZ once at start (a worker thread never), so each zone packages in a child of its own.
    const script = `const { packageSkillBundle } = await import(${JSON.stringify(new URL('./skill-bundle.ts', import.meta.url).href)})
process.stdout.write(packageSkillBundle([{ path: 'SKILL.md', encoding: 'utf8', content: ${JSON.stringify(manifest)} }], 'deploy-helper').digest)`
    const digestIn = async (TZ: string) =>
      (
        await promisify(execFile)(
          process.execPath,
          ['--conditions=development', '--import', 'tsx', '--input-type=module', '-e', script],
          { cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, TZ } }
        )
      ).stdout
    const digests = await Promise.all(['UTC', 'America/Los_Angeles', 'Asia/Shanghai'].map(digestIn))
    expect(digests[0]).toMatch(/^sha256:/)
    expect(new Set(digests).size).toBe(1)
  }, 30_000)

  it('accepts canonical base64 assets', () => {
    const bundle = packageSkillBundle([
      { path: 'SKILL.md', encoding: 'utf8', content: manifest },
      { path: 'assets/pixel.bin', encoding: 'base64', content: Buffer.from([0, 1, 2, 255]).toString('base64') }
    ])
    expect(bundle.fileCount).toBe(2)
    expect(unzipSync(bundle.archive)['deploy-helper/assets/pixel.bin']).toEqual(new Uint8Array([0, 1, 2, 255]))
  })

  it.each(['../escape', '/absolute', 'scripts\\bad.sh', 'a/../../bad'])('rejects unsafe path %s', (path) => {
    expect(() =>
      packageSkillBundle([
        { path: 'SKILL.md', encoding: 'utf8', content: manifest },
        { path, encoding: 'utf8', content: 'bad' }
      ])
    ).toThrow(SkillBundleValidationError)
  })

  it('bounds paths by encoded bytes rather than JavaScript character count', () => {
    expect(() =>
      packageSkillBundle([
        { path: 'SKILL.md', encoding: 'utf8', content: manifest },
        { path: `assets/${'界'.repeat(90)}.txt`, encoding: 'utf8', content: 'too wide' }
      ])
    ).toThrow('unsafe skill file path')
  })

  it('requires SKILL.md name to match the suggested skill', () => {
    expect(() => packageSkillBundle([{ path: 'SKILL.md', encoding: 'utf8', content: manifest }], 'other')).toThrow(
      'SKILL.md name must match suggestion title'
    )
  })

  it.each([...RESERVED_SKILL_NAMES])('reserves the built-in system skill name %s', (name) => {
    const reserved = manifest.replace('name: deploy-helper', `name: ${name}`)
    expect(() => packageSkillBundle([{ path: 'SKILL.md', encoding: 'utf8', content: reserved }], name)).toThrow(
      `skill name "${name}" is reserved for a built-in AgentConnect system skill`
    )
  })

  it('rejects file/ancestor collisions before producing an uninstallable bundle', () => {
    expect(() =>
      packageSkillBundle([
        { path: 'SKILL.md', encoding: 'utf8', content: manifest },
        { path: 'references/conflict', encoding: 'utf8', content: 'file' },
        { path: 'references/conflict/child.md', encoding: 'utf8', content: 'child' }
      ])
    ).toThrow('collides with a parent file')
  })

  it('uses compressed entry payload bytes for the same ratio gate as the daemon', () => {
    expect(() =>
      packageSkillBundle([
        { path: 'SKILL.md', encoding: 'utf8', content: manifest },
        { path: 'references/repeated.md', encoding: 'utf8', content: 'x'.repeat(66 * 1024) }
      ])
    ).toThrow('suspicious compression ratio')
  })
})
