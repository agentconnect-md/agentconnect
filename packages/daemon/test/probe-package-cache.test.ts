import { describe, it, expect } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Daemon } from '../src/daemon.js'
import { probePackageCacheDir } from '../src/paths.js'
import { pruneProbePackageCache } from '../src/runtimes/probe-package-cache.js'
import type { ResolvedRuntimeCatalog } from '../src/runtimes/registry.js'

const npx = (...args: string[]) => ({ command: 'npx', args, env: [] })

function root(): string {
  return mkdtempSync(join(tmpdir(), 'ac-probe-cache-'))
}

/** One `_npx/<hash>` tree as npx leaves it: its manifest records the specs it was installed for. */
function seedTree(daemonRoot: string, hash: string, packages?: string[]): string {
  const tree = join(probePackageCacheDir(daemonRoot), '_npx', hash)
  mkdirSync(join(tree, 'node_modules'), { recursive: true })
  const manifest = packages ? { dependencies: {}, _npx: { packages } } : { dependencies: {} }
  writeFileSync(join(tree, 'package.json'), JSON.stringify(manifest))
  return tree
}

function seedTarballs(daemonRoot: string): string {
  const content = join(probePackageCacheDir(daemonRoot), '_cacache', 'content-v2')
  mkdirSync(content, { recursive: true })
  writeFileSync(join(content, 'tarball'), 'x')
  return join(probePackageCacheDir(daemonRoot), '_cacache')
}

describe('pruneProbePackageCache', () => {
  it('drops a tree no runtime launches, keeps every current spec form, and clears the tarball cache', () => {
    const dir = root()
    const superseded = seedTree(dir, 'aaaa000000000001', ['@example/acp-agent@1.0.0'])
    const current = seedTree(dir, 'aaaa000000000002', ['@example/acp-agent@1.1.0'])
    const byFlag = seedTree(dir, 'aaaa000000000003', ['@example/harness-acp@^0.4'])
    const byEquals = seedTree(dir, 'aaaa000000000004', ['@example/other-acp@2.0.0'])
    // A manifest that names no specs is not this sweep's to judge.
    const unrecorded = seedTree(dir, 'aaaa000000000005')
    const tarballs = seedTarballs(dir)

    const removed = pruneProbePackageCache(dir, [
      npx('-y', '@example/acp-agent@1.1.0', '--acp'),
      npx('-y', '-p', '@example/harness-acp@^0.4', 'harness-acp'),
      npx('-y', '--package=@example/other-acp@2.0.0', 'other-acp'),
      { command: 'node', args: ['/store/agent.js'], env: [] }
    ])

    expect(removed).toBe(1)
    expect(existsSync(superseded)).toBe(false)
    for (const tree of [current, byFlag, byEquals, unrecorded]) expect(existsSync(tree)).toBe(true)
    // Every kept tree is a complete install; the tarballs only re-fetch faster and grow with each version.
    expect(existsSync(tarballs)).toBe(false)
  })

  it('leaves the tarball cache alone when nothing was superseded', () => {
    const dir = root()
    seedTree(dir, 'bbbb000000000001', ['@example/acp-agent@1.1.0'])
    const tarballs = seedTarballs(dir)
    expect(pruneProbePackageCache(dir, [npx('-y', '@example/acp-agent@1.1.0')])).toBe(0)
    expect(existsSync(tarballs)).toBe(true)
  })

  it('does nothing when the daemon has never probed through npx', () => {
    expect(pruneProbePackageCache(root(), [npx('-y', '@example/acp-agent@1.1.0')])).toBe(0)
  })
})

describe('probe sweep and the probe package cache', () => {
  it('removes the tree a registry bump superseded once the sweep completes', async () => {
    const dir = root()
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ version: 1, controlPlane: { enabled: false } }))
    const superseded = seedTree(dir, 'cccc000000000001', ['@example/acp-agent@1.0.0'])
    const current = seedTree(dir, 'cccc000000000002', ['@example/acp-agent@1.1.0'])
    const runtime = npx('-y', '@example/acp-agent@1.1.0')
    const catalog: ResolvedRuntimeCatalog = {
      entries: {
        'example-acp': { runtime, source: 'registry', name: 'Example', version: '1.1.0', skillsAgentId: null }
      },
      runtimes: { 'example-acp': runtime }
    }
    const daemon = new Daemon({
      root: dir,
      resolveCatalog: async () => catalog,
      installed: (runtimes) => runtimes,
      probeRuntimes: async (runtimes) => Object.keys(runtimes).map((id) => ({ runtime: id, ok: true, models: [] }))
    })
    await daemon.start()
    try {
      await (
        daemon as unknown as { runtimeFacts: { probeAndEmit(o: boolean): Promise<void> } }
      ).runtimeFacts.probeAndEmit(true)
      expect(existsSync(superseded)).toBe(false)
      expect(existsSync(current)).toBe(true)
    } finally {
      await daemon.stop()
    }
  })
})
