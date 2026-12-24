import { connectControlPlaneDatabase, systemClock } from '@agentconnect.md/control-plane/extension-api'
import { LicenseClient } from './client.js'
import { loadAuthority, readIdentity, Refusal } from './license.js'

// The Setup process has its own connection pool and never starts a background worker.
export async function openLicense(databaseUrl: string, identityFile: string) {
  const identity = readIdentity(identityFile)
  const server = loadAuthority()
  const prisma = await connectControlPlaneDatabase(databaseUrl)
  const client = (key?: string) =>
    new LicenseClient({ prisma, clock: systemClock }, identity, server, key ? () => key : undefined)
  return {
    async read() {
      const status = await client().status()
      if (
        status.deploymentId !== identity.deploymentId ||
        (status.generation && status.generation !== identity.generation)
      ) {
        throw new Refusal('identity_mismatch')
      }
      return status
    },
    async activate(key: string) {
      await client(key).sync('activate')
    },
    async renew() {
      await client().sync('renew')
    },
    close: () => prisma.$disconnect()
  }
}
