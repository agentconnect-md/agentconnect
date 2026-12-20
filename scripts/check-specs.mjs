#!/usr/bin/env node
// Model-checks every TLA+ configuration under docs/designs/specs against the result its first line declares.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const SPECS = resolve(import.meta.dirname, '../docs/designs/specs')

/** The declared result of one configuration; a missing or unknown header is an error, never a silent pass. */
export function parseHeader(text, name) {
  const expect = /^\\\* expect: (?:(pass)|violates (\w+))$/m.exec(text)
  if (!expect)
    throw new Error(`${name}: the configuration declares no "\\* expect: pass" or "\\* expect: violates <Invariant>"`)
  const tier = /^\\\* tier: (\w+)$/m.exec(text)?.[1] ?? 'ci'
  if (tier !== 'ci' && tier !== 'full') throw new Error(`${name}: unknown tier ${tier}`)
  return { violates: expect[2] ?? null, tier }
}

/** Whether TLC's output is the declared result; a parse error or a crash is neither a pass nor a violation. */
export function verdict(output, status, violates) {
  const violated = /Error: Invariant (\w+) is violated/.exec(output)?.[1] ?? null
  if (violates === null) {
    if (status === 0 && output.includes('Model checking completed. No error has been found.'))
      return { ok: true, got: 'pass' }
    return { ok: false, got: violated ? `violates ${violated}` : `TLC exited ${status}` }
  }
  return {
    ok: violated === violates,
    got: violated ? `violates ${violated}` : status === 0 ? 'pass' : `TLC exited ${status}`
  }
}

function configurations() {
  return readdirSync(SPECS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const dir = join(SPECS, entry.name)
      const files = readdirSync(dir)
      const modules = files.filter((file) => file.endsWith('.tla'))
      if (modules.length !== 1)
        throw new Error(`${entry.name}: expected exactly one .tla module, found ${modules.length}`)
      return files
        .filter((file) => file.endsWith('.cfg'))
        .sort()
        .map((file) => {
          const name = `${entry.name}/${file.slice(0, -4)}`
          return { name, dir, module: modules[0], file, ...parseHeader(readFileSync(join(dir, file), 'utf8'), name) }
        })
    })
}

function main() {
  const jar = process.env.TLA2TOOLS_JAR
  if (!jar || !existsSync(jar)) {
    console.error('Set TLA2TOOLS_JAR to a tla2tools.jar from https://github.com/tlaplus/tlaplus/releases')
    process.exit(2)
  }
  const full = process.argv.includes('--full')
  const only = process.argv.slice(2).filter((arg) => !arg.startsWith('--'))
  const selected = configurations().filter(
    (config) => (full || config.tier === 'ci') && (only.length === 0 || only.some((part) => config.name.includes(part)))
  )
  if (selected.length === 0) {
    console.error('No configuration matched')
    process.exit(2)
  }
  let failed = 0
  for (const config of selected) {
    const meta = mkdtempSync(join(tmpdir(), 'tlc-'))
    const started = Date.now()
    const run = spawnSync(
      'java',
      [
        '-XX:+UseParallelGC',
        '-cp',
        resolve(jar),
        'tlc2.TLC',
        '-workers',
        'auto',
        '-noGenerateSpecTE',
        '-metadir',
        meta,
        '-config',
        config.file,
        config.module
      ],
      { cwd: config.dir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }
    )
    rmSync(meta, { recursive: true, force: true })
    if (run.error) throw run.error
    const output = `${run.stdout}${run.stderr}`
    const result = verdict(output, run.status, config.violates)
    const states = /([\d,]+) distinct states found, [\d,]+ states left on queue\.\n/.exec(output)?.[1] ?? '?'
    const seconds = ((Date.now() - started) / 1000).toFixed(1)
    console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${config.name}: ${result.got} (${states} states, ${seconds} s)`)
    if (!result.ok) {
      failed += 1
      console.log(`     expected ${config.violates ? `violates ${config.violates}` : 'pass'}\n${output}`)
    }
  }
  console.log(`${selected.length - failed} of ${selected.length} configurations matched their declared result`)
  process.exit(failed === 0 ? 0 : 1)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main()
