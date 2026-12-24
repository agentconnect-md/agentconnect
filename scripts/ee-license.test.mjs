import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'

test('enterprise package paths, manifests and distributed licenses agree', () => {
  const packages = new URL('../packages/', import.meta.url)
  for (const dir of readdirSync(packages)) {
    const file = new URL(dir + '/package.json', packages)
    if (!existsSync(file)) continue
    const pkg = JSON.parse(readFileSync(file, 'utf8'))
    if (!dir.startsWith('ee-')) {
      assert.ok(!pkg.name.startsWith('@agentconnect.md/ee-'), dir)
      continue
    }
    assert.equal(pkg.name, '@agentconnect.md/' + dir)
    assert.equal(pkg.private, true, dir)
    assert.equal(pkg.license, 'SEE LICENSE IN LICENSE', dir)
    for (const name of ['build:package', 'prepack'])
      assert.ok(pkg.scripts[name]?.includes('node ../../scripts/ee-license.mjs'), dir)
  }
})
