// Shared artifact test harness: a real signer over an in-memory bucket, members, sessions and a full publish.
import { createHash, randomUUID } from 'node:crypto'
import type {
  ArtifactGeneralAccess,
  ArtifactInitiator,
  ArtifactManifest,
  ArtifactPublishBeginOk
} from '@agentconnect.md/protocol'
import { SourceCacheObjectError, type SourceCacheObjectHead } from '@agentconnect.md/object-store'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon, seedSessionMeta } from './seed.js'
import { setGeneralAccess } from '../../src/artifacts/general-access.js'
import { createArtifactService, type ArtifactServiceDeps } from '../../src/artifacts/service.js'
import {
  ArtifactShareCodec,
  ArtifactShareService,
  generalAccessFollowsFolderLink,
  generalAccessFollowsLatestLink
} from '../../src/artifacts/shares.js'
import { systemClock } from '../../src/domain/clock.js'
import { FileTransferConfigSchema } from '../../src/file-transfer/config.js'
import { createFileTransfer } from '../../src/file-transfer/transfer.js'
import {
  PgAgentRepo,
  PgArtifactFolderRepo,
  PgArtifactRepo,
  PgArtifactShareRepo,
  PgAuditRepo,
  PgOrgRepo,
  PgSessionRepo,
  PgUserRepo
} from '../../src/persistence/index.js'
import type { AgentRecord, ArtifactRepo, CronRecord, OrgMemberRole } from '../../src/persistence/ports.js'
import { AgentId, OrgId } from '../../src/domain/ids.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import { TEST_API_KEY_PEPPER, TEST_SEALING_CIPHER } from '../fakes/build-http.js'

export const T0 = Date.parse('2026-11-25T10:00:00.000Z')

/** The seeded organization owner, who starts every fixture session and so owns what it publishes without an initiator (D36). */
export const ORG_OWNER = { kind: 'console', userId: DEFAULT_OWNER_ID } as const

export const hex = (text: string) => createHash('sha256').update(text).digest('hex')
export const manifestOf = (...files: Array<[string, string, string?]>): ArtifactManifest => ({
  entry: files[0]![0],
  files: files.map(([path, body, mediaType]) => ({
    path,
    sha256: hex(body),
    bytes: Buffer.byteLength(body),
    mediaType: mediaType ?? 'text/html'
  }))
})

// A real signer over an in-memory bucket: the test "uploads" a signed PUT by recording its signed length and checksum.
export function harness(
  crons: CronRecord[] = [],
  artifacts: ArtifactRepo = new PgArtifactRepo(prisma),
  extra: Partial<ArtifactServiceDeps> = {}
) {
  const objects = new Map<string, SourceCacheObjectHead>()
  // The service's clock, every DELETE and COPY in order, switches that make the bucket refuse them, and a hook run before each copy.
  const clock = { now: T0 }
  const deletes: string[] = []
  const copies: Array<{ from: string; to: string; tagging: string }> = []
  const bucket: { failDeletes: boolean; failCopies: boolean; beforeCopy?: () => Promise<void> } = {
    failDeletes: false,
    failCopies: false
  }
  const transfer = createFileTransfer({
    config: FileTransferConfigSchema.parse({
      version: 1,
      endpoint: 'https://store.internal.example.test',
      publicEndpoint: 'https://store.example.test',
      region: 'us-east-1',
      bucket: 'ac-cache',
      forcePathStyle: true,
      credentials: { source: 'static', dir: '/creds', accessKeyIdKey: 'id', secretAccessKeyKey: 'secret' }
    }),
    credentials: { source: 'static', get: async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' }) },
    objects: {
      head: async (key) => objects.get(key) ?? { exists: false },
      delete: async (key) => {
        if (bucket.failDeletes) throw new Error('bucket unavailable')
        deletes.push(key)
        objects.delete(key)
      },
      createMultipartUpload: async () => 'mp',
      // A server-side copy keeps the bytes, so the copy reports the source's length and checksum.
      copy: async (from, to, tagging) => {
        await bucket.beforeCopy?.()
        if (bucket.failCopies) throw new SourceCacheObjectError(503, 'SlowDown', 'copy')
        const source = objects.get(from)
        if (!source?.exists) throw new SourceCacheObjectError(404, 'NoSuchKey', 'copy')
        copies.push({ from, to, tagging })
        objects.set(to, { ...source })
      }
    },
    enabled: () => true,
    now: () => T0
  })
  // The same pepper as `buildHttpApp`, so a link the agent creates opens through the share read routes.
  const shares = new ArtifactShareService({
    shares: new PgArtifactShareRepo(prisma),
    codec: new ArtifactShareCodec(TEST_API_KEY_PEPPER),
    cipher: TEST_SEALING_CIPHER,
    clock: systemClock,
    webAppUrl: 'https://console.example.test',
    latestLinkChanged: generalAccessFollowsLatestLink(new PgArtifactRepo(prisma)),
    folderLinkChanged: generalAccessFollowsFolderLink(new PgArtifactFolderRepo(prisma))
  })
  const service = createArtifactService({
    transfer,
    artifacts,
    sessions: new PgSessionRepo(prisma),
    users: new PgUserRepo(prisma),
    agents: new PgAgentRepo(prisma),
    crons: {
      listForAgent: async () => crons,
      get: async (orgId, cronId) => crons.find((c) => c.id === cronId && c.orgId === orgId) ?? null
    },
    hooks: { get: async () => null },
    orgs: new PgOrgRepo(prisma),
    shares,
    folders: new PgArtifactFolderRepo(prisma),
    audit: new PgAuditRepo(prisma),
    webAppUrl: 'https://console.example.test',
    uploadUrlSeconds: 900,
    now: () => clock.now,
    ...extra
  })
  const upload = (ok: ArtifactPublishBeginOk) => {
    if (ok.state !== 'pending') throw new Error('nothing to upload')
    for (const put of ok.uploads) {
      const key = decodeURIComponent(new URL(put.url).pathname).slice('/ac-cache/'.length)
      objects.set(key, {
        exists: true,
        contentLength: Number(put.headers['content-length']),
        checksumSha256: put.headers['x-amz-checksum-sha256']!
      })
    }
  }
  /** A person's own General access choice, as the console's Share dialog makes it. */
  const chooseAccess = async (artifactId: string, userId: string, change: ArtifactGeneralAccess) => {
    const artifact = await artifacts.get(DEFAULT_ORG_ID, artifactId)
    const set = await setGeneralAccess({ artifacts, shares }, DEFAULT_ORG_ID, artifact!, change, `user:${userId}`)
    if (set.state !== 'set') throw new Error(`general access was not set: ${set.state}`)
    return set
  }
  /** A person turning the artifact's public link on, which an agent cannot do (D61). */
  const makePublic = async (artifactId: string, userId: string) => {
    const { publicLink } = await chooseAccess(artifactId, userId, { tier: 'link', role: 'viewer', listed: false })
    return { shareId: publicLink!.share.id, turnedOn: publicLink!.turnedOn, ...publicLink!.link }
  }
  return { service, shares, objects, upload, clock, deletes, copies, bucket, chooseAccess, makePublic }
}

export async function makeUser(sub: string, role: OrgMemberRole): Promise<string> {
  const email = `${sub}@example.test`
  const users = new PgUserRepo(prisma)
  const { userId } = await users.provisionOidcUser({ oidcSubject: sub, email, emailVerified: true })
  await users.addMemberByEmail(DEFAULT_ORG_ID, email, role)
  return userId
}

export async function agentAndSession(
  opts: { visibility?: 'org' | 'private' | 'editors'; ownerIdentity?: string | null } = {}
) {
  const daemonId = await seedDaemon(prisma, randomUUID())
  const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
  const sessionId = await newSession(agentId, opts)
  const agent = (await new PgAgentRepo(prisma).get(OrgId(DEFAULT_ORG_ID), AgentId(agentId))) as AgentRecord
  return { agent, agentId, sessionId, daemonId }
}

/** A session someone started, as every real one is (D36); `ownerIdentity: null` seeds one tied to no person. */
export const newSession = (
  agentId: string,
  opts: { visibility?: 'org' | 'private' | 'editors'; ownerIdentity?: string | null } = {}
) => {
  const ownerIdentity = opts.ownerIdentity === undefined ? `user:${DEFAULT_OWNER_ID}` : opts.ownerIdentity
  return seedSessionMeta(prisma, `webchat:${randomUUID()}`, agentId, {
    visibility: opts.visibility ?? 'org',
    ...(ownerIdentity ? { ownerIdentity } : {})
  })
}

/** A Slack channel conversation shared with outsiders: an `external` session of a settled scope. */
export async function channelSession(
  agentId: string,
  opts: { ownerIdentity?: string | null } = {}
): Promise<{ sessionId: string; scopeId: string }> {
  const scope = await prisma.externalScope.create({
    data: {
      orgId: DEFAULT_ORG_ID,
      provider: 'slack',
      realmKey: 'T-EXAMPLE',
      resourceKind: 'channel',
      resourceKey: `C-${randomUUID()}`
    }
  })
  const sessionId = await newSession(agentId, opts)
  await prisma.sessionMeta.update({
    where: { id: sessionId },
    data: {
      visibility: 'external',
      externalProvider: 'slack',
      externalScopeId: scope.id,
      externalResolution: 'settled',
      classifiedPolicyRev: 1n
    }
  })
  return { sessionId, scopeId: scope.id }
}

/** Begin, upload and complete one revision; an update without an initiator comes from the organization owner, who must be able to edit it. */
export async function publish(
  h: ReturnType<typeof harness>,
  agent: AgentRecord,
  sessionId: string,
  extra: {
    artifactId?: string
    baseRevision?: number
    folderId?: string
    initiator?: ArtifactInitiator
    manifest?: ArtifactManifest
    daemonId?: string
    meetingNotes?: { meetingId: string }
    /** `null` sends none. */
    title?: string | null
    /** What the publishing daemon advertises. */
    features?: string[]
  } = {}
) {
  const begun = await h.service.begin(
    DEFAULT_ORG_ID,
    agent,
    {
      agentId: agent.id,
      sessionId,
      ...(extra.title === null ? {} : { title: extra.title ?? 'Weekly report' }),
      manifest: extra.manifest ?? manifestOf(['index.html', '<p>hi</p>']),
      idempotencyKey: `key-${randomUUID()}`,
      network: 'cluster',
      ...(extra.artifactId ? { artifactId: extra.artifactId } : {}),
      ...(extra.baseRevision ? { baseRevision: extra.baseRevision } : {}),
      ...(extra.folderId ? { folderId: extra.folderId } : {}),
      ...(extra.meetingNotes ? { meetingNotes: extra.meetingNotes } : {}),
      ...(extra.initiator ? { initiator: extra.initiator } : extra.artifactId ? { initiator: ORG_OWNER } : {})
    },
    extra.daemonId,
    extra.features
  )
  h.upload(begun)
  if (begun.state !== 'pending') throw new Error('expected a pending revision')
  return await h.service.complete(DEFAULT_ORG_ID, {
    agentId: agent.id,
    artifactId: begun.artifactId,
    revision: begun.revision
  })
}
