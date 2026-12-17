#!/usr/bin/env node
// The meeting image's entry point (google-meeting-service.md §4.1): `node dist/runner/main.js`, configured by the environment the chart renders.
import { ConfigError, loadRunnerConfig } from './config.js'
import { jsonLog, runnerVersion, startRunner } from './runner.js'

const USAGE = `Usage: agentconnect-meeting-runner [--version | --help]

Runs one browser slot of a meeting pod. Configured by the environment:
  MEETING_SLOT, MEETING_SLOTS, MEETING_RUNNER_URL, MEETING_RUNNER_TOKEN_FILE,
  POD_NAME, POD_IP, NODE_NAME, MEETING_HEALTH_PORT, MEETING_RUNNER_HEARTBEAT_SEC
`

async function main(argv: string[]): Promise<void> {
  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write(`${runnerVersion()}\n`)
    return
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE)
    return
  }
  if (argv.length > 0) {
    process.stderr.write(USAGE)
    process.exitCode = 2
    return
  }
  let config
  try {
    config = loadRunnerConfig()
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    process.stderr.write(`agentconnect-meeting-runner: ${error.message}\n`)
    process.exitCode = 2
    return
  }
  const log = jsonLog(config.slot)
  const runner = await startRunner(config, {
    log,
    // A token the service refuses will not pass on a redial either; the kubelet restarts the container.
    onUnauthorized: () => void runner.stop().finally(() => process.exit(3))
  })
  let signalled = false
  const stop = (signal: string): void => {
    if (signalled) return
    signalled = true
    log('stopping', { signal })
    void runner.stop().finally(() => process.exit(0))
  }
  process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`agentconnect-meeting-runner: ${error instanceof Error ? error.stack : String(error)}\n`)
  process.exit(1)
})
