import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { withVersion } from './semantic-release-version.js'

const root = resolve(import.meta.dirname, '..')

const repositoryUrl = 'https://git.example.test/example-org/example-repo'

// A clone of a local remote whose last stable version is 2.24.0, with a feature to release after it.
function releaseRepository(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ac-release-version-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'work')
  mkdirSync(cwd)
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'release-test',
    GIT_AUTHOR_EMAIL: 'release-test@example.test',
    GIT_COMMITTER_NAME: 'release-test',
    GIT_COMMITTER_EMAIL: 'release-test@example.test',
    GITHUB_ACTIONS: 'true',
    GITHUB_REF: 'refs/heads/release',
    GITHUB_OUTPUT: join(dir, 'output'),
    GITHUB_STEP_SUMMARY: join(dir, 'summary')
  }
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  // The real configuration, without the step that calls GitHub.
  const config = `import config from ${JSON.stringify(import.meta.resolve('../release.config.js'))}
    const plugins = config.plugins
      .filter((plugin) => [plugin].flat()[0] !== './scripts/semantic-release-github.js')
      .map((plugin) => (String(plugin).startsWith('./') ? ${JSON.stringify(root)} + plugin.slice(1) : plugin))
    export default { ...config, plugins, repositoryUrl: ${JSON.stringify(repositoryUrl)} }`
  writeFileSync(join(cwd, 'release.config.mjs'), config)
  git('init', '--quiet', '--bare', '--initial-branch=main', join(dir, 'remote.git'))
  git('init', '--quiet', '--initial-branch=main')
  // Git reads and writes the local remote under the example address.
  git('config', `url.${pathToFileURL(join(dir, 'remote.git')).href}.insteadOf`, repositoryUrl)
  git('remote', 'add', 'origin', repositoryUrl)
  git('add', '.')
  git('commit', '--quiet', '-m', 'chore: start')
  git('tag', 'v2.24.0')
  git('commit', '--quiet', '--allow-empty', '-m', 'feat: add a feature')
  git('checkout', '--quiet', '-b', 'release')
  git('push', '--quiet', 'origin', 'main', 'release', '--tags')
  // Runs the script as the release job does.
  const release = (version, extra) => {
    const script = join(root, 'scripts/semantic-release-version.js')
    return spawnSync(process.execPath, [script], {
      cwd,
      env: { ...env, RELEASE_VERSION: version, ...extra },
      encoding: 'utf8'
    })
  }
  return { env, git, release, tags: () => git('ls-remote', '--tags', 'origin').match(/v[\d.]+$/gm) }
}

test('a chosen version replaces the computed one in the tag, the notes and the later jobs', (t) => {
  const { env, release, tags } = releaseRepository(t)
  const { status, stdout, stderr } = release('3.1.0')
  assert.equal(status, 0, stdout + stderr)
  assert.deepEqual(tags(), ['v2.24.0', 'v3.1.0'])
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'version=v3.1.0\n')
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')
  assert.match(summary, /Release v3\.1\.0/)
  assert.match(summary, /example-repo\/compare\/v2\.24\.0\.\.\.v3\.1\.0/)
})

test('a rerun after the tag was pushed resumes the chosen version', (t) => {
  const { env, git, release, tags } = releaseRepository(t)
  assert.equal(release('3.1.0').status, 0)
  rmSync(env.GITHUB_OUTPUT)
  const { status, stdout, stderr } = release('3.1.0', { GITHUB_RUN_ATTEMPT: '2', GITHUB_SHA: git('rev-parse', 'HEAD') })
  assert.equal(status, 0, stdout + stderr)
  assert.deepEqual(tags(), ['v2.24.0', 'v3.1.0'])
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'version=v3.1.0\n')
})

test('a version that is not above the last stable one fails the job and publishes nothing', (t) => {
  const { release, tags } = releaseRepository(t)
  const { status, stderr } = release('2.24.0')
  assert.equal(status, 1)
  assert.match(stderr, /not above the last stable version 2\.24\.0/)
  assert.deepEqual(tags(), ['v2.24.0'])
})

test('only a plain stable version can be chosen, and only on a stable branch', async () => {
  const verify = (version, type = 'release') => {
    const nextRelease = { version: '2.25.0' }
    const context = { branch: { name: 'main', type }, lastRelease: { version: '2.24.0' }, nextRelease, logger: console }
    return withVersion({ verifyRelease() {} }, version).verifyRelease(context)
  }
  for (const version of ['v3.0.0', '3.0', '3.0.0-rc.1', '3.0.0+build', '', undefined]) {
    await assert.rejects(verify(version), /not a stable version/, String(version))
  }
  await assert.rejects(verify('3.0.0', 'prerelease'), /Cannot release 3\.0\.0 from main/)
})
