// The runner of one browser container (google-meeting-service.md §4.2, §5.1): its link, its slot and its health endpoint.
import { readFileSync } from 'node:fs'
import { joinMeeting, type JoinMeetingOptions, type MeetingJoin } from '../join.js'
import { tokenReader, uploadOrigin, type RunnerConfig } from './config.js'
import { startHealth, type HealthServer } from './health.js'
import { RunnerLink, type Dial } from './link.js'
import { sweepLeftovers, systemMedia, type OpenMedia } from './media.js'
import { SlotRunner } from './slot.js'
import { FileUpload, uploadVideo } from './upload.js'

/** No Chrome sandbox: a restricted pod has no user namespaces; a taken-over browser can read this container's pod token (§5.1, §17). */
export const RUNNER_CHROME_ARGS = ['--no-sandbox'] as const

export type Log = (event: string, fields?: Record<string, unknown>) => void

/** One JSON line per event on stdout, with the slot it belongs to. */
export const jsonLog =
  (slot: number): Log =>
  (event, fields = {}) =>
    process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), slot, event, ...fields })}\n`)

/** The meeting package's version, which the image build sets to the release's. */
export function runnerVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version?: unknown
    }
    return typeof pkg.version === 'string' ? pkg.version.slice(0, 64) : 'unknown'
  } catch {
    return 'unknown'
  }
}

export interface RunnerOverrides {
  join?: (options: JoinMeetingOptions) => MeetingJoin
  media?: OpenMedia
  dial?: Dial
  fetch?: typeof fetch
  sweep?: () => void
  version?: string
  log?: Log
  // Called when the service refuses the token; the process exits non-zero.
  onUnauthorized?: () => void
}

export interface Runner {
  readonly link: RunnerLink
  readonly slot: SlotRunner
  readonly health: HealthServer
  // Leaves any call, stores what it can, and closes the link and the endpoint.
  stop(): Promise<void>
}

export async function startRunner(config: RunnerConfig, overrides: RunnerOverrides = {}): Promise<Runner> {
  const log = overrides.log ?? jsonLog(config.slot)
  const token = tokenReader(config.tokenFile)
  const sweep = overrides.sweep ?? (() => sweepLeftovers((line) => log('sweep', { line })))
  // A restarted container keeps its /tmp, so what the last process left goes first.
  sweep()
  let stopping = false
  const health = await startHealth({ port: config.healthPort, healthy: () => !stopping })
  const origin = uploadOrigin(config.url)
  const uploads = (attemptId: string) => ({
    origin,
    attemptId,
    token,
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    log
  })
  const slot = new SlotRunner({
    send: (frame, data) => link.send(frame, data),
    connected: () => link.connected,
    join: overrides.join ?? joinMeeting,
    media: overrides.media ?? systemMedia({ log: (line) => log('audio', { line }) }),
    upload: (attemptId) => new FileUpload(uploads(attemptId)),
    uploadVideo: (attemptId, n, file, part, audio) =>
      uploadVideo({ ...uploads(attemptId), n, file, part, audio: () => audio.settled() }),
    sweep,
    chromeArgs: RUNNER_CHROME_ARGS,
    log
  })
  const version = overrides.version ?? runnerVersion()
  const link: RunnerLink = new RunnerLink({
    url: config.url,
    token,
    heartbeatMs: config.heartbeatMs,
    hello: () => {
      const attempt = slot.attempt()
      return {
        podName: config.podName,
        podIp: config.podIp,
        nodeName: config.nodeName,
        slot: config.slot,
        slots: config.slots,
        version,
        ...(attempt ? { attempt } : {})
      }
    },
    heartbeat: () => slot.heartbeat(),
    onCommand: (command) => slot.handle(command),
    onUnauthorized: () => {
      log('unauthorized')
      overrides.onUnauthorized?.()
    },
    ...(overrides.dial ? { dial: overrides.dial } : {}),
    log
  })
  link.start()
  log('started', { version, slots: config.slots, pod: config.podName })
  return {
    link,
    slot,
    health,
    stop: async () => {
      stopping = true
      await slot.shutdown()
      link.stop()
      await health.close()
    }
  }
}
