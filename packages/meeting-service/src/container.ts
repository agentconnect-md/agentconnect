// Manual dependency injection: the one place that knows the concrete classes, so production and tests build one graph.
import { Accounts } from './accounts/accounts.js'
import type { Clock } from './clock.js'
import type { MeetingServiceConfig } from './config/env.js'
import type { PrismaClient } from './persistence/prisma.js'

export interface Container {
  config: MeetingServiceConfig
  prisma: PrismaClient
  clock: Clock
  accounts: Accounts
}

export function buildContainer(deps: { config: MeetingServiceConfig; prisma: PrismaClient; clock: Clock }): Container {
  return { ...deps, accounts: new Accounts(deps.prisma, deps.clock) }
}
