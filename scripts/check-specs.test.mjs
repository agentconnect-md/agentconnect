import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { parseHeader, verdict } from './check-specs.mjs'

const PASS = 'Model checking completed. No error has been found.\n'
const violated = (name) => `Error: Invariant ${name} is violated.\n`

test('a configuration must declare its result', () => {
  assert.deepEqual(parseHeader('\\* expect: pass\nSPECIFICATION Spec\n', 'a'), { violates: null, tier: 'ci' })
  assert.deepEqual(parseHeader('\\* expect: violates NoSplit\n\\* tier: full\n', 'a'), {
    violates: 'NoSplit',
    tier: 'full'
  })
  assert.throws(() => parseHeader('SPECIFICATION Spec\n', 'a'), /declares no/)
  assert.throws(() => parseHeader('\\* expect: pass\n\\* tier: nightly\n', 'a'), /unknown tier/)
})

test('only a completed search is a pass', () => {
  assert.equal(verdict(PASS, 0, null).ok, true)
  assert.equal(verdict(violated('NoSplit'), 12, null).ok, false)
  assert.equal(verdict('***Parse Error***\n', 150, null).ok, false)
  assert.equal(verdict('', 0, null).ok, false)
})

test('an expected violation must name the declared invariant', () => {
  assert.equal(verdict(violated('NoSplit'), 12, 'NoSplit').ok, true)
  assert.equal(verdict(violated('TypeOK'), 12, 'NoSplit').ok, false)
  assert.equal(verdict(PASS, 0, 'NoSplit').ok, false)
  assert.equal(verdict('***Parse Error***\n', 150, 'NoSplit').ok, false)
})

test('code markers and models name each other', () => {
  const root = resolve(import.meta.dirname, '..')
  const hits = execFileSync('git', ['grep', '-hoE', 'Modelled in docs/designs/specs/[a-z-]+', '--', 'packages/*.ts'], {
    cwd: root,
    encoding: 'utf8'
  })
  const marked = new Set(
    hits
      .trim()
      .split('\n')
      .map((line) => line.split('/').at(-1))
  )
  const models = readdirSync(resolve(root, 'docs/designs/specs'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  assert.deepEqual([...marked].sort(), models.sort())
})
