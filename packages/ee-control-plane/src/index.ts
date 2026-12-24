import { readFileSync } from 'node:fs'
import {
  connectControlPlaneDatabase,
  startControlPlane,
  systemClock
} from '@agentconnect.md/control-plane/extension-api'
import { deploymentDirectory } from './directory.js'
import { enterpriseRoutes } from './routes.js'
import { cloud } from './cloud.js'
import { background, LicenseClient } from './client.js'
import { loadAuthority, provision, readIdentity, Refusal } from './license.js'

async function main() {
  const [command, path] = process.argv.slice(2)
  const file = process.env.EE_LICENSE_IDENTITY_FILE
  const activation = process.env.EE_LICENSE_ACTIVATION_KEY_FILE
  const mode = process.env.EE_EDITION_MODE ?? 'self-hosted'
  if (mode === 'cloud' && !file && !activation && !command) return startControlPlane({ extension: cloud })
  if (mode !== 'self-hosted') throw new Error('Invalid or conflicting edition configuration')
  if (command === 'init' || command === 'rotate' || command === 'recover') {
    if (!path || (command !== 'init' && !file)) throw new Error('Missing identity path')
    console.log(
      JSON.stringify(provision(path, command === 'init' ? undefined : readIdentity(file!), command === 'recover'))
    )
    return
  }
  if (!file) {
    if (activation || command) throw new Error('Set EE_LICENSE_IDENTITY_FILE first')
    return startControlPlane()
  }
  const identity = readIdentity(file)
  const server = loadAuthority()
  const key = activation ? () => readFileSync(activation, 'utf8').trim() : undefined
  if (!command) {
    return startControlPlane({
      extension: (ctx) => {
        const worker = background(new LicenseClient(ctx, identity, server, key), ctx.clock)
        return {
          ...worker,
          ...enterpriseRoutes(deploymentDirectory(identity, { ...ctx, capabilities: worker.capabilities }))
        }
      }
    })
  }
  if (command !== 'status' && command !== 'sync' && command !== 'deactivate' && command !== 'bind')
    throw new Error('Unknown license command')
  if (!process.env.DATABASE_URL) throw new Error('Missing DATABASE_URL')
  const prisma = await connectControlPlaneDatabase(process.env.DATABASE_URL)
  try {
    const client = new LicenseClient({ prisma, clock: systemClock }, identity, server, key)
    if (command === 'bind') {
      if (!path || !activation) throw new Error('Missing previous deployment ID or activation key')
      await client.bind(path)
    } else if (command !== 'status') await client.sync(command)
    console.log(JSON.stringify(await client.status()))
  } finally {
    await prisma.$disconnect()
  }
}

main().catch((err) => {
  console.error('License client:', err instanceof Refusal ? err.code : 'check command, configuration and database')
  process.exitCode = 1
})
