import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Runs the Handbook retrieval set through the current knowledge search on a disposable Postgres.
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TEST = 'evals/test/handbook-retrieval-baseline.test.ts'

function usage(message) {
  console.error(
    `${message ? `${message}\n\n` : ''}Usage: node evals/run-handbook-retrieval.mjs [--image <postgres image>]\n` +
      'Set AGENTCONNECT_EVAL_DATABASE_URL to use a migrated, disposable database instead of starting one with Docker.'
  )
  process.exit(message ? 64 : 0)
}

let image = 'postgres:16-alpine'
const argv = process.argv.slice(2)
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]
  if (arg === '--') continue
  else if (arg === '--help') usage()
  else if (arg === '--image') image = String(argv[(index += 1)] ?? '')
  else usage(`unknown argument: ${arg}`)
}
if (!image) usage('--image needs a value')

const run = (command, args, env = process.env, stdio = 'inherit') =>
  spawnSync(command, args, { cwd: repositoryRoot, env, stdio, encoding: 'utf8' })
const fail = (message) => {
  console.error(`eval:handbook-retrieval: ${message}`)
  process.exitCode = 1
}

let container
let databaseUrl = process.env.AGENTCONNECT_EVAL_DATABASE_URL?.trim()
try {
  if (!databaseUrl) {
    const password = randomBytes(18).toString('hex')
    const started = run(
      'docker',
      [
        'run',
        '--detach',
        '--rm',
        '--env',
        `POSTGRES_PASSWORD=${password}`,
        '--env',
        'POSTGRES_DB=handbook_eval',
        '--publish',
        '127.0.0.1::5432',
        image
      ],
      process.env,
      ['ignore', 'pipe', 'inherit']
    )
    if (started.status !== 0) throw new Error('Docker could not start Postgres; is Docker running?')
    container = started.stdout.trim()
    const port = run('docker', ['port', container, '5432/tcp'], process.env, ['ignore', 'pipe', 'inherit'])
      .stdout.trim()
      .split(':')
      .pop()
    // The image restarts the server once during initialization, so ask over TCP, which only the final server answers.
    let ready = false
    for (let attempt = 0; attempt < 60 && !ready; attempt += 1) {
      ready =
        run(
          'docker',
          ['exec', container, 'pg_isready', '--host', '127.0.0.1', '--username', 'postgres'],
          process.env,
          'ignore'
        ).status === 0
      if (!ready) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
    }
    if (!ready || !port) throw new Error('Postgres did not become ready')
    databaseUrl = `postgresql://postgres:${password}@127.0.0.1:${port}/handbook_eval?schema=public`
    const control = ['--filter', '@agentconnect.md/control-plane']
    if (run('pnpm', [...control, 'prisma:generate']).status !== 0) throw new Error('prisma generate failed')
    const migrated = run('pnpm', [...control, 'exec', 'prisma', 'migrate', 'deploy'], {
      ...process.env,
      DATABASE_URL: databaseUrl
    })
    if (migrated.status !== 0) throw new Error('prisma migrate deploy failed')
  }
  const status = run('pnpm', ['exec', 'vitest', 'run', TEST], {
    ...process.env,
    AGENTCONNECT_EVAL_DATABASE_URL: databaseUrl
  }).status
  if (status !== 0) fail('the run failed; no baseline was measured')
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
} finally {
  if (container) run('docker', ['rm', '--force', container], process.env, 'ignore')
}
