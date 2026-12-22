import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { after, before, test } from 'node:test'

// The tenancy and i18n guards run through Oxlint's JS plugin support, which its semver does not cover, so plant violations and require the reports.
const root = resolve(import.meta.dirname, '..')
const RULE = 'eslint-js(no-restricted-syntax)'
const CP = 'packages/control-plane/src'
const WEB = 'packages/web/src'

const read = `declare const repo: { getUnscoped(id: string): unknown; get(id: string): unknown }
export const direct = repo.getUnscoped('a')
export const optional = repo?.getUnscoped('b')
export const fenced = repo.get('c')
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a justified exemption
export const exempt = repo.getUnscoped('d')
`
const copy = `export const Probe = () => (
  <div title="Hello" data-kind="ignored">
    Visible text
  </div>
)
`

let dir
let reports

before(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ac-lint-guards-')))
  copyFileSync(join(root, 'oxlint.config.mts'), join(dir, 'oxlint.config.mts'))
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'junction')
  const files = {
    [`${CP}/http/routes/probe.ts`]: read,
    [`${CP}/http/mcp/probe.ts`]: read,
    [`${CP}/ws/handlers/probe.ts`]: read,
    [`${CP}/orchestrator/probe.ts`]: read,
    [`${WEB}/components/Probe.tsx`]: copy,
    [`${WEB}/components/Probe.test.tsx`]: copy,
    [`${WEB}/components/console/Probe.tsx`]: copy,
    [`${WEB}/app/Probe.tsx`]: copy
  }
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  const bin = join(root, 'node_modules', 'oxlint', 'bin', 'oxlint')
  const run = spawnSync(process.execPath, [bin, '-f', 'json', 'packages'], { cwd: dir, encoding: 'utf8' })
  assert.ok(run.stdout.trimStart().startsWith('{'), `oxlint did not run: ${run.stdout}${run.stderr}`)
  reports = {}
  for (const { code, filename, severity, labels } of JSON.parse(run.stdout).diagnostics) {
    if (code !== RULE) continue
    const file = relative(dir, resolve(dir, filename)).replaceAll('\\', '/')
    ;(reports[file] ??= []).push(`${severity}:${labels[0].span.line}`)
  }
  for (const lines of Object.values(reports)) lines.sort()
})

after(() => rmSync(dir, { recursive: true, force: true }))

test('an unscoped read on the HTTP, MCP or WS surface is an error unless exempted inline', () => {
  for (const surface of ['http/routes', 'http/mcp', 'ws/handlers']) {
    assert.deepEqual(reports[`${CP}/${surface}/probe.ts`], ['error:2', 'error:3'], surface)
  }
  assert.equal(reports[`${CP}/orchestrator/probe.ts`], undefined)
})

test('hardcoded JSX copy is reported outside the allowlisted trees', () => {
  assert.deepEqual(reports[`${WEB}/components/Probe.tsx`], ['warning:2', 'warning:2'])
  for (const file of ['components/Probe.test.tsx', 'components/console/Probe.tsx', 'app/Probe.tsx']) {
    assert.equal(reports[`${WEB}/${file}`], undefined, file)
  }
})
