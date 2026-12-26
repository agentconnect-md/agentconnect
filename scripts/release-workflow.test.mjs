import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { parse } from 'yaml'

const workflowDirectory = new URL('../.github/workflows/', import.meta.url)
const workflows = Object.fromEntries(
  readdirSync(workflowDirectory)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => [name, parse(readFileSync(new URL(name, workflowDirectory), 'utf8'))])
)

test('release tags and release records cannot trigger another workflow run', () => {
  for (const [name, workflow] of Object.entries(workflows)) {
    const events = workflow.on
    assert.equal(typeof events, 'object', name)
    assert.ok(!Array.isArray(events), name)
    for (const event of ['create', 'release', 'workflow_run']) assert.ok(!(event in events), `${name}: ${event}`)
    if ('push' in events) {
      assert.ok(events.push?.branches?.length, `${name}: push must select branches explicitly`)
      assert.equal(events.push.tags, undefined, name)
    }
  }
  assert.deepEqual(Object.keys(workflows['build.yaml'].on), ['workflow_call', 'workflow_dispatch'])
})

test('one release/prepare job starts npm, images, and chart in parallel and all gate notification', () => {
  const release = workflows['release.yaml'].jobs.release
  assert.equal(release.uses, './.github/workflows/build.yaml')
  assert.equal(release.with.create_release, true)
  assert.equal(release.concurrency['cancel-in-progress'], false)
  assert.equal(release.permissions['id-token'], 'write')
  const jobs = workflows['build.yaml'].jobs
  const { run, env } = jobs.prepare.steps.find((step) => step.id === 'release')
  assert.match(run, /inputs\.release_version != '' && 'node scripts\/semantic-release-version\.js'/)
  assert.match(run, /\|\| 'pnpm exec semantic-release'/)
  assert.equal(env.RELEASE_VERSION, '${{ inputs.release_version }}')
  assert.match(jobs.prepare.steps.find((step) => step.id === 'meta').if, /steps\.release\.outputs\.version != ''/)
  for (const name of ['build-images', 'publish-chart', 'build-macos-app']) {
    assert.equal(jobs[name].needs, 'prepare')
    assert.match(jobs[name].if, /needs\.prepare\.outputs\.version != ''/)
  }
  assert.match(jobs['build-macos-app'].if, /needs\.prepare\.outputs\.macosArchitectures != ''/)
  const planner = jobs.prepare.steps.find((step) => step.id === 'npm-plan')
  assert.equal(planner.shell, 'bash')
  assert.match(planner.run, /publish-npm\.mjs .* --plan/)
  assert.match(planner.if, /inputs\.create_release/)
  // npm waits for required apps and may proceed when the planner skipped their build.
  assert.deepEqual(jobs['publish-npm'].needs, ['prepare', 'build-macos-app'])
  assert.match(jobs['publish-npm'].if, /needs\.prepare\.outputs\.version != ''/)
  assert.match(jobs['publish-npm'].if, /needs\.prepare\.outputs\.publishNpm == 'true'/)
  assert.match(jobs['publish-npm'].if, /needs\.build-macos-app\.result == 'success'/)
  assert.match(jobs['publish-npm'].if, /needs\.build-macos-app\.result == 'skipped'/)
  assert.deepEqual(jobs['notify-workflow'].needs, ['prepare', 'finalize', 'publish-chart', 'publish-npm'])
  assert.match(jobs['notify-workflow'].if, /needs\.publish-npm\.result == 'success'/)
  assert.match(jobs['notify-workflow'].if, /needs\.prepare\.outputs\.publishNpm == 'false'/)
  assert.equal(jobs['publish-npm'].permissions['id-token'], 'write')
})

test(
  'Cut Release starts the stable release once, with the chosen version',
  { skip: process.platform === 'win32' },
  (t) => {
    const { release } = workflows['cut-release.yaml'].jobs
    const { on, jobs } = workflows['release.yaml']
    // Moving the branch must not start a second run beside the dispatched one.
    assert.deepEqual(on.push.branches, ['main'])
    assert.ok('version' in on.workflow_dispatch.inputs)
    assert.equal(jobs.release.with.release_version, '${{ inputs.version }}')
    assert.deepEqual(release.permissions, { actions: 'write' })
    const step = (name) => release.steps.find((candidate) => candidate.name === name)
    assert.equal(release.steps[0], step('Check the version'))
    assert.equal(release.steps.at(-1), step('Start Release'))

    const dir = mkdtempSync(join(tmpdir(), 'ac-cut-release-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
    const run = (name, version) => {
      const env = { PATH: `${dir}${delimiter}${process.env.PATH}`, GITHUB_REPOSITORY: 'example-org/example-repo' }
      return spawnSync('bash', ['-e', '-c', step(name).run], { env: { ...env, VERSION: version }, encoding: 'utf8' })
    }
    const dispatch = ['workflow', 'run', 'release.yaml', '--repo', 'example-org/example-repo', '--ref', 'release']
    assert.deepEqual(run('Start Release', '').stdout.trim().split('\n'), dispatch)
    const chosen = [...dispatch, '-f', 'version=3.0.0']
    assert.deepEqual(run('Start Release', '3.0.0').stdout.trim().split('\n'), chosen)
    for (const version of ['3.0.0', '10.20.30']) assert.equal(run('Check the version', version).status, 0, version)
    for (const version of ['v3.0.0', '3.0', '3.0.0-rc.1', '03.0.0', '3.0.0 ', '3.0.0\n4.0.0']) {
      assert.equal(run('Check the version', version).status, 1, version)
    }
  }
)

function imageLegs(target) {
  const { prepare } = workflows['build.yaml'].jobs
  const { run } = prepare.steps.find((step) => step.id === 'build-matrix')
  const program = /matrix="\$\(jq -c --argjson targets "\$changed" '([\s\S]*?)' "\$bake_config"\)"/.exec(run)[1]
  return JSON.parse(
    execFileSync('jq', ['-c', '--argjson', 'targets', JSON.stringify(Object.keys(target)), program], {
      input: JSON.stringify({ target }),
      encoding: 'utf8'
    })
  )
}

test(
  'each architecture shares a Control Plane builder while EE-only changes stay independent',
  { skip: process.platform === 'win32' },
  () => {
    const targets = Object.fromEntries(
      ['control-plane', 'ee-control-plane'].map((name) => [
        name,
        { target: name, tags: ['registry.example.test/' + name + ':v1.0.0'], platforms: ['linux/amd64', 'linux/arm64'] }
      ])
    )
    const paired = imageLegs(targets)
    assert.equal(paired.length, 2)
    for (const leg of paired) {
      assert.equal(leg.target, 'control-plane')
      assert.equal(leg.ee.target, 'ee-control-plane')
      assert.equal(leg.ee.arch, leg.arch)
      assert.equal(leg.ee.runner, leg.runner)
      assert.notEqual(leg.ee.cache_ref, leg.cache_ref)
    }
    assert.deepEqual(
      imageLegs({ 'ee-control-plane': targets['ee-control-plane'] }),
      paired.map((leg) => leg.ee)
    )
  }
)

test('every platform of the daemon image builds natively, is verified, then joins the release index by digest', () => {
  const { 'build-images': images } = workflows['build.yaml'].jobs
  const daemon = { tags: ['registry.example.test/daemon:v1.0.0'], platforms: ['linux/amd64', 'linux/arm64'] }
  const legs = imageLegs({ daemon })
  assert.deepEqual(
    legs.map((leg) => [leg.platforms, leg.runner, leg.verify, leg.split]),
    [
      ['linux/amd64', 'ubuntu-latest', 'daemon', true],
      ['linux/arm64', 'ubuntu-24.04-arm', 'daemon', true]
    ]
  )
  // Node crashes at random under QEMU, so no leg may need it.
  assert.ok(!images.steps.some((step) => step.uses?.startsWith('docker/setup-qemu-action')))
  const at = (name) => images.steps.findIndex((step) => step.name === name)
  assert.ok(at('Build') < at('Verify the daemon image') && at('Verify the daemon image') < at('Push'))
  assert.match(images.steps[at('Push')].with.outputs, /matrix\.split && format\('type=image,.*push-by-digest=true/)
  assert.match(images.steps[at('Record the platform digest')].env.DIGEST, /steps\.push\.outputs\.digest/)
})

test(
  'enterprise image reuse requires both platform builds and the same pinned inputs',
  { skip: process.platform === 'win32' },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ac-ee-release-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'docker'), '#!/bin/sh\ncat "$REGISTRY_DIR/${4##*:}"\n', { mode: 0o755 })
    const script = fileURLToPath(new URL('./ee-image-effective.sh', import.meta.url))
    const build = 'v1.2.0-rc.1'
    const previous = 'v1.2.0-rc.2'
    const next = 'v1.2.0-rc.3'
    const choose = (fingerprint) =>
      execFileSync('bash', [script, 'registry.example.test/ee-control-plane', next, previous, fingerprint], {
        env: { ...process.env, PATH: dir + delimiter + process.env.PATH, REGISTRY_DIR: dir },
        encoding: 'utf8',
        stdio: 'pipe'
      }).trim()
    const platform = {
      config: { Labels: { 'io.agentconnect.ee.inputs': 'current', 'io.agentconnect.image.version': build } }
    }
    const index = JSON.stringify({ 'linux/amd64': platform, 'linux/arm64': platform })
    writeFileSync(join(dir, previous), index)
    assert.equal(choose('current'), next)
    writeFileSync(join(dir, build), index)
    assert.equal(choose('current'), build)
    assert.equal(choose('rotated'), next)
    writeFileSync(join(dir, previous), JSON.stringify({ 'linux/amd64': platform }))
    assert.equal(choose('current'), next)
  }
)

test('a stable release attaches the VS Code extension under one asset name', () => {
  const job = workflows['build.yaml'].jobs['publish-vsix']
  assert.equal(job.needs, 'prepare')
  assert.match(job.if, /inputs\.create_release/)
  assert.match(job.if, /needs\.prepare\.outputs\.latest == 'true'/)
  assert.deepEqual(job.permissions, { contents: 'write' })
  assert.equal(job.steps[0].with.ref, '${{ needs.prepare.outputs.version }}')
  const attach = job.steps.at(-1).run
  assert.match(
    attach,
    /packages\/vscode\/scripts\/package\.mjs "\$RELEASE_TAG" "\$RUNNER_TEMP\/agentconnect-vscode\.vsix"/
  )
  assert.match(attach, /gh release upload "\$RELEASE_TAG" "\$RUNNER_TEMP\/agentconnect-vscode\.vsix" --clobber/)
})

test(
  'publishing the chart retries a failed push and still fails when none succeeds',
  { skip: process.platform === 'win32' },
  (t) => {
    const { run } = workflows['build.yaml'].jobs['publish-chart'].steps.find((step) => /helm push/.test(step.run ?? ''))
    const publish = (failures, failing = 'push') => {
      const dir = mkdtempSync(join(tmpdir(), 'ac-chart-push-'))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      const log = join(dir, 'log')
      // Records each call and fails the first `failures` calls of the `failing` subcommand.
      const helm = `#!/bin/sh\necho "$1" >> "${log}"\n[ "$1" != "${failing}" ] || [ "$(grep -c "^$1$" "${log}")" -gt ${failures} ]\n`
      writeFileSync(join(dir, 'helm'), helm, { mode: 0o755 })
      writeFileSync(join(dir, 'sleep'), '#!/bin/sh\n', { mode: 0o755 })
      const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, RUNNER_TEMP: dir }
      Object.assign(env, { VERSION: 'v1.2.3', REGISTRY: 'registry.example.test', OWNER: 'example-org' })
      const { status } = spawnSync('bash', ['-e', '-c', run], { env })
      return { status, calls: readFileSync(log, 'utf8').trim().split('\n') }
    }
    assert.deepEqual(publish(0), { status: 0, calls: ['package', 'push'] })
    assert.deepEqual(publish(2), { status: 0, calls: ['package', 'push', 'push', 'push'] })
    assert.deepEqual(publish(9), { status: 1, calls: ['package', 'push', 'push', 'push', 'push'] })
    assert.deepEqual(publish(9, 'package'), { status: 1, calls: ['package'] })
  }
)

test(
  'hook installation leaves CI alone and still installs hooks in a local clone',
  { skip: process.platform === 'win32' },
  (t) => {
    const repo = mkdtempSync(join(tmpdir(), 'ac-release-hooks-'))
    t.after(() => rmSync(repo, { recursive: true, force: true }))
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim()
    git('-c', 'init.templateDir=', 'init', '--quiet')
    const configPath = join(repo, '.git/config')
    const before = readFileSync(configPath, 'utf8')
    const script = fileURLToPath(new URL('setup-hooks.sh', import.meta.url))
    execFileSync('sh', [script], { cwd: repo, env: { ...env, CI: 'true' } })
    assert.equal(readFileSync(configPath, 'utf8'), before)
    execFileSync('sh', [script], { cwd: repo, env: { ...env, CI: '' } })
    assert.equal(git('config', '--local', '--get', 'core.hooksPath'), '.github/.githooks')
  }
)
