// Process bootstrap for the three roles: config, the database, listen, and a clean stop on SIGTERM.
import { buildApp, type BuildAppDeps } from './app.js'
import { loadConfig, type MeetingServiceConfig, type Role } from './config/env.js'
import { readSigningKeySecret } from './idp/key-source.js'
import { pemSigner } from './idp/signer.js'
import { selfSignedCertificate } from './idp/tls.js'
import { createPrisma, type PrismaClient } from './persistence/prisma.js'
import { K8sHttp, LeaseElector, loadInClusterConfig } from '@agentconnect.md/k8s-client'
import { createObjectStore } from './files/object-store.js'
import { tokenReviewer } from './k8s/token-review.js'
import { API_LISTENER, pgNotifier } from './runner/notifier.js'
import { k8sPoolCluster } from './scheduler/cluster.js'
import {
  EVENTS_INTERVAL_MS,
  FINALIZE_INTERVAL_MS,
  HOUSEKEEPING_INTERVAL_MS,
  SWEEP_INTERVAL_MS,
  type Scheduler
} from './scheduler/scheduler.js'
import { errorName } from './errors.js'
import { KEY_IDLE_MS } from './transcription/live.js'

/** How often an IdP replica records its serving key, and how long a record counts as live. */
export const SPKI_REFRESH_MS = 60_000

async function recordSpki(prisma: PrismaClient, spki: string): Promise<void> {
  await prisma.idpTlsKey.upsert({ where: { spki }, create: { spki }, update: { seenAt: new Date() } })
}

function objectStore(config: MeetingServiceConfig) {
  return createObjectStore({
    endpoint: config.MEETING_S3_ENDPOINT!,
    bucket: config.MEETING_S3_BUCKET!,
    region: config.MEETING_S3_REGION,
    prefix: config.MEETING_S3_PREFIX,
    credentialsFile: config.MEETING_S3_CREDENTIALS_FILE!,
    ...(config.MEETING_S3_TAGGING ? { tagging: config.MEETING_S3_TAGGING } : {})
  })
}

/** Whether a meeting-api replica holds its runner listener, read from the database both share. */
async function apiListening(prisma: PrismaClient): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE application_name = ${API_LISTENER} AND datname = current_database()`
  return Number(rows[0]?.n ?? 0) > 0
}

/** Runs `work` every `ms` while the replica leads; a run never overlaps the one before. */
function every(
  ms: number,
  scheduler: Scheduler,
  work: () => Promise<unknown>,
  log: (error: unknown) => void
): () => void {
  let running = false
  const timer = setInterval(() => {
    if (running || !scheduler.leading) return
    running = true
    work()
      .catch(log)
      .finally(() => {
        running = false
      })
  }, ms)
  return () => clearInterval(timer)
}

export async function startRole(role: Exclude<Role, 'cli'>): Promise<void> {
  const config = loadConfig(role)
  const prisma = createPrisma(config.DATABASE_URL!)
  const timers: NodeJS.Timeout[] = []
  const deps: BuildAppDeps = { config, prisma, logger: true }
  if (role === 'idp') {
    const key = await readSigningKeySecret(config.MEETING_IDP_KEY_SECRET!)
    deps.signer = pemSigner(key.keyPem, key.certificatePem)
    const serving = selfSignedCertificate(new URL(config.MEETING_IDP_URL!).hostname)
    deps.https = { key: serving.keyPem, cert: serving.certPem }
    await recordSpki(prisma, serving.spki)
    timers.push(setInterval(() => void recordSpki(prisma, serving.spki).catch(() => undefined), SPKI_REFRESH_MS))
  }
  if (role === 'api') {
    deps.review = tokenReviewer(new K8sHttp(loadInClusterConfig()), {
      namespace: config.MEETING_SANDBOX_NAMESPACE!,
      serviceAccount: config.MEETING_RUNNER_SERVICE_ACCOUNT
    })
    deps.objectStore = objectStore(config)
    deps.notifier = pgNotifier(config.DATABASE_URL!)
  }
  let k8s: K8sHttp | undefined
  if (role === 'scheduler') {
    k8s = new K8sHttp(loadInClusterConfig())
    deps.cluster = k8sPoolCluster(k8s, config.MEETING_SANDBOX_NAMESPACE!, config.MEETING_WARM_POOL!)
    deps.objectStore = objectStore(config)
    deps.notifier = pgNotifier(config.DATABASE_URL!)
    deps.apiUp = () => apiListening(prisma)
  }
  const app = await buildApp(deps)
  await app.http.listen({ host: config.HOST, port: config.PORT })
  if (app.live) {
    const live = app.live
    timers.push(setInterval(() => void live.releaseIdle().catch(() => undefined), KEY_IDLE_MS / 5))
  }
  const stops: (() => void | Promise<void>)[] = []
  if (app.retention) {
    // A missing or wrong backstop is reported loudly but never stops the service (§10.4).
    void app.retention.checkBucketLifecycle().then((verdict) => {
      if (verdict.ok) app.http.log.info({ event: 'bucket-lifecycle-ok', days: verdict.days })
      else app.http.log[verdict.level]({ event: 'bucket-lifecycle-problem', ...verdict })
    })
  }
  if (app.scheduler && k8s) {
    const scheduler = app.scheduler
    const elector = new LeaseElector(k8s, {
      namespace: config.POD_NAMESPACE!,
      leaseName: 'meeting-scheduler',
      identity: process.env.HOSTNAME ?? `meeting-scheduler-${process.pid}`,
      log: { warn: (message) => app.http.log.warn({ event: 'lease', message }) },
      onStartedLeading: () => {
        app.http.log.info({ event: 'leading' })
        scheduler.startedLeading()
      },
      onStoppedLeading: () => {
        app.http.log.info({ event: 'not-leading' })
        scheduler.stoppedLeading()
      }
    })
    void elector.start()
    const failed = (event: string) => (error: unknown) => app.http.log.error({ event, error: errorName(error) })
    stops.push(every(SWEEP_INTERVAL_MS, scheduler, () => scheduler.sweep(), failed('sweep-failed')))
    stops.push(every(EVENTS_INTERVAL_MS, scheduler, () => scheduler.sendEvents(), failed('events-failed')))
    stops.push(every(FINALIZE_INTERVAL_MS, scheduler, () => scheduler.finalize(), failed('finalize-failed')))
    stops.push(every(HOUSEKEEPING_INTERVAL_MS, scheduler, () => scheduler.housekeep(), failed('housekeeping-failed')))
    stops.push(() => elector.stop())
  }
  let stopping = false
  const stop = async (): Promise<void> => {
    if (stopping) return
    stopping = true
    for (const timer of timers) clearInterval(timer)
    for (const halt of stops) await halt()
    await app.shutdown()
    await prisma.$disconnect()
    process.exit(0)
  }
  process.on('SIGTERM', () => void stop())
  process.on('SIGINT', () => void stop())
}
