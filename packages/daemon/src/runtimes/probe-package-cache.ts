import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { RuntimeDef } from '../config/config-schema.js'
import { probePackageCacheDir } from '../paths.js'

/** Every non-flag argument of an `npx` launch, a superset of the package specs npx records for it. */
function npxSpecTokens(runtimes: Iterable<RuntimeDef>): Set<string> {
  const tokens = new Set<string>()
  for (const runtime of runtimes) {
    if (runtime.command !== 'npx') continue
    for (const arg of runtime.args) {
      if (arg.startsWith('--package=')) tokens.add(arg.slice('--package='.length))
      else if (!arg.startsWith('-')) tokens.add(arg)
    }
  }
  return tokens
}

/** The package specs npx installed a tree for, or undefined when the tree does not say. */
function recordedSpecs(tree: string): string[] | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(tree, 'package.json'), 'utf8')) as { _npx?: { packages?: unknown } }
    const packages = manifest._npx?.packages
    if (!Array.isArray(packages) || packages.length === 0) return undefined
    return packages.every((spec): spec is string => typeof spec === 'string') ? packages : undefined
  } catch {
    return undefined
  }
}

/** Drop the npx trees in this daemon's probe cache that no current runtime launches, and with them the tarballs that only reinstall them. */
export function pruneProbePackageCache(
  root: string,
  runtimes: Iterable<RuntimeDef>,
  log?: { info(message: string): void; warn(message: string): void }
): number {
  const cache = probePackageCacheDir(root)
  const npxDir = join(cache, '_npx')
  let entries: string[]
  try {
    entries = readdirSync(npxDir)
  } catch {
    return 0
  }
  const current = npxSpecTokens(runtimes)
  let removed = 0
  for (const entry of entries) {
    const tree = join(npxDir, entry)
    const specs = recordedSpecs(tree)
    if (!specs || specs.every((spec) => current.has(spec))) continue
    try {
      rmSync(tree, { recursive: true, force: true })
      removed += 1
    } catch (err) {
      log?.warn(`probe: could not remove the superseded install ${specs.join(', ')} — ${(err as Error).message}`)
    }
  }
  if (removed === 0) return 0
  log?.info(`probe: removed ${removed} superseded package install(s) from the probe cache`)
  try {
    // The kept trees are complete installs; the tarball cache only re-fetches faster, and it grows with every version.
    rmSync(join(cache, '_cacache'), { recursive: true, force: true })
  } catch (err) {
    log?.warn(`probe: could not clear the probe tarball cache — ${(err as Error).message}`)
  }
  return removed
}
