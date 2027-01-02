#!/usr/bin/env node
// Lowers the sizes in `oxlint-size-limits.json` to match files that have shrunk. Never raises or adds one.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const limitsPath = join(root, 'oxlint-size-limits.json')

/** Every size report Oxlint gives when it ignores the recorded sizes. */
function findOversized() {
  const oxlint = join(root, 'node_modules', 'oxlint', 'bin', 'oxlint')
  const { stdout } = spawnSync(process.execPath, [oxlint, '--format', 'json', '.'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, IGNORE_RECORDED_SIZES: '1' },
    maxBuffer: 256 * 1024 * 1024
  })
  const { diagnostics } = JSON.parse(stdout)

  // A file that does not parse gets no size report, so it would look as if it had shrunk.
  const syntaxError = diagnostics.find(({ code, filename }) => !code && filename)
  if (syntaxError) throw new Error(`${syntaxError.filename}: ${syntaxError.message}`)

  return diagnostics
    .filter(({ code }) => code?.startsWith('eslint(max-lines'))
    .map(({ code, filename, message }) => ({
      rule: code.slice('eslint('.length, -1),
      file: filename.replaceAll('\\', '/'),
      lines: Number(message.match(/\((\d+)\)/)[1])
    }))
}

/** The largest size reported for a file, or 0 when it is now within the limit. */
function currentSize(oversized, rule, file) {
  const sizes = oversized.filter((report) => report.rule === rule && report.file === file).map(({ lines }) => lines)
  return Math.max(0, ...sizes)
}

const limits = JSON.parse(readFileSync(limitsPath, 'utf8'))
const oversized = findOversized()

for (const [rule, { recorded }] of Object.entries(limits)) {
  for (const file of Object.keys(recorded)) {
    const size = currentSize(oversized, rule, file)
    if (size === 0) delete recorded[file]
    else if (size < recorded[file]) recorded[file] = size
  }
}

writeFileSync(limitsPath, `${JSON.stringify(limits, null, 2)}\n`)
