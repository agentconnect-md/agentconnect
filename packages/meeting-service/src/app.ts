// buildApp: the factory both production and tests call (google-meeting-service.md §4.1).
import Fastify, { type FastifyInstance } from 'fastify'
import { pathOnlyRequestLog } from '@agentconnect.md/observability'
import { systemClock, type Clock } from './clock.js'
import type { MeetingServiceConfig } from './config/env.js'
import { buildContainer, type Container } from './container.js'
import { registerIdpRoutes } from './http/idp-routes.js'
import { Idp } from './idp/idp.js'
import type { SamlSigner } from './idp/signer.js'
import type { PrismaClient } from './persistence/prisma.js'
import { taggingTags, type ObjectStore } from './files/object-store.js'
import { KeptRecordings } from './files/kept.js'
import { Recordings } from './files/recordings.js'
import { registerRunnerRoutes } from './http/runner-routes.js'
import { registerAgentRoutes } from './http/agent-routes.js'
import { fileSecrets, type Secrets } from './auth/secrets.js'
import { MeetingTools } from './mcp/tools.js'
import type { ReviewToken } from './k8s/token-review.js'
import { Meetings } from './meetings/meetings.js'
import { RunnerHub, type AudioSink } from './runner/hub.js'
import { memoryNotifier, type Notifier } from './runner/notifier.js'
import type { PoolCluster } from './scheduler/cluster.js'
import { Retention } from './scheduler/retention.js'
import { Scheduler } from './scheduler/scheduler.js'
import { EventSender } from './events/outbox.js'
import { Finalizer } from './transcription/final.js'
import { LiveTranscriber } from './transcription/live.js'
import { transcriptionFromConfig, type Transcription } from './transcription/setup.js'

export interface BuildAppDeps {
  config: MeetingServiceConfig
  prisma: PrismaClient
  clock?: Clock
  logger?: boolean
  /** The idp role's signer over the key read from its Secret. */
  signer?: SamlSigner
  /** The idp role serves HTTPS with its own certificate. */
  https?: { key: string; cert: string }
  /** The api role's runner token check, object store, cross-replica kicks and live audio sink. */
  review?: ReviewToken
  objectStore?: ObjectStore
  notifier?: Notifier
  /** Replaces the live transcriber built from the configuration. */
  audio?: AudioSink
  /** The api role's session-token and download keys; read from their files when absent. */
  secrets?: Secrets
  /** How long `sendChat` waits for the runner's result. */
  chatResultTimeoutMs?: number
  screenWaitMs?: number
  /** Replaces the transcription built from the configuration; `null` turns it off. */
  transcription?: Transcription | null
  /** The api role's claims and pods for its scheduler, which is built only with them. */
  cluster?: PoolCluster
}

export interface MeetingServiceApp {
  http: FastifyInstance
  container: Container
  meetings: Meetings
  hub?: RunnerHub
  live?: LiveTranscriber
  recordings?: Recordings
  tools?: MeetingTools
  scheduler?: Scheduler
  retention?: Retention
  shutdown(): Promise<void>
}

/** Live audio is dropped where no transcription key is configured. */
const dropAudio: AudioSink = { accept: async () => undefined, missed: async () => undefined }

export async function buildApp(deps: BuildAppDeps): Promise<MeetingServiceApp> {
  const container = buildContainer({ config: deps.config, prisma: deps.prisma, clock: deps.clock ?? systemClock })
  // Request logs and 404 answers carry the path only: a query may hold a SAML request or a download signature (§16).
  const requestLog = pathOnlyRequestLog()
  const options = requestLog.serverOptions({ logger: deps.logger ?? false })
  const http = (deps.https
    ? Fastify({ logger: options.logger, https: deps.https })
    : Fastify(options)) as unknown as FastifyInstance
  http.setNotFoundHandler(requestLog.notFound)
  const log = (event: string, fields: object = {}): void => {
    if (deps.logger) http.log.info({ event, ...fields })
  }
  http.get('/healthz', async () => ({ ok: true }))
  http.get('/readyz', async (_req, reply) => {
    try {
      await deps.prisma.$queryRaw`SELECT 1`
      return { ok: true }
    } catch {
      return reply.code(503).send({ ok: false })
    }
  })
  if (deps.config.role === 'idp') {
    if (!deps.signer) throw new Error('the idp role needs its signer')
    const idp = new Idp(deps.prisma, container.clock, deps.signer, {
      entityId: deps.config.MEETING_IDP_ENTITY_ID!,
      assertionTtlSec: deps.config.MEETING_ASSERTION_TTL_SEC,
      ...(deps.config.MEETING_GOOGLE_SSO_ACS_URL && deps.config.MEETING_GOOGLE_SSO_ENTITY_ID
        ? {
            googleProfile: {
              acsUrl: deps.config.MEETING_GOOGLE_SSO_ACS_URL,
              entityId: deps.config.MEETING_GOOGLE_SSO_ENTITY_ID
            }
          }
        : {})
    })
    registerIdpRoutes(http, idp, log)
  }
  const config = deps.config
  let hub: RunnerHub | undefined
  const notifier = deps.notifier ?? memoryNotifier()
  // Every role that changes an attempt tells the replica holding its runner through the notifier.
  const kick = (podId: string, slot: number): Promise<void> => notifier.publish({ podId, slot })
  const meetings = new Meetings(
    deps.prisma,
    container.clock,
    {
      accountMaxMeetings: config.MEETING_ACCOUNT_MAX_MEETINGS,
      rejoinMax: config.MEETING_REJOIN_MAX,
      unreachableSec: config.MEETING_RUNNER_UNREACHABLE_SEC,
      retentionDays: config.MEETING_RETENTION_DAYS,
      ...(config.MEETING_RUNNER_IMAGE ? { runnerImage: config.MEETING_RUNNER_IMAGE } : {})
    },
    kick
  )
  let recordings: Recordings | undefined
  let tools: MeetingTools | undefined
  let kept: KeptRecordings | undefined
  let live: LiveTranscriber | undefined
  let finalizer: Finalizer | undefined
  // The live and final passes each hold their own credential: a key is never passed between holders (§7.2).
  const transcription = (): Transcription | undefined =>
    deps.transcription === undefined
      ? transcriptionFromConfig(config, container.clock, log)
      : (deps.transcription ?? undefined)
  if (config.role === 'api') {
    if (!deps.review || !deps.objectStore) throw new Error('the api role needs its token review and object store')
    const t = deps.audio ? undefined : transcription()
    if (t)
      live = new LiveTranscriber({
        prisma: deps.prisma,
        clock: container.clock,
        ...t,
        model: config.MEETING_TRANSCRIBE_MODEL,
        mentionMinIntervalSec: config.MEETING_MENTION_MIN_INTERVAL_SEC,
        turnScreen: async (...turn) => hub?.turnScreen(...turn),
        log
      })
    else if (!deps.audio) log('transcription-off', { reason: 'no key configured' })
    hub = new RunnerHub({
      prisma: deps.prisma,
      clock: container.clock,
      config,
      meetings,
      notifier,
      audio: deps.audio ?? live ?? dropAudio,
      log
    })
    await hub.start()
    recordings = new Recordings(deps.prisma, deps.objectStore, container.clock, config.MEETING_S3_KEPT_TAGGING)
    registerRunnerRoutes(http, { hub, recordings, review: deps.review })
    const secrets =
      deps.secrets ??
      fileSecrets({ tokenKeyFile: config.MEETING_TOKEN_KEY_FILE!, downloadKeyFile: config.MEETING_DOWNLOAD_KEY_FILE! })
    kept = new KeptRecordings({
      prisma: deps.prisma,
      store: deps.objectStore,
      clock: container.clock,
      ...(config.MEETING_S3_KEPT_TAGGING ? { keptTagging: config.MEETING_S3_KEPT_TAGGING } : {}),
      ...(config.CP_INTERNAL_URL && config.MEETING_CP_TOKEN_FILE
        ? { controlPlaneUrl: config.CP_INTERNAL_URL, tokenFile: config.MEETING_CP_TOKEN_FILE }
        : {}),
      log
    })
    tools = new MeetingTools({
      kept,
      turnScreen: hub.turnScreen,
      prisma: deps.prisma,
      clock: container.clock,
      meetings,
      secrets,
      kick,
      publicUrl: config.MEETING_PUBLIC_URL!,
      downloadTtlSec: config.MEETING_DOWNLOAD_URL_TTL_SEC,
      unreachableSec: config.MEETING_RUNNER_UNREACHABLE_SEC,
      chat: {
        maxChars: config.MEETING_CHAT_MAX_CHARS,
        minIntervalSec: config.MEETING_CHAT_MIN_INTERVAL_SEC,
        maxPerMeeting: config.MEETING_CHAT_MAX_PER_MEETING
      },
      ...(deps.chatResultTimeoutMs ? { chatResultTimeoutMs: deps.chatResultTimeoutMs } : {}),
      ...(deps.screenWaitMs ? { screenWaitMs: deps.screenWaitMs } : {})
    })
    registerAgentRoutes(http, {
      prisma: deps.prisma,
      clock: container.clock,
      secrets,
      tools,
      store: deps.objectStore,
      publicUrl: config.MEETING_PUBLIC_URL!,
      downloadTtlSec: config.MEETING_DOWNLOAD_URL_TTL_SEC,
      log
    })
  }
  let scheduler: Scheduler | undefined
  let retention: Retention | undefined
  // The api replicas run the scheduler too; only the one holding the Lease drives it (§4.2).
  if (config.role === 'api' && deps.cluster) {
    if (deps.objectStore) {
      retention = new Retention({
        prisma: deps.prisma,
        clock: container.clock,
        store: deps.objectStore,
        options: {
          retentionDays: config.MEETING_RETENTION_DAYS,
          auditRetentionDays: config.MEETING_AUDIT_RETENTION_DAYS,
          prefix: config.MEETING_S3_PREFIX,
          tags: taggingTags(config.MEETING_S3_TAGGING),
          keptTags: taggingTags(config.MEETING_S3_KEPT_TAGGING),
          ...(config.MEETING_S3_KEPT_TAGGING ? { keptTagging: config.MEETING_S3_KEPT_TAGGING } : {})
        },
        log
      })
      const t = transcription()
      finalizer = new Finalizer({
        prisma: deps.prisma,
        clock: container.clock,
        store: deps.objectStore,
        ...(t ? { transcription: { ...t, model: config.MEETING_TRANSCRIBE_MODEL } } : {}),
        ...(config.MEETING_S3_KEPT_TAGGING ? { keptTagging: config.MEETING_S3_KEPT_TAGGING } : {}),
        log
      })
    }
    const events = new EventSender({
      prisma: deps.prisma,
      clock: container.clock,
      controlPlaneUrl: config.CP_INTERNAL_URL!,
      tokenFile: config.MEETING_CP_TOKEN_FILE!,
      maxAgeSec: config.MEETING_OUTBOX_MAX_AGE_SEC,
      log
    })
    scheduler = new Scheduler({
      prisma: deps.prisma,
      clock: container.clock,
      config,
      meetings,
      cluster: deps.cluster,
      ...(recordings ? { recordings } : {}),
      ...(finalizer ? { finalizer } : {}),
      ...(retention ? { retention } : {}),
      ...(kept ? { kept } : {}),
      events,
      log
    })
  }
  await http.ready()
  return {
    http,
    container,
    meetings,
    ...(hub ? { hub } : {}),
    ...(live ? { live } : {}),
    ...(recordings ? { recordings } : {}),
    ...(tools ? { tools } : {}),
    ...(scheduler ? { scheduler } : {}),
    ...(retention ? { retention } : {}),
    async shutdown() {
      // Keys are revoked at stop; one a crash leaves behind expires by itself.
      await live?.stop()
      await finalizer?.stop()
      if (hub) await hub.stop()
      else await notifier.close()
      await http.close()
    }
  }
}

export { loadConfig, type MeetingServiceConfig, type Role } from './config/env.js'
