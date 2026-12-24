import { connectControlPlaneDatabase, systemClock } from '@agentconnect.md/control-plane/extension-api'
import { deploymentDirectory, manage, failure } from './directory.js'
import { LicenseClient } from './client.js'
import { loadAuthority, readIdentity, Refusal } from './license.js'

// The Setup process has its own connection pool and never starts a background worker.
export async function openLicense(databaseUrl: string, identityFile: string) {
  const identity = readIdentity(identityFile)
  const server = loadAuthority()
  const prisma = await connectControlPlaneDatabase(databaseUrl)
  const client = (key?: string) =>
    new LicenseClient({ prisma, clock: systemClock }, identity, server, key ? () => key : undefined)
  const directory = deploymentDirectory(identity, {
    prisma,
    clock: systemClock,
    capabilities: () => client().capabilities()
  })
  return {
    async directory(orgId: string, body?: unknown) {
      try {
        return await manage(directory, orgId, body)
      } catch (err) {
        throw failure(err)
      }
    },
    async read() {
      const status = await client().status()
      if (
        status.deploymentId !== identity.deploymentId ||
        (status.generation && status.generation !== identity.generation)
      ) {
        throw new Refusal('identity_mismatch')
      }
      const existing = await prisma.directoryConnection.findFirst({
        where: { source: 'deployment' },
        select: { id: true }
      })
      return { ...status, directoryConfigured: !!existing }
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
