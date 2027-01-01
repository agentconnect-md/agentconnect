import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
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

const sizeLimits = JSON.parse(readFileSync(join(root, 'oxlint-size-limits.json'), 'utf8'))
const { limit: FILE_LIMIT, headroom: FILE_HEADROOM } = sizeLimits['max-lines']
const { limit: FUNCTION_LIMIT, headroom: FUNCTION_HEADROOM } = sizeLimits['max-lines-per-function']
const FILE_RECORD = FILE_LIMIT + 200
const FUNCTION_RECORD = FUNCTION_LIMIT + 200
const lines = (count) => '// line\n'.repeat(count)
const fn = (count) => `export function probe() {\n${lines(count - 2)}}\n`

let dir
let reports
let sizeReports

before(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ac-lint-guards-')))
  copyFileSync(join(root, 'oxlint.config.mts'), join(dir, 'oxlint.config.mts'))
  sizeLimits['max-lines'].recorded = {
    'packages/daemon/src/at-headroom.ts': FILE_RECORD,
    'packages/web/src/app/(console)/[slug]/at-headroom.ts': FILE_RECORD,
    'packages/daemon/src/over-headroom.ts': FILE_RECORD
  }
  sizeLimits['max-lines-per-function'].recorded = {
    'packages/daemon/src/fn-at-headroom.ts': FUNCTION_RECORD,
    'packages/daemon/src/fn-over-headroom.ts': FUNCTION_RECORD
  }
  writeFileSync(join(dir, 'oxlint-size-limits.json'), JSON.stringify(sizeLimits))
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'junction')
  const files = {
    [`${CP}/http/routes/probe.ts`]: read,
    [`${CP}/http/mcp/probe.ts`]: read,
    [`${CP}/ws/handlers/probe.ts`]: read,
    [`${CP}/orchestrator/probe.ts`]: read,
    [`${WEB}/components/Probe.tsx`]: copy,
    [`${WEB}/components/Probe.test.tsx`]: copy,
    [`${WEB}/components/console/Probe.tsx`]: copy,
    [`${WEB}/app/Probe.tsx`]: copy,
    'packages/daemon/src/at-limit.ts': lines(FILE_LIMIT),
    'packages/daemon/src/over-limit.ts': lines(FILE_LIMIT + 1),
    'packages/daemon/src/at-headroom.ts': lines(FILE_RECORD + FILE_HEADROOM),
    'packages/web/src/app/(console)/[slug]/at-headroom.ts': lines(FILE_RECORD + FILE_HEADROOM),
    'packages/daemon/src/over-headroom.ts': lines(FILE_RECORD + FILE_HEADROOM + 1),
    'packages/daemon/src/fn-at-limit.ts': fn(FUNCTION_LIMIT),
    'packages/daemon/src/fn-over-limit.ts': fn(FUNCTION_LIMIT + 1),
    'packages/daemon/src/fn-at-headroom.ts': fn(FUNCTION_RECORD + FUNCTION_HEADROOM),
    'packages/daemon/src/fn-over-headroom.ts': fn(FUNCTION_RECORD + FUNCTION_HEADROOM + 1),
    'packages/daemon/src/long.test.ts': lines(FILE_LIMIT + 1),
    'packages/daemon/test/long.ts': lines(FILE_LIMIT + 1)
  }
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  const bin = join(root, 'node_modules', 'oxlint', 'bin', 'oxlint')
  const run = spawnSync(process.execPath, [bin, '-f', 'json', 'packages'], { cwd: dir, encoding: 'utf8' })
  assert.ok(run.stdout.trimStart().startsWith('{'), `oxlint did not run: ${run.stdout}${run.stderr}`)
  reports = {}
  sizeReports = []
  for (const { code, filename, severity, labels } of JSON.parse(run.stdout).diagnostics) {
    const file = relative(dir, resolve(dir, filename)).replaceAll('\\', '/')
    if (/^eslint\(max-lines/.test(code)) sizeReports.push(`${severity} ${code} ${file}`)
    if (code !== RULE) continue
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

test('a source file or function over its limit, or past the headroom on its recorded size, is an error', () => {
  assert.deepEqual(sizeReports.sort(), [
    'error eslint(max-lines) packages/daemon/src/over-headroom.ts',
    'error eslint(max-lines) packages/daemon/src/over-limit.ts',
    'error eslint(max-lines-per-function) packages/daemon/src/fn-over-headroom.ts',
    'error eslint(max-lines-per-function) packages/daemon/src/fn-over-limit.ts'
  ])
})
