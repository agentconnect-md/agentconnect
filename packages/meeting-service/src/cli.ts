// The service's command line (google-meeting-service.md §4.5): the three processes and the operator's account commands.
import { Command, InvalidArgumentError } from 'commander'
import { Accounts, AccountError } from './accounts/accounts.js'
import { systemClock } from './clock.js'
import { ConfigError, loadConfig } from './config/env.js'
import { createPrisma, type PrismaClient } from './persistence/prisma.js'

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

const positiveInt = (value: string): number => {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError('expected a positive integer')
  return n
}

export function buildCli(out: Out = (line) => console.log(line)): Command {
  const program = new Command('agentconnect-meeting-service').description('AgentConnect meeting service')
  program.exitOverride()

  for (const role of ['api', 'scheduler', 'idp'] as const) {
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
