#!/usr/bin/env node
// Re-records `oxlint-size-limits.json`: lowers and drops entries by default, `--all` also raises and adds them.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const path = join(root, 'oxlint-size-limits.json')
const all = process.argv.includes('--all')
const original = readFileSync(path, 'utf8')
const limits = JSON.parse(original)
const write = (recorded) => {
  const next = Object.entries(limits).map(([rule, { limit }]) => [rule, { limit, recorded: recorded[rule] }])
  writeFileSync(path, `${JSON.stringify(Object.fromEntries(next), null, 2)}\n`)
}

const sizes = Object.fromEntries(Object.keys(limits).map((rule) => [rule, {}]))
try {
  // With nothing recorded, Oxlint reports the real size of everything over a limit.
  write(sizes)
  const bin = join(root, 'node_modules', 'oxlint', 'bin', 'oxlint')
  const run = spawnSync(process.execPath, [bin, '-f', 'json', '.'], { cwd: root, encoding: 'utf8', maxBuffer: 2 ** 28 })
  for (const { code, filename, message } of JSON.parse(run.stdout).diagnostics) {
    // A file that does not parse reports no size, which would drop its entry.
    if (!code) throw new Error(`${filename}: ${message}`)
    const rule = /^eslint\((.+)\)$/.exec(code)?.[1]
    if (!Object.hasOwn(sizes, rule)) continue
    const file = filename.replaceAll('\\', '/')
    const lines = Number(/\((\d+)\)/.exec(message)[1])
    sizes[rule][file] = Math.max(lines, sizes[rule][file] ?? 0)
  }
  const recorded = {}
  for (const [rule, found] of Object.entries(sizes)) {
    const old = limits[rule].recorded
    const kept = Object.entries(found).filter(([file]) => all || Object.hasOwn(old, file))
    recorded[rule] = Object.fromEntries(
      kept.map(([file, lines]) => [file, all ? lines : Math.min(lines, old[file])]).sort(([a], [b]) => (a < b ? -1 : 1))
    )
  }
  write(recorded)
} catch (error) {
  writeFileSync(path, original)
  throw error
}
