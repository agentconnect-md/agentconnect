// Device registration and the badge for the routes (mobile-push.md §4), and the deployment's push configuration (§7.1).
import { createHmac } from 'node:crypto'
import type { Clock } from '../domain/clock.js'
import { OrgId } from '../domain/ids.js'
import type { SecretCipher } from '../secrets/cipher.js'
import { orgScope } from '../secrets/scope.js'
import type { PgPushRepo, PushDeviceRecord } from '../persistence/repositories/push.repo.js'
import { pushEvents, type PushEvents, type PushEventsInput, type PushPlatform, type PushProvider } from './model.js'
import { attentionFor, type Attention, type PushAgent } from './recipients.js'
import type { PushTransport } from './transport.js'
import { checkFcmServiceAccount } from './fcm-credential.js'
import { FcmTransport } from './fcm-transport.js'

export type PushMode = 'off' | 'direct'

export interface PushConfig {
  mode: PushMode
  graceMs: number
  fcm?: { projectId: string; appIds: string[]; serviceAccount: string }
}

/** The deployment's push settings from the projected environment; throws on a partial or unreadable FCM set. */
export function resolvePushConfig(env: {
  PUSH_MODE: PushMode
  PUSH_GRACE_MS: number
  PUSH_FCM_PROJECT_ID?: string | undefined
  PUSH_FCM_APP_IDS?: string | undefined
  PUSH_FCM_SERVICE_ACCOUNT?: string | undefined
}): PushConfig {
  const fcmKeys = [env.PUSH_FCM_PROJECT_ID, env.PUSH_FCM_APP_IDS, env.PUSH_FCM_SERVICE_ACCOUNT]
  const set = fcmKeys.filter((value) => value !== undefined && value !== '').length
  if (set > 0 && set < 3) {
    throw new Error(
      'push FCM config is partial: set PUSH_FCM_PROJECT_ID, PUSH_FCM_APP_IDS and PUSH_FCM_SERVICE_ACCOUNT together'
    )
  }
  const fcm =
    set === 3
      ? {
          projectId: env.PUSH_FCM_PROJECT_ID!,
          appIds: env
            .PUSH_FCM_APP_IDS!.split(',')
            .map((id) => id.trim())
            .filter(Boolean),
          serviceAccount: env.PUSH_FCM_SERVICE_ACCOUNT!
        }
      : undefined
  return { mode: env.PUSH_MODE, graceMs: env.PUSH_GRACE_MS, ...(fcm ? { fcm } : {}) }
}

/** The transports `direct` sends through; APNs is not built yet, so an `apns` registration answers `not_configured`. */
export function buildPushTransports(
  config: PushConfig,
  clock: Clock,
  fetchImpl?: typeof fetch
): Map<PushProvider, PushTransport> {
  const transports = new Map<PushProvider, PushTransport>()
  if (config.mode !== 'direct') return transports
  if (config.fcm) {
    const checked = checkFcmServiceAccount(config.fcm.serviceAccount, config.fcm.projectId)
    if (checked.status !== 'ok') throw new Error(`push FCM service account: ${checked.message}`)
    transports.set(
      'fcm',
      new FcmTransport({
        key: checked.key,
        appIds: config.fcm.appIds,
        clock,
        ...(fetchImpl ? { fetch: fetchImpl } : {})
      })
    )
  }
  return transports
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
      /** Keys the token digest; the deployment's API key pepper. */
      digestKey: string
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
      tokenDigest: createHmac('sha256', this.deps.digestKey).update(body.token, 'utf8').digest('hex'),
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
