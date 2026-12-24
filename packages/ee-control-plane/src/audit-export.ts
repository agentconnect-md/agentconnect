import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { connectControlPlaneDatabase, systemClock } from '@agentconnect.md/control-plane/extension-api'
import { checkpoint, exportBatch } from './audit.js'
import { cloudGrants } from './cloud.js'
import { LicenseClient } from './client.js'
import { loadAuthority, readIdentity } from './license.js'

function resume(file: string, orgId: string) {
  try {
    const position = checkpoint.parse(JSON.parse(readFileSync(file, 'utf8')))
    if (position.orgId !== orgId) throw new Error('Checkpoint belongs to another organization')
    return position
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    return { orgId, tx: 0n, id: 0n }
  }
}

async function main() {
  const {
    values: { org, checkpoint: file, follow }
  } = parseArgs({ options: { org: { type: 'string' }, checkpoint: { type: 'string' }, follow: { type: 'boolean' } } })
  const {
    AUDIT_DATABASE_URL: url,
    EE_EDITION_MODE: mode = 'self-hosted',
    EE_LICENSE_IDENTITY_FILE: identity
  } = process.env
  if (!org || !file || !url || process.env.EE_LICENSE_ACTIVATION_KEY_FILE) throw new Error()
  if (mode === 'cloud' && identity) throw new Error()
  if (mode !== 'cloud' && (mode !== 'self-hosted' || !identity)) throw new Error()
  let cursor = resume(file, org)
  const prisma = await connectControlPlaneDatabase(url)
  try {
    const ctx = { prisma, clock: systemClock }
    const client = identity ? new LicenseClient(ctx, readIdentity(identity), loadAuthority()) : null
    const grants = client ? null : cloudGrants(ctx)
    let warnedAt = 0
    for (;;) {
      const allowed = client
        ? (await client.capabilities()).auditLog
        : (await grants!.features(org))?.includes('auditLog')
      if (!allowed) throw new Error('Audit access unavailable')
      const { items, next, more } = await exportBatch(prisma, cursor)
      if (items.length && next) {
        const lines = items.map((item) => JSON.stringify(item) + '\n').join('')
        // A crash after stdout accepts the batch can repeat it. It must never skip the batch.
        await new Promise<void>((resolve, reject) =>
          process.stdout.write(lines, (err) => (err ? reject(err) : resolve()))
        )
        const pending = file + '.' + randomUUID()
        writeFileSync(pending, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600, flush: true })
        renameSync(pending, file)
        cursor = checkpoint.parse(next)
      }
      if (more) {
        if (Date.now() - warnedAt > 60000) {
          console.warn('Audit export backlog exceeds a batch')
          warnedAt = Date.now()
        }
        continue
      }
      if (!follow) return
      await sleep(10000)
    }
  } finally {
    await prisma.$disconnect()
  }
}

// A closed pipe rejects the pending write. Leave the checkpoint at the last completed batch.
process.stdout.on('error', () => {
  process.exitCode = 1
})
main().catch(() => {
  console.error('Audit export failed. Check the organization, license, read-only database, checkpoint and output.')
  process.exitCode = 1
})
