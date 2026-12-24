import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { stringify } from 'yaml'

import { rootManifestChanged } from './install-inputs-changed.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const skip = process.platform === 'win32'

// Each image's own packages; everything else its list must hold follows from their workspace dependencies.
const IMAGES = {
  CONTROL_PLANE: ['control-plane', 'setup'],
  EE_CONTROL_PLANE: ['ee-control-plane', 'setup'],
  WEB: ['web'],
  RELAY: ['relay'],
  MEETING_SERVICE: ['meeting-service'],
  DAEMON: ['daemon'],
  COMPUTER: ['computer'],
  MEETING: ['meeting']
}

const listedPackages = (image) =>
  execFileSync('sh', ['-c', `. ./scripts/image-inputs.sh; printf %s "$${image}_IMAGE_PACKAGES"`], {
    cwd: root,
    encoding: 'utf8'
  }).split(' ')

test('every image lists the whole workspace closure it installs', { skip }, () => {
  for (const [image, entries] of Object.entries(IMAGES)) {
    const closure = new Set()
    const visit = (dir) => {
      if (closure.has(dir)) return
      closure.add(dir)
      const manifest = JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8'))
      const dependencies = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies }
      for (const [name, range] of Object.entries(dependencies)) {
        if (range.startsWith('workspace:')) visit(name.replace('@agentconnect.md/', ''))
      }
    }
    entries.forEach(visit)
    const listed = listedPackages(image)
    const missing = [...closure].map((dir) => `packages/${dir}`).filter((dir) => !listed.includes(dir))
    assert.deepEqual(missing, [], image)
  }
})

test('the root manifest counts only through fields a filtered install reads', () => {
  const base = { packageManager: 'pnpm@1.0.0', scripts: { prepare: 'a', test: 'a' }, dependencies: { a: '1' } }
  const changed = (head) => rootManifestChanged(JSON.stringify(base), JSON.stringify({ ...base, ...head }))
  assert.equal(changed({ dependencies: { a: '2' }, devDependencies: { b: '1' } }), false)
  assert.equal(changed({ scripts: { prepare: 'a', test: 'b' } }), false)
  assert.equal(changed({ scripts: { prepare: 'b', test: 'a' } }), true)
  assert.equal(changed({ packageManager: 'pnpm@2.0.0' }), true)
  assert.equal(changed({ pnpm: { overrides: {} } }), true)
})

test('a release rebuilds only the images whose own inputs changed', { skip }, () => {
  const repo = mkdtempSync(join(tmpdir(), 'ac-image-inputs-'))
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const run = (command, args) => execFileSync(command, args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' })
  const git = (...args) =>
    run('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args])
  const write = (path, content) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), content)
  }
  const scripts = [
    'component-versions.sh',
    'image-inputs.sh',
    'install-inputs-changed.mjs',
    'lockfile-closure-changed.mjs',
    'publish-setup-if-changed.sh'
  ]
  mkdirSync(join(repo, 'scripts'))
  for (const script of scripts) copyFileSync(join(root, 'scripts', script), join(repo, 'scripts', script))
  symlinkSync(join(root, 'node_modules'), join(repo, 'node_modules'))
  write('.gitignore', 'node_modules\n')

  const lock = { lockfileVersion: '9.0', importers: {}, packages: {}, snapshots: {} }
  const install = (dir, version) => {
    const name = dir.replace('/', '-')
    lock.importers[dir] = { dependencies: { [name]: { specifier: version, version } } }
    lock.packages[`${name}@${version}`] = { resolution: { integrity: `sha512-${version}` } }
    lock.snapshots[`${name}@${version}`] = {}
  }
  for (const dir of new Set(['.', ...Object.keys(IMAGES).flatMap(listedPackages)])) install(dir, '1.0.0')
  const manifest = { packageManager: 'pnpm@1.0.0', dependencies: { tool: '1' } }

  let release = 0
  // The images rebuilt by a release holding `change`; Setup must publish exactly when the Control Plane rebuilds.
  const rebuilt = (change) => {
    change()
    write('pnpm-lock.yaml', stringify(lock))
    write('package.json', JSON.stringify(manifest))
    git('add', '.')
    git('commit', '--quiet', '--allow-empty', '-m', 'release')
    const previous = `v1.0.0-rc.${release}`
    release += 1
    const tag = `v1.0.0-rc.${release}`
    git('tag', tag)
    const lines = run('bash', ['scripts/component-versions.sh', tag]).trim().split('\n')
    const names = lines.filter((line) => line.endsWith(`=${tag}`)).map((line) => line.split('=')[0])
    const setup = run('sh', ['scripts/publish-setup-if-changed.sh', previous, 'rc', 'check']).trim()
    assert.equal(setup, names.includes('controlPlane') ? 'changed' : 'unchanged')
    assert.equal(names.includes('setup'), names.includes('controlPlane'))
    return names.filter((name) => name !== 'setup').sort()
  }
  const all = ['computer', 'controlPlane', 'daemon', 'eeControlPlane', 'meeting', 'meetingService', 'relay', 'web']
  const messageUsers = ['controlPlane', 'daemon', 'eeControlPlane', 'relay']

  git('-c', 'init.templateDir=', 'init', '--quiet')
  const cases = [
    ['the first release', all, () => {}],
    ['nothing', [], () => {}],
    [
      'release tooling',
      [],
      () => {
        install('.', '2.0.0')
        manifest.dependencies.tool = '2'
      }
    ],
    ['a root test helper', [], () => write('scripts/vitest-test-budget.ts', 'export {}\n')],
    ['enterprise code', ['eeControlPlane'], () => write('packages/ee-control-plane/src/cloud.ts', 'export {}\n')],
    ['enterprise license', ['eeControlPlane'], () => write('LICENSE.enterprise', 'updated license\n')],
    [
      'control plane',
      ['controlPlane', 'eeControlPlane'],
      () => write('packages/control-plane/src/app.ts', 'export {}\n')
    ],
    ['one dependency of one package', ['web'], () => install('packages/web', '2.0.0')],
    ['a shared package', messageUsers, () => write('packages/message/src/index.ts', 'export {}\n')],
    ['a dependency of a shared package', messageUsers, () => install('packages/message', '2.0.0')],
    ['the package manager', all, () => (manifest.packageManager = 'pnpm@2.0.0')],
    ['a lockfile format the walk does not know', all, () => (lock.lockfileVersion = '10.0')]
  ]
  for (const [name, expected, change] of cases) assert.deepEqual(rebuilt(change), expected, name)
})
