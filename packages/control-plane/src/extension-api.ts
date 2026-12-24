// Extension commands can open the database without a listener. Keep the driver lazy for server telemetry.
export async function connectControlPlaneDatabase(databaseUrl: string) {
  const { createPrisma } = await import('./persistence/prisma.js')
  return createPrisma(databaseUrl)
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
