// Each push provider's health (mobile-push.md §7.3): written by the Control Plane, read by the Setup Server.
import type { PrismaLike } from '../prisma.js'

export type PushStatusProvider = 'apns' | 'fcm'
export type PushStatusState = 'ready' | 'unusable' | 'refused'

export interface PushProviderStatusRecord {
  provider: PushStatusProvider
  state: PushStatusState
  detail: string | null
  lastSentAt: Date | null
  lastFailureAt: Date | null
  updatedAt: Date
}

export interface PushProviderBootStatus {
  provider: PushStatusProvider
  state: 'ready' | 'unusable'
  detail?: string
}

const MAX_DETAIL = 300
const cutDetail = (detail: string): string =>
  detail.length > MAX_DETAIL ? `${detail.slice(0, MAX_DETAIL - 1)}…` : detail

export class PgPushStatusRepo {
  constructor(private readonly db: PrismaLike) {}

  /** A replica's boot view replaces the rows: providers it did not find are removed, the rest start over from its state. */
  async publishBoot(providers: readonly PushProviderBootStatus[], now: Date): Promise<void> {
    await this.db.pushProviderStatus.deleteMany({
      where: { provider: { notIn: providers.map((p) => p.provider) } }
    })
    for (const p of providers) {
      const row = {
        state: p.state,
        detail: p.detail ? cutDetail(p.detail) : null,
        lastFailureAt: p.state === 'ready' ? null : now,
        updatedAt: now
      }
      await this.db.pushProviderStatus.upsert({
        where: { provider: p.provider },
        create: { provider: p.provider, ...row },
        update: row
      })
    }
  }

  /** The provider refused the credentials on a send. */
  async refused(provider: PushStatusProvider, detail: string, at: Date): Promise<void> {
    await this.db.pushProviderStatus.updateMany({
      where: { provider },
      data: { state: 'refused', detail: cutDetail(detail), lastFailureAt: at, updatedAt: at }
    })
  }

  /** A send went through: the provider is ready again, whatever refusal came before. */
  async sent(provider: PushStatusProvider, at: Date): Promise<void> {
    await this.db.pushProviderStatus.updateMany({
      where: { provider, state: { not: 'unusable' } },
      data: { state: 'ready', detail: null, lastSentAt: at, updatedAt: at }
    })
  }

  async list(): Promise<PushProviderStatusRecord[]> {
    const rows = await this.db.pushProviderStatus.findMany({ orderBy: { provider: 'asc' } })
    return rows.map((row) => ({
      provider: row.provider as PushStatusProvider,
      state: row.state as PushStatusState,
      detail: row.detail,
      lastSentAt: row.lastSentAt,
      lastFailureAt: row.lastFailureAt,
      updatedAt: row.updatedAt
    }))
  }
}
