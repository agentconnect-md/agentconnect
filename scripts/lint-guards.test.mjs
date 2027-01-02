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
// The import cycles recorded when the rule landed; lower it as cycles are fixed, never raise it.
const MAX_CYCLES = 54
const SUPPRESSION_HELP =
  'Do not run `oxlint --suppress-all`, even though Oxlint suggests it: restore oxlint-suppressions.json, then fix the violation or exempt it in the code with `// oxlint-disable-next-line <rule> -- <reason>`.'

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

test('recording sizes lowers and drops entries, and never raises or adds one', () => {
  const limitsPath = join(dir, 'oxlint-size-limits.json')
  const script = join(dir, 'scripts', 'record-size-limits.mjs')
  mkdirSync(dirname(script))
  copyFileSync(join(root, 'scripts', 'record-size-limits.mjs'), script)
  // With a suppressions file, Oxlint adds a summary diagnostic that has no rule or file.
  writeFileSync(join(dir, 'oxlint-suppressions.json'), '{}')
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n')
  const source = (name) => `packages/daemon/src/${name}.ts`
  const limits = structuredClone(sizeLimits)
  limits['max-lines'].recorded = {
    [source('over-limit')]: FILE_LIMIT + 50,
    [source('over-headroom')]: FILE_RECORD,
    [source('at-limit')]: FILE_LIMIT + 50
  }
  limits['max-lines-per-function'].recorded = {}
  writeFileSync(limitsPath, JSON.stringify(limits))

  const run = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' })

  assert.equal(run.status, 0, run.stderr)
  const after = JSON.parse(readFileSync(limitsPath, 'utf8'))
  assert.deepEqual(after['max-lines'].recorded, {
    [source('over-limit')]: FILE_LIMIT + 1,
    [source('over-headroom')]: FILE_RECORD
  })
  assert.deepEqual(after['max-lines-per-function'].recorded, {})
})

test('the suppression baseline holds only known import cycles and never grows', () => {
  const baseline = JSON.parse(readFileSync(join(root, 'oxlint-suppressions.json'), 'utf8'))
  const entries = Object.entries(baseline).flatMap(([file, rules]) =>
    Object.entries(rules).map(([rule, { count }]) => ({ file, rule, count }))
  )
  const foreign = entries.filter(({ rule }) => rule !== 'import/no-cycle').map(({ file, rule }) => `${file}: ${rule}`)
  assert.deepEqual(foreign, [], `oxlint-suppressions.json may only hold import/no-cycle. ${SUPPRESSION_HELP}`)
  const cycles = entries.reduce((sum, { count }) => sum + count, 0)
  assert.ok(
    cycles <= MAX_CYCLES,
    `oxlint-suppressions.json records ${cycles} import cycles, over the limit of ${MAX_CYCLES}. ${SUPPRESSION_HELP}`
  )
})
