// Process bootstrap for the three roles: config, the database, listen, and a clean stop on SIGTERM.
import { buildApp, type BuildAppDeps } from './app.js'
import { loadConfig, type Role } from './config/env.js'
import { readSigningKeySecret } from './idp/key-source.js'
import { pemSigner } from './idp/signer.js'
import { selfSignedCertificate } from './idp/tls.js'
import { createPrisma, type PrismaClient } from './persistence/prisma.js'

/** How often an IdP replica records its serving key, and how long a record counts as live. */
export const SPKI_REFRESH_MS = 60_000

async function recordSpki(prisma: PrismaClient, spki: string): Promise<void> {
  await prisma.idpTlsKey.upsert({ where: { spki }, create: { spki }, update: { seenAt: new Date() } })
}

export async function startRole(role: Exclude<Role, 'cli'>): Promise<void> {
  const config = loadConfig(role)
  const prisma = createPrisma(config.DATABASE_URL!)
  const timers: NodeJS.Timeout[] = []
  const deps: BuildAppDeps = { config, prisma, logger: true }
  if (role === 'idp') {
    const key = await readSigningKeySecret(config.MEETING_IDP_KEY_SECRET!)
    deps.signer = pemSigner(key.keyPem, key.certificatePem)
    const serving = selfSignedCertificate(new URL(config.MEETING_IDP_URL!).hostname)
    deps.https = { key: serving.keyPem, cert: serving.certPem }
    await recordSpki(prisma, serving.spki)
    timers.push(setInterval(() => void recordSpki(prisma, serving.spki).catch(() => undefined), SPKI_REFRESH_MS))
  }
  const app = await buildApp(deps)
  await app.http.listen({ host: config.HOST, port: config.PORT })
  let stopping = false
  const stop = async (): Promise<void> => {
    if (stopping) return
    stopping = true
    for (const timer of timers) clearInterval(timer)
    await app.shutdown()
    await prisma.$disconnect()
    process.exit(0)
  }
  process.on('SIGTERM', () => void stop())
  process.on('SIGINT', () => void stop())
}
