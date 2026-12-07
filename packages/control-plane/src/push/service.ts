// Device registration and the badge for the routes (mobile-push.md §4), and the deployment's push configuration (§7.1).
import type { Clock } from '../domain/clock.js'
import { OrgId } from '../domain/ids.js'
import type { SecretCipher } from '../secrets/cipher.js'
import { orgScope } from '../secrets/scope.js'
import type { PgPushRepo, PushDeviceRecord } from '../persistence/repositories/push.repo.js'
import type { PushProviderBootStatus } from '../persistence/repositories/push-status.repo.js'
import { pushEvents, type PushEvents, type PushEventsInput, type PushPlatform, type PushProvider } from './model.js'
import { attentionFor, type Attention, type PushAgent } from './recipients.js'
import type { PushTransport } from './transport.js'
import { checkFcmServiceAccount } from './fcm-credential.js'
import { FcmTransport } from './fcm-transport.js'
import { checkApnsKey } from './apns-credential.js'
import { ApnsTransport } from './apns-transport.js'

export type PushMode = 'off' | 'direct'

export interface PushConfig {
  mode: PushMode
  graceMs: number
  fcm?: { projectId: string; appIds: string[]; serviceAccount: string }
  apns?: { teamId: string; keyId: string; topics: string[]; privateKey: string }
  /** Providers left off because their variables are only partly set. */
  errors: string[]
  /** The same providers by name, for the Setup status (§7.3). */
  partial: Array<{ provider: PushProvider; message: string }>
}

/** The deployment's push settings from the projected environment; a partial provider set leaves that provider off. */
export function resolvePushConfig(env: {
  PUSH_MODE: PushMode
  PUSH_GRACE_MS: number
  PUSH_FCM_PROJECT_ID?: string | undefined
  PUSH_FCM_APP_IDS?: string | undefined
  PUSH_FCM_SERVICE_ACCOUNT?: string | undefined
  PUSH_APNS_TEAM_ID?: string | undefined
  PUSH_APNS_KEY_ID?: string | undefined
  PUSH_APNS_TOPICS?: string | undefined
  PUSH_APNS_PRIVATE_KEY?: string | undefined
}): PushConfig {
  const errors: string[] = []
  const partial: PushConfig['partial'] = []
  const fcm = complete(
    errors,
    partial,
    'fcm',
    {
      PUSH_FCM_PROJECT_ID: env.PUSH_FCM_PROJECT_ID,
      PUSH_FCM_APP_IDS: env.PUSH_FCM_APP_IDS,
      PUSH_FCM_SERVICE_ACCOUNT: env.PUSH_FCM_SERVICE_ACCOUNT
    },
    (v) => ({
      projectId: v.PUSH_FCM_PROJECT_ID!,
      appIds: list(v.PUSH_FCM_APP_IDS!),
      serviceAccount: v.PUSH_FCM_SERVICE_ACCOUNT!
    })
  )
  const apns = complete(
    errors,
    partial,
    'apns',
    {
      PUSH_APNS_TEAM_ID: env.PUSH_APNS_TEAM_ID,
      PUSH_APNS_KEY_ID: env.PUSH_APNS_KEY_ID,
      PUSH_APNS_TOPICS: env.PUSH_APNS_TOPICS,
      PUSH_APNS_PRIVATE_KEY: env.PUSH_APNS_PRIVATE_KEY
    },
    (v) => ({
      teamId: v.PUSH_APNS_TEAM_ID!,
      keyId: v.PUSH_APNS_KEY_ID!,
      topics: list(v.PUSH_APNS_TOPICS!),
      privateKey: v.PUSH_APNS_PRIVATE_KEY!
    })
  )
  return {
    mode: env.PUSH_MODE,
    graceMs: env.PUSH_GRACE_MS,
    ...(fcm ? { fcm } : {}),
    ...(apns ? { apns } : {}),
    errors,
    partial
  }
}

const PROVIDER_LABEL: Record<PushProvider, string> = { fcm: 'FCM', apns: 'APNs' }

/** All of a provider's variables or none; a partial set is recorded in `errors` and `partial` and leaves the provider off. */
function complete<K extends string, T>(
  errors: string[],
  partial: PushConfig['partial'],
  provider: PushProvider,
  values: Record<K, string | undefined>,
  build: (values: Record<K, string | undefined>) => T
): T | undefined {
  const names = Object.keys(values) as K[]
  const set = names.filter((name) => values[name] !== undefined && values[name] !== '').length
  if (set === 0) return undefined
  if (set < names.length) {
    const message = `push ${PROVIDER_LABEL[provider]} config is partial: set ${names.join(', ')} together`
    errors.push(message)
    partial.push({ provider, message })
    return undefined
  }
  return build(values)
}

function list(value: string): string[] {
  return value
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
}

/** The transports `direct` sends through; a provider whose credential is unusable stays off without taking the other down. */
export function buildPushTransports(
  config: PushConfig,
  clock: Clock,
  fetchImpl?: typeof fetch
): { transports: Map<PushProvider, PushTransport>; errors: Error[]; status: PushProviderBootStatus[] } {
  const transports = new Map<PushProvider, PushTransport>()
  if (config.mode !== 'direct') return { transports, errors: [], status: [] }
  const errors = config.errors.map((message) => new Error(message))
  const status: PushProviderBootStatus[] = config.partial.map((p) => ({
    provider: p.provider,
    state: 'unusable',
    detail: p.message
  }))
  if (config.fcm) {
    const checked = checkFcmServiceAccount(config.fcm.serviceAccount, config.fcm.projectId)
    if (checked.status !== 'ok') {
      errors.push(new Error(`push FCM service account: ${checked.message}`))
      status.push({ provider: 'fcm', state: 'unusable', detail: checked.message })
    } else {
      const fcm = new FcmTransport({
        key: checked.key,
        appIds: config.fcm.appIds,
        clock,
        ...(fetchImpl ? { fetch: fetchImpl } : {})
      })
      transports.set('fcm', fcm)
      status.push({ provider: 'fcm', state: 'ready' })
    }
  }
  if (config.apns) {
    const checked = checkApnsKey(config.apns.privateKey, config.apns.teamId, config.apns.keyId)
    if (checked.status !== 'ok') {
      errors.push(new Error(`push APNs key: ${checked.message}`))
      status.push({ provider: 'apns', state: 'unusable', detail: checked.message })
    } else {
      transports.set('apns', new ApnsTransport({ key: checked.key, topics: config.apns.topics, clock }))
      status.push({ provider: 'apns', state: 'ready' })
    }
  }
  return { transports, errors, status }
}

export interface PushRegistration {
  provider: PushProvider
  platform: PushPlatform
  appId: string
  apnsEnvironment?: 'sandbox' | 'production'
  token: string
  appVersion?: string
  events?: PushEventsInput
}

export interface PushRegistrationResult {
  installationId: string
  delivery: 'on' | 'off'
  reason?: 'not_configured' | 'unsupported_app'
  events: PushEvents
}

export interface PushDeviceView {
  installationId: string
  provider: PushProvider
  platform: PushPlatform
  appId: string
  appVersion: string | null
  events: PushEvents
  lastSeenAt: string
  createdAt: string
}

export interface PushCaller {
  orgId: string
  userId: string
  apiKeyId?: string
}

export class PushService {
  constructor(
    private readonly deps: {
      mode: PushMode
      transports: ReadonlyMap<PushProvider, PushTransport>
      repo: PgPushRepo
      cipher: SecretCipher
      clock: Clock
      agents: { getUnscoped(id: never): Promise<PushAgent | null> }
    }
  ) {}

  /** Idempotent upsert; `off` removes any stored row, so a device is kept only while push can reach it (§4.1). */
  async register(caller: PushCaller, installationId: string, body: PushRegistration): Promise<PushRegistrationResult> {
    const transport = this.deps.mode === 'direct' ? this.deps.transports.get(body.provider) : undefined
    const off = async (reason: 'not_configured' | 'unsupported_app'): Promise<PushRegistrationResult> => {
      await this.deps.repo.deleteDevice(caller.orgId, caller.userId, installationId)
      return { installationId, delivery: 'off', reason, events: pushEvents(body.events ?? {}) }
    }
    if (!transport) return off('not_configured')
    if (!transport.accepts(body.appId)) return off('unsupported_app')
    const device = await this.deps.repo.upsertDevice({
      orgId: caller.orgId,
      userId: caller.userId,
      installationId,
      ...(caller.apiKeyId ? { apiKeyId: caller.apiKeyId } : {}),
      provider: body.provider,
      platform: body.platform,
      appId: body.appId,
      apnsEnvironment: body.provider === 'apns' ? (body.apnsEnvironment ?? null) : null,
      sealedToken: await this.deps.cipher.seal(body.token, orgScope(OrgId(caller.orgId))),
      ...(body.events ? { events: body.events } : {}),
      appVersion: body.appVersion ?? null,
      now: new Date(this.deps.clock.now())
    })
    return { installationId, delivery: 'on', events: device.events }
  }

  unregister(caller: PushCaller, installationId: string): Promise<boolean> {
    return this.deps.repo.deleteDevice(caller.orgId, caller.userId, installationId)
  }

  async list(caller: PushCaller): Promise<PushDeviceView[]> {
    return (await this.deps.repo.listDevices(caller.orgId, caller.userId)).map(toView)
  }

  async attention(caller: PushCaller): Promise<Attention> {
    const counts = await attentionFor(
      { repo: this.deps.repo, agent: (id) => this.deps.agents.getUnscoped(id as never) },
      caller.orgId,
      [caller.userId],
      new Date(this.deps.clock.now())
    )
    return counts.get(caller.userId) ?? { unreadMyChats: 0, pendingApprovals: 0, pendingConfirmations: 0, badge: 0 }
  }
}

function toView(device: PushDeviceRecord): PushDeviceView {
  return {
    installationId: device.installationId,
    provider: device.provider,
    platform: device.platform,
    appId: device.appId,
    appVersion: device.appVersion,
    events: device.events,
    lastSeenAt: device.lastSeenAt.toISOString(),
    createdAt: device.createdAt.toISOString()
  }
}
