#!/usr/bin/env node
// Prints whether pnpm-lock.yaml or the root package.json changes what installing the given workspace packages yields.
//   node scripts/install-inputs-changed.mjs <base-rev> <head-rev> <package-dir>...

import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'

import { lockfileClosureChanged } from './lockfile-closure-changed.mjs'

// A filtered install skips the root's own dependencies and scripts, except `prepare`; any other field counts.
function installFields(text) {
  const manifest = JSON.parse(text)
  return { ...manifest, dependencies: null, devDependencies: null, scripts: manifest.scripts?.prepare }
}

export function rootManifestChanged(baseText, headText) {
  return !isDeepStrictEqual(installFields(baseText), installFields(headText))
}

if (import.meta.main) {
  const [base, head, ...packageDirs] = process.argv.slice(2)
  if (!base || !head || packageDirs.length === 0) {
    process.stderr.write('usage: install-inputs-changed.mjs <base-rev> <head-rev> <package-dir>...\n')
    process.exit(2)
  }
  const show = (rev, path) =>
    execFileSync('git', ['show', `${rev}:${path}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const changed =
    rootManifestChanged(show(base, 'package.json'), show(head, 'package.json')) ||
    lockfileClosureChanged(show(base, 'pnpm-lock.yaml'), show(head, 'pnpm-lock.yaml'), packageDirs)
  process.stdout.write(changed ? 'changed\n' : 'unchanged\n')
}
