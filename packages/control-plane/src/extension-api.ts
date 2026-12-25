// Extension commands can open the database without a listener. Keep the driver lazy for server telemetry.
export async function connectControlPlaneDatabase(databaseUrl: string) {
  const { createPrisma } = await import('./persistence/prisma.js')
  return createPrisma(databaseUrl)
}

export { AuditKind } from './generated/prisma/enums.js'
export { Tag } from './http/tags.js'
export type { Prisma as ExtensionPrisma } from './generated/prisma/client.js'
export type { OrgCtx } from './http/org-scope.js'
export type { InteractiveOnly } from './http/plugins/auth.js'

export async function directoryCommands(db: import('./persistence/prisma.js').PrismaLike) {
  const { PgDirectoryMemberRepo } = await import('./persistence/repositories/directory-member.repo.js')
  return new PgDirectoryMemberRepo(db)
}

export { systemClock } from './domain/clock.js'
export { startControlPlane, type StartControlPlaneOptions } from './start.js'
export type {
  ControlPlaneExtension,
  ControlPlaneExtensionContext,
  ControlPlaneExtensionFactory,
  OrgCapabilityState
} from './extension.js'
export type {
  DirectoryMemberCommandResult,
  DirectoryMemberRecord,
  DirectoryMemberRepo,
  DirectoryProvisionInput,
  OrgMemberRole
} from './persistence/ports.js'
