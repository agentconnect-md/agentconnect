// The service's command line (google-meeting-service.md §4.5): the two processes and the operator's account commands.
import { Command, InvalidArgumentError } from 'commander'
import { Accounts, AccountError } from './accounts/accounts.js'
import { systemClock } from './clock.js'
import { ConfigError, loadConfig } from './config/env.js'
import { createPrisma, type PrismaClient } from './persistence/prisma.js'
import { randomUUID } from 'node:crypto'
import { Writable } from 'node:stream'
import { createObjectStore } from './files/object-store.js'
import { Meetings } from './meetings/meetings.js'
import { readUsage } from './meetings/usage.js'
import { pgNotifier } from './runner/notifier.js'

type Out = (line: string) => void

async function withDb<T>(fn: (prisma: PrismaClient) => Promise<T>): Promise<T> {
  const config = loadConfig('cli')
  const prisma = createPrisma(config.DATABASE_URL!)
  try {
    return await fn(prisma)
  } finally {
    await prisma.$disconnect()
  }
}

const instant = (value: string): Date => {
  const at = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/.test(value) ? new Date(value) : new Date(NaN)
  if (Number.isNaN(at.getTime())) throw new InvalidArgumentError('expected a date such as 2026-12-01 or an ISO time')
  return at
}

const uuid = (value: string): string => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
    throw new InvalidArgumentError('expected an agent id (a UUID)')
  return value
}

const positiveInt = (value: string): number => {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError('expected a positive integer')
  return n
}

export function buildCli(out: Out = (line) => console.log(line)): Command {
  const program = new Command('agentconnect-meeting-service').description('AgentConnect meeting service')
  program.exitOverride()

  for (const role of ['api', 'idp'] as const) {
    program
      .command(role)
      .description(`run the ${role} process`)
      .action(async () => {
        const { startRole } = await import('./start.js')
        await startRole(role)
      })
  }

  const accounts = program.command('accounts').description('manage the bot accounts')
  accounts
    .command('add <email>')
    .description('add a bot account; put it in the bot unit in Google first')
    .option('--display-name <name>', 'its name in Google')
    .option('--max-meetings <n>', 'meetings it may be in at once', positiveInt)
    .action(async (email: string, opts: { displayName?: string; maxMeetings?: number }) => {
      const row = await withDb((db) => new Accounts(db, systemClock).add({ email, ...opts }))
      out(`added ${row.email}`)
    })
  accounts
    .command('disable <email>')
    .description('take an account out of placement; its live meetings run on')
    .action(async (email: string) => {
      const row = await withDb((db) => new Accounts(db, systemClock).disable(email))
      out(`disabled ${row.email}`)
    })
  accounts
    .command('enable <email>')
    .description('mark an account healthy again, after its challenge was cleared in Google')
    .action(async (email: string) => {
      const row = await withDb((db) => new Accounts(db, systemClock).markHealthy(email))
      out(`healthy ${row.email}`)
    })
  accounts
    .command('list')
    .description('list the accounts with their state and live meetings')
    .action(async () => {
      const rows = await withDb((db) => new Accounts(db, systemClock).list())
      if (rows.length === 0) out('no accounts')
      for (const row of rows) {
        const reason = row.unhealthyReason ? ` (${row.unhealthyReason})` : ''
        out(`${row.email}\t${row.state}${reason}\tlive ${row.liveMeetings}/${row.maxMeetings ?? 'default'}`)
      }
    })
  const meetings = program.command('meetings').description('operate meetings')
  const withMeetings = <T>(fn: (m: Meetings, db: PrismaClient) => Promise<T>): Promise<T> =>
    withDb(async (db) => {
      const config = loadConfig('cli')
      const notifier = pgNotifier(config.DATABASE_URL!)
      const m = new Meetings(
        db,
        systemClock,
        {
          accountMaxMeetings: config.MEETING_ACCOUNT_MAX_MEETINGS,
          rejoinMax: config.MEETING_REJOIN_MAX,
          unreachableSec: config.MEETING_RUNNER_UNREACHABLE_SEC,
          retentionDays: config.MEETING_RETENTION_DAYS,
          ...(config.MEETING_RUNNER_IMAGE ? { runnerImage: config.MEETING_RUNNER_IMAGE } : {})
        },
        (podId, slot) => notifier.publish({ podId, slot })
      )
      try {
        return await fn(m, db)
      } finally {
        await notifier.close()
      }
    })
  meetings
    .command('join <url>')
    .description(
      'send a bot to a meeting without an agent, for the milestone 1 experiment; no event reaches any session'
    )
    .option('--name <agent>', 'the agent name its chat line gives', 'Operator')
    .action(async (url: string, opts: { name: string }) => {
      const answer = await withMeetings((m) =>
        m.join({
          orgId: 'operator',
          agentId: '00000000-0000-4000-8000-000000000000',
          sessionId: `operator:${randomUUID()}`,
          requesterUserId: 'operator',
          agentName: opts.name,
          routeTicket: '',
          url
        })
      )
      if (!answer.ok) throw new AccountError(`not joined: ${answer.code}`)
      out(`${answer.meeting.id}\t${answer.meeting.state}`)
    })
  meetings
    .command('end <meetingId>')
    .description('make a bot leave a meeting')
    .action(async (meetingId: string) => {
      const meeting = await withMeetings((m) => m.leave(meetingId, 'operator_ended'))
      if (!meeting) throw new AccountError(`no meeting ${meetingId}`)
      out(`${meeting.id}\tleaving`)
    })
  meetings
    .command('get <meetingId>')
    .description('print a meeting, its attempts, participants and files as JSON')
    .action(async (meetingId: string) => {
      const row = await withDb((db) =>
        db.meeting.findUnique({
          where: { id: meetingId },
          include: {
            attempts: { orderBy: { part: 'asc' }, include: { account: { select: { email: true } } } },
            participants: true,
            files: true,
            history: { orderBy: { at: 'asc' } }
          }
        })
      )
      if (!row) throw new AccountError(`no meeting ${meetingId}`)
      out(JSON.stringify(row, (_k, v: unknown) => (typeof v === 'bigint' ? Number(v) : v), 2))
    })
  meetings
    .command('download <meetingId>')
    .description('write a recorded audio part to stdout')
    .option('--part <n>', 'the part', positiveInt, 1)
    .action(async (meetingId: string, opts: { part: number }) => {
      const config = loadConfig('cli')
      const file = await withDb((db) =>
        db.recordingFile.findUnique({
          where: { meetingId_kind_part_seq: { meetingId, kind: 'audio', part: opts.part, seq: 0 } }
        })
      )
      if (!file || !['ready', 'partial'].includes(file.state))
        throw new AccountError('no finished recording for that part')
      if (!config.MEETING_S3_ENDPOINT || !config.MEETING_S3_BUCKET || !config.MEETING_S3_CREDENTIALS_FILE)
        throw new AccountError('the object store is not configured here')
      const store = createObjectStore({
        endpoint: config.MEETING_S3_ENDPOINT,
        bucket: config.MEETING_S3_BUCKET,
        region: config.MEETING_S3_REGION,
        prefix: config.MEETING_S3_PREFIX,
        credentialsFile: config.MEETING_S3_CREDENTIALS_FILE
      })
      const res = await store.get(file.objectKey)
      await res.body!.pipeTo(Writable.toWeb(process.stdout))
    })
  program
    .command('usage')
    .description('print the meter (meeting_usage) as JSON: rows by when their meeting ended, and their totals')
    .option('--org <orgId>', 'one organization')
    .option('--agent <agentId>', 'one agent', uuid)
    .option('--since <date>', 'meetings that ended at or after this (UTC for a bare date)', instant)
    .option('--until <date>', 'meetings that ended before this (UTC for a bare date)', instant)
    .option('--live', 'also meetings still in progress')
    .action(async (opts: { org?: string; agent?: string; since?: Date; until?: Date; live?: boolean }) => {
      const report = await withDb((db) =>
        readUsage(db, {
          ...(opts.org ? { orgId: opts.org } : {}),
          ...(opts.agent ? { agentId: opts.agent } : {}),
          ...(opts.since ? { since: opts.since } : {}),
          ...(opts.until ? { until: opts.until } : {}),
          ...(opts.live ? { live: true } : {})
        })
      )
      out(JSON.stringify(report, null, 2))
    })
  return program
}

/** Runs the command line; a usage, configuration or account error exits 1 with its message only. */
export async function runCli(argv: readonly string[]): Promise<void> {
  try {
    await buildCli().parseAsync([...argv], { from: 'user' })
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === 'commander.helpDisplayed' || code === 'commander.version') return
    if (error instanceof ConfigError || error instanceof AccountError) console.error(error.message)
    else if (!code?.startsWith('commander.')) console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
