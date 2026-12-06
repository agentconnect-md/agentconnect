import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MICROSANDBOX_VERSION, pruneSupersededMicrosandbox } from '../src/microsandbox/install.js'
import { installedRuntimeVersions, runtimePackageTree } from '../src/runtimes/runtime-store.js'

function storeWith(versions: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-msb-prune-'))
  for (const version of versions) {
    const tree = runtimePackageTree(root, 'microsandbox', version)
    mkdirSync(join(tree, 'node_modules', 'microsandbox'), { recursive: true })
    writeFileSync(join(tree, 'node_modules', 'microsandbox', 'package.json'), '{"name":"microsandbox"}')
  }
  return root
}

describe('pruneSupersededMicrosandbox', () => {
  it('drops the msb an upgrade preparation kept for the daemon it replaced, and keeps the pinned one', () => {
    const root = storeWith(['0.7.14', MICROSANDBOX_VERSION])
    pruneSupersededMicrosandbox(root)
    expect(installedRuntimeVersions(root, 'microsandbox')).toEqual([MICROSANDBOX_VERSION])
  })

  it('leaves other packages in the store alone', () => {
    const root = storeWith([MICROSANDBOX_VERSION])
    const other = runtimePackageTree(root, '@agentconnect.md/codex-acp', '1.0.0')
    mkdirSync(other, { recursive: true })
    pruneSupersededMicrosandbox(root)
    expect(installedRuntimeVersions(root, '@agentconnect.md/codex-acp')).toEqual(['1.0.0'])
  })
})
