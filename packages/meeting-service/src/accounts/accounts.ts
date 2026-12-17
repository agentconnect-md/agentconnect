// Bot accounts (google-meeting-service.md §6): rows the operator manages, never configuration.
import { z } from 'zod'
import type { Clock } from '../clock.js'
import type { BotAccount } from '../generated/prisma/client.js'
import type { Db } from '../persistence/prisma.js'

/** Every bot account carries this name in Google; the agent is named in the chat line instead (§6). */
export const BOT_DISPLAY_NAME = 'AgentConnect Notetaker'

const Email = z.string().trim().toLowerCase().email().max(254)

export class AccountError extends Error {
  override name = 'AccountError'
}

export interface AccountView {
  email: string
  displayName: string
  state: BotAccount['state']
  unhealthyReason: string | null
  maxMeetings: number | null
  liveMeetings: number
  lastSignInAt: Date | null
}

export class Accounts {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock
  ) {}

  /** Adds an account; the bot unit and the SSO profile in Google are the operator's steps (§6.1). */
  async add(input: { email: string; displayName?: string; maxMeetings?: number }): Promise<BotAccount> {
    const email = Email.parse(input.email)
    const domain = email.slice(email.indexOf('@') + 1)
    const existing = await this.db.botAccount.findUnique({ where: { email } })
    if (existing) throw new AccountError(`${email} already exists`)
    return this.db.botAccount.create({
      data: {
        email,
        domain,
        displayName: input.displayName?.trim() || BOT_DISPLAY_NAME,
        ...(input.maxMeetings !== undefined ? { maxMeetings: positive(input.maxMeetings) } : {})
      }
    })
  }

  /** Takes an account out of placement; its live meetings run on. */
  async disable(email: string): Promise<BotAccount> {
    return this.update(email, { state: 'disabled' })
  }

  /** Returns an account to placement, after a challenge was cleared in Google (§6). */
  async markHealthy(email: string): Promise<BotAccount> {
    return this.update(email, { state: 'healthy', unhealthyReason: null, unhealthyAt: null, consecutiveFailures: 0 })
  }

  /** A sign-in failed: the account leaves placement until an operator marks it healthy (§6). */
  async markUnhealthy(id: string, reason: string): Promise<void> {
    await this.db.botAccount.update({
      where: { id },
      data: {
        state: 'unhealthy',
        unhealthyReason: reason.slice(0, 500),
        unhealthyAt: this.clock.now(),
        consecutiveFailures: { increment: 1 }
      }
    })
  }

  async list(): Promise<AccountView[]> {
    const rows = await this.db.botAccount.findMany({
      orderBy: { email: 'asc' },
      include: { _count: { select: { attempts: { where: { state: { notIn: ['ended', 'failed'] } } } } } }
    })
    return rows.map((row) => ({
      email: row.email,
      displayName: row.displayName,
      state: row.state,
      unhealthyReason: row.unhealthyReason,
      maxMeetings: row.maxMeetings,
      liveMeetings: row._count.attempts,
      lastSignInAt: row.lastSignInAt
    }))
  }

  private async update(email: string, data: Parameters<Db['botAccount']['update']>[0]['data']): Promise<BotAccount> {
    const key = Email.parse(email)
    const row = await this.db.botAccount.findUnique({ where: { email: key } })
    if (!row) throw new AccountError(`no account ${key}`)
    return this.db.botAccount.update({ where: { id: row.id }, data })
  }
}

function positive(value: number): number {
  if (!Number.isInteger(value) || value < 1) throw new AccountError('max meetings must be a positive integer')
  return value
}
