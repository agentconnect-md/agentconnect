/**
 * Phase 4 — BFF REST / C2 first failing test (design §6 Phase 4, §5.6b).
 *
 * Drives the C2 REST surface through `app.inject` — DB-backed, NO socket. The
 * same C6 repos the WS edge writes are read/written here through the Fastify
 * routes, so REST and WS share one Postgres. `humanAuth`'s `devAuth` stub (no
 * `OIDC_ISSUER`) admits every request and injects a fixed principal.
 *
 * Red→Green coverage:
 *  - GET /daemons        → the registry read model (rows seeded directly).
 *  - POST /agents → GET /agents/:id  → round-trips through the real `AgentRepo`.
 *  - POST/GET/DELETE /workspaces     → CRUD through the real `WorkspaceRepo`.
 *  - POST/GET/DELETE /crons          → CRUD through the real `CronRepo`.
 *  - humanAuth devAuth stub admits (a principal is attached, no 401).
 */
import { LIVE_SECRETS_MAX } from '@agentconnect.md/protocol'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { poolSetId } from '../fakes/member-set.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import type { DaemonLiveness } from '../../src/ports.js'
import type { ControlSender } from '../../src/orchestrator/outbound.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { PgCronRepo } from '../../src/persistence/repositories/cron.repo.js'
import { CronId } from '../../src/domain/ids.js'

// Console routes are org-scoped: /orgs/:orgId/… (devAuth = seeded owner of the default org).
const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`

let running: HttpApp | undefined

afterEach(async () => {
  await running?.close()
  running = undefined
})

function build(): HttpApp {
  const app = buildHttpApp(prisma)
  running = app
  return app
}

describe('C2 BFF REST — agents/daemons/workspaces/crons over app.inject', () => {
  it('GET /daemons returns the read model with status overlaid from the live index', async () => {
    const d1 = 'a1a1a1a1-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const d2 = 'b2b2b2b2-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    await seedDaemon(prisma, d1, { sessionEpoch: 3n, maxAgents: 5 })
    await seedDaemon(prisma, d2, { sessionEpoch: 1n, maxAgents: 2 })

    // Both rows have durable status `ready`; only d1 is actually connected, so
    // d2 must read `offline` even though the DB still says `ready` (the bug fix).
    const live: DaemonLiveness = {
      get: (id) => (id === d1 ? { state: 'READY', reachable: true, sessionEpoch: 1 } : undefined)
    }
    running = buildHttpApp(prisma, undefined, live)
    const res = await running.app.inject({ method: 'GET', url: `${ORG}/daemons` })

    expect(res.statusCode).toBe(200)
    const body = res.json() as Array<{ daemonId: string; status: string; sessionEpoch: number; maxAgents: number }>
    const ids = body.map((d) => d.daemonId).sort()
    expect(ids).toEqual([d1, d2].sort())
    const row1 = body.find((d) => d.daemonId === d1)!
    expect(row1.status).toBe('ready') // live + reachable
    expect(row1.sessionEpoch).toBe(3) // BigInt serialized as a JSON number
    expect(row1.maxAgents).toBe(5)
    expect(body.find((d) => d.daemonId === d2)!.status).toBe('offline') // seeded but not connected
  })

  it('admits requests via the devAuth stub (no OIDC_ISSUER) — principal attached, no 401', async () => {
    const app = build()
    // /daemons is an authed route; the devAuth stub must let it through.
    const res = await app.app.inject({ method: 'GET', url: `${ORG}/daemons` })
    expect(res.statusCode).toBe(200)
  })

  it('POST /agents then GET /agents/:id round-trips through the real repo', async () => {
    const app = build()
    const create = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'router-bot', runtime: 'claude', capabilities: ['fs.read', 'fs.write'] }
    })
    expect(create.statusCode).toBe(201)
    const created = create.json() as {
      id: string
      name: string
      runtime: string
      status: string
      createdBy: string | null
      createdAt: string
      lastModifiedBy: string | null
      lastModifiedAt: string
      callPolicy: string
      allowedCallerAgentIds: string[]
      outboundPolicy: string
      allowedTargetAgentIds: string[]
    }
    expect(created.id).toMatch(/[0-9a-f-]{36}/)
    expect(created.name).toBe('router-bot')
    expect(created.runtime).toBe('claude')
    // Creator captured from the devAuth principal (seeded owner); the DTO surfaces the
    // userId, which the web resolves to a display name (or "You" for the viewer).
    expect(created.createdBy).toBe('usr_owner000000000000000000')
    expect(Number.isNaN(Date.parse(created.createdAt))).toBe(false)
    expect(created.lastModifiedBy).toBe(created.createdBy)
    expect(created.lastModifiedAt).toBe(created.createdAt)
    expect(created.callPolicy).toBe('all')
    expect(created.allowedCallerAgentIds).toEqual([])
    expect(created.outboundPolicy).toBe('all')
    expect(created.allowedTargetAgentIds).toEqual([])

    // Persisted in the real DB — the FK points at the seeded owner user.
    const row = await prisma.agent.findUnique({ where: { id: created.id } })
    expect(row?.name).toBe('router-bot')
    expect(row?.capabilities).toEqual(['fs.read', 'fs.write'])
    expect(row?.createdByUserId).toBeTruthy()
    // Last-modified audit captured at create: editor == creator, stamped at createdAt.
    expect(row?.lastModifiedByUserId).toBe(row?.createdByUserId)
    expect(row?.lastModifiedAt).toEqual(row?.createdAt)

    // GET round-trips the same record through the repo.
    const get = await app.app.inject({ method: 'GET', url: `${ORG}/agents/${created.id}` })
    expect(get.statusCode).toBe(200)
    const fetched = get.json() as {
      id: string
      name: string
      capabilities: string[]
      lastModifiedBy: string | null
      lastModifiedAt: string
      callPolicy: string
      allowedCallerAgentIds: string[]
      outboundPolicy: string
      allowedTargetAgentIds: string[]
    }
    expect(fetched.id).toBe(created.id)
    expect(fetched.name).toBe('router-bot')
    expect(fetched.capabilities).toEqual(['fs.read', 'fs.write'])
    expect(fetched.lastModifiedBy).toBe(created.lastModifiedBy)
    expect(fetched.lastModifiedAt).toBe(created.lastModifiedAt)
    expect(fetched.callPolicy).toBe('all')
    expect(fetched.allowedCallerAgentIds).toEqual([])
    expect(fetched.outboundPolicy).toBe('all')
    expect(fetched.allowedTargetAgentIds).toEqual([])
  })

  it('defaults a new agent to host, and offers only host where no table is reported (#2463)', async () => {
    const app = build()
    const noTableId = randomUUID()
    const vmOnlyId = randomUUID()
    await seedDaemon(prisma, noTableId, {
      capabilities: { platforms: [], runtimes: ['claude'], acp: true, features: [] }
    })
    await seedDaemon(prisma, vmOnlyId, {
      capabilities: {
        platforms: [],
        runtimes: ['claude'],
        acp: true,
        features: [],
        strategies: {
          host: { available: false, reason: 'sandbox.host is off on this daemon' },
          srt: { available: false, reason: 'bwrap is missing' },
          microsandbox: { available: true }
        }
      }
    })

    const unplaced = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'unplaced', runtime: 'claude' }
    })
    expect(unplaced.statusCode).toBe(201)
    expect(unplaced.json()).toMatchObject({ execution: 'host', strategies: { host: { available: true } } })
    expect(unplaced.json()).not.toHaveProperty('runInSandbox')
    expect(unplaced.json()).not.toHaveProperty('sandboxSupported')

    // A daemon that reports no table is read as offering the direct child alone.
    const noTable = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'no-table', runtime: 'claude', daemonId: noTableId }
    })
    expect(noTable.statusCode).toBe(201)
    expect(noTable.json()).toMatchObject({ execution: 'host', strategies: { host: { available: true } } })
    const refused = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'no-sandbox-here', runtime: 'claude', daemonId: noTableId, execution: 'srt' }
    })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({
      message: 'execution strategy "srt" is not offered where this agent is placed'
    })

    // Where host does not run, a create that names nothing takes the first available sandbox.
    const vmOnly = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'vm-only', runtime: 'claude', daemonId: vmOnlyId }
    })
    expect(vmOnly.statusCode).toBe(201)
    expect(vmOnly.json()).toMatchObject({ execution: 'microsandbox' })
    const toHost = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${(vmOnly.json() as { id: string }).id}`,
      payload: { execution: 'host' }
    })
    expect(toHost.statusCode).toBe(409)
    expect(toHost.json()).toMatchObject({
      message: 'execution strategy "host" is unavailable where this agent is placed: sandbox.host is off on this daemon'
    })
  })

  it('checks execution against the strategy table the placed daemon reports', async () => {
    const app = build()
    const daemonId = randomUUID()
    await seedDaemon(prisma, daemonId, {
      capabilities: {
        platforms: [],
        runtimes: ['claude'],
        acp: true,
        features: [],
        strategies: {
          host: { available: true },
          srt: { available: true },
          microsandbox: { available: false, reason: 'no usable /dev/kvm' }
        }
      }
    })
    const create = (payload: Record<string, unknown>) =>
      app.app.inject({ method: 'POST', url: `${ORG}/agents`, payload: { runtime: 'claude', daemonId, ...payload } })

    const vm = await create({ name: 'vm-agent', execution: 'microsandbox' })
    expect(vm.statusCode).toBe(409)
    expect(vm.json()).toMatchObject({
      message: 'execution strategy "microsandbox" is unavailable where this agent is placed: no usable /dev/kvm'
    })
    const unknown = await create({ name: 'docker-agent', execution: 'docker' })
    expect(unknown.statusCode).toBe(409)
    expect(unknown.json()).toMatchObject({
      message: 'execution strategy "docker" is not offered where this agent is placed'
    })

    const srt = await create({ name: 'srt-agent', execution: 'srt' })
    expect(srt.statusCode).toBe(201)
    expect(srt.json()).toMatchObject({ execution: 'srt' })
    // The console's picker reads the same table the choice was checked against.
    expect((srt.json() as { strategies: unknown }).strategies).toEqual({
      host: { available: true },
      srt: { available: true },
      microsandbox: { available: false, reason: 'no usable /dev/kvm' }
    })
    // The retired boolean is not a request field any more: a create ignores it, and the strict edit refuses it.
    const legacy = await create({ name: 'legacy-agent', runInSandbox: true })
    expect(legacy.statusCode).toBe(201)
    expect(legacy.json()).toMatchObject({ execution: 'host' })

    const id = (srt.json() as { id: string }).id
    const patch = (payload: Record<string, unknown>) =>
      app.app.inject({ method: 'PATCH', url: `${ORG}/agents/${id}`, payload })
    expect((await patch({ runInSandbox: false })).statusCode).toBe(400)
    const host = await patch({ execution: 'host' })
    expect(host.statusCode).toBe(200)
    expect(host.json()).toMatchObject({ execution: 'host' })
    // An edit that names no strategy leaves it alone.
    const rename = await patch({ displayName: 'SRT Agent' })
    expect(rename.json()).toMatchObject({ execution: 'host' })
    const row = await prisma.agent.findUniqueOrThrow({ where: { id }, select: { execution: true } })
    expect(row).toEqual({ execution: 'host' })
  })

  it('keeps an attributed lifecycle and only the permission values that changed', async () => {
    const { app } = build()
    const created = await app.inject({
      method: 'POST',
      url: ORG + '/agents',
      payload: { name: 'audit-demo', runtime: 'claude', permissionMode: 'auto' }
    })
    expect(created.statusCode).toBe(201)
    const { id: agentId, createdBy } = created.json()
    const url = ORG + '/agents/' + agentId
    const edit = await app.inject({
      method: 'PATCH',
      url,
      payload: { permissionMode: 'default', description: 'hidden prompt', env: { UNPUBLISHED: 'hidden value' } }
    })
    expect(edit.statusCode).toBe(200)
    for (let i = 0; i < 2; i++) {
      const shared = await app.inject({
        method: 'PUT',
        url: url + '/sharing',
        payload: { visibility: 'org', sharedWith: [], orgAccess: 'chat' }
      })
      expect(shared.statusCode).toBe(200)
    }
    expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(204)
    const events = await prisma.auditEvent.findMany({ where: { agentId }, orderBy: { id: 'asc' } })
    expect(events.map((e) => e.kind)).toEqual([
      'agent_create',
      'agent_permission_change',
      'agent_update',
      'agent_permission_change',
      'agent_delete'
    ])
    expect(events.every((e) => e.actorUserId === createdBy && e.orgId === DEFAULT_ORG_ID)).toBe(true)
    expect(events[1]?.changes).toEqual({ permissionMode: { before: 'auto', after: 'default' } })
    expect(events[2]?.details).toMatchObject({ fields: 'description,env' })
    expect(events[3]?.changes).toEqual({ orgAccess: { before: 'edit', after: 'chat' } })
    expect(JSON.stringify(events.map((e) => [e.details, e.changes]))).not.toMatch(/hidden|UNPUBLISHED/)
  })

  it('PUT /agents/:id/call-policy stores selected peer agents and clears the list for all', async () => {
    const app = build()
    const targetId = randomUUID()
    const callerId = randomUUID()
    const caller2Id = randomUUID()
    const foreignOrgId = 'org_agent_call_policy_other'
    const foreignCallerId = randomUUID()
    await seedAgent(prisma, targetId, { name: 'deploy-bot' })
    await seedAgent(prisma, callerId, { name: 'review-bot' })
    await seedAgent(prisma, caller2Id, { name: 'docs-bot' })
    await prisma.org.create({ data: { id: foreignOrgId, slug: `foreign-${foreignCallerId.slice(0, 8)}` } })
    await prisma.agent.create({
      data: { id: foreignCallerId, orgId: foreignOrgId, name: 'foreign-bot', runtime: 'claude' }
    })

    const selected = await app.app.inject({
      method: 'PUT',
      url: `${ORG}/agents/${targetId}/call-policy`,
      payload: {
        callPolicy: 'selected',
        allowedCallerAgentIds: [callerId, targetId, foreignCallerId, callerId],
        outboundPolicy: 'selected',
        allowedTargetAgentIds: [caller2Id, targetId, foreignCallerId, caller2Id]
      }
    })

    expect(selected.statusCode).toBe(200)
    expect(selected.json()).toMatchObject({
      id: targetId,
      callPolicy: 'selected',
      allowedCallerAgentIds: [callerId],
      outboundPolicy: 'selected',
      allowedTargetAgentIds: [caller2Id]
    })
    let row = await prisma.agent.findUnique({ where: { id: targetId } })
    expect(row?.callPolicy).toBe('selected')
    expect(row?.allowedCallerAgentIds).toEqual([callerId])
    expect(row?.outboundPolicy).toBe('selected')
    expect(row?.allowedTargetAgentIds).toEqual([caller2Id])
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { agentId: targetId, kind: 'agent_permission_change' }
    })
    expect(audit.changes).toEqual({
      callPolicy: { before: 'all', after: 'selected' },
      allowedCallerAgentIds: { before: [], after: [callerId] },
      outboundPolicy: { before: 'all', after: 'selected' },
      allowedTargetAgentIds: { before: [], after: [caller2Id] }
    })

    // A pre-outbound-policy client editing only the inbound half must not reset
    // an outbound restriction it does not know how to represent.
    const legacyInboundEdit = await app.app.inject({
      method: 'PUT',
      url: `${ORG}/agents/${targetId}/call-policy`,
      payload: { callPolicy: 'all', allowedCallerAgentIds: [] }
    })
    expect(legacyInboundEdit.statusCode).toBe(200)
    expect(legacyInboundEdit.json()).toMatchObject({
      outboundPolicy: 'selected',
      allowedTargetAgentIds: [caller2Id]
    })

    const all = await app.app.inject({
      method: 'PUT',
      url: `${ORG}/agents/${targetId}/call-policy`,
      payload: {
        callPolicy: 'all',
        allowedCallerAgentIds: [caller2Id],
        outboundPolicy: 'all',
        allowedTargetAgentIds: [callerId]
      }
    })

    expect(all.statusCode).toBe(200)
    expect(all.json()).toMatchObject({
      id: targetId,
      callPolicy: 'all',
      allowedCallerAgentIds: [],
      outboundPolicy: 'all',
      allowedTargetAgentIds: []
    })
    row = await prisma.agent.findUnique({ where: { id: targetId } })
    expect(row?.callPolicy).toBe('all')
    expect(row?.allowedCallerAgentIds).toEqual([])
    expect(row?.outboundPolicy).toBe('all')
    expect(row?.allowedTargetAgentIds).toEqual([])
  })

  it('POST /agents accepts a selected call policy at create, intersecting the allow-list with visible peers', async () => {
    const app = build()
    const callerId = randomUUID()
    const foreignOrgId = 'org_agent_create_policy_other'
    const foreignCallerId = randomUUID()
    await seedAgent(prisma, callerId, { name: 'review-bot' })
    await prisma.org.create({ data: { id: foreignOrgId, slug: `foreign-${foreignCallerId.slice(0, 8)}` } })
    await prisma.agent.create({
      data: { id: foreignCallerId, orgId: foreignOrgId, name: 'foreign-bot', runtime: 'claude' }
    })

    // A cross-org peer and duplicates are dropped in BOTH directions; only the
    // visible same-org peer survives. Both halves must reach the row — a create
    // that accepted the outbound half but never persisted it would silently leave
    // the agent able to call everyone.
    const selected = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: 'deploy-bot',
        runtime: 'claude',
        callPolicy: 'selected',
        allowedCallerAgentIds: [callerId, foreignCallerId, callerId],
        outboundPolicy: 'selected',
        allowedTargetAgentIds: [callerId, foreignCallerId, callerId]
      }
    })
    expect(selected.statusCode).toBe(201)
    expect(selected.json()).toMatchObject({
      callPolicy: 'selected',
      allowedCallerAgentIds: [callerId],
      outboundPolicy: 'selected',
      allowedTargetAgentIds: [callerId]
    })
    const selectedId = (selected.json() as { id: string }).id
    const selectedRow = await prisma.agent.findUnique({ where: { id: selectedId } })
    expect(selectedRow?.callPolicy).toBe('selected')
    expect(selectedRow?.allowedCallerAgentIds).toEqual([callerId])
    expect(selectedRow?.outboundPolicy).toBe('selected')
    expect(selectedRow?.allowedTargetAgentIds).toEqual([callerId])

    // The halves are independent: restricting only the outbound side leaves the
    // inbound side at the organization default.
    const outboundOnly = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: 'triage-bot',
        runtime: 'claude',
        outboundPolicy: 'selected',
        allowedTargetAgentIds: [callerId]
      }
    })
    expect(outboundOnly.statusCode).toBe(201)
    expect(outboundOnly.json()).toMatchObject({
      callPolicy: 'all',
      allowedCallerAgentIds: [],
      outboundPolicy: 'selected',
      allowedTargetAgentIds: [callerId]
    })
    const outboundOnlyRow = await prisma.agent.findUnique({
      where: { id: (outboundOnly.json() as { id: string }).id }
    })
    expect(outboundOnlyRow?.outboundPolicy).toBe('selected')
    expect(outboundOnlyRow?.allowedTargetAgentIds).toEqual([callerId])

    // Omitting the policy uses the organization default in both directions.
    const dflt = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'docs-bot', runtime: 'claude' }
    })
    expect(dflt.statusCode).toBe(201)
    expect(dflt.json()).toMatchObject({
      callPolicy: 'all',
      allowedCallerAgentIds: [],
      outboundPolicy: 'all',
      allowedTargetAgentIds: []
    })
  })

  it('DELETE /agents/:id cascades agent-owned hooks and secrets but preserves run history', async () => {
    const app = build()
    const agentId = randomUUID()
    const hookId = randomUUID()
    await seedAgent(prisma, agentId)
    await prisma.hookDef.create({
      data: {
        id: hookId,
        orgId: DEFAULT_ORG_ID,
        agentId,
        kind: 'webhook',
        name: 'delete-me',
        sessionMode: 'perDelivery',
        urlToken: `whk_${randomUUID().replaceAll('-', '')}`
      }
    })
    await prisma.hookSecret.create({ data: { hookId, hmacSecret: 'whsec_test' } })
    await prisma.hookRun.create({
      data: {
        hookId,
        orgId: DEFAULT_ORG_ID,
        deliveryKey: 'delivery-1',
        startedAt: new Date('2026-07-08T10:00:00Z')
      }
    })

    const del = await app.app.inject({ method: 'DELETE', url: `${ORG}/agents/${agentId}` })

    expect(del.statusCode).toBe(204)
    expect(await prisma.agent.findUnique({ where: { id: agentId } })).toBeNull()
    expect(await prisma.hookDef.findUnique({ where: { id: hookId } })).toBeNull()
    expect(await prisma.hookSecret.findUnique({ where: { hookId } })).toBeNull()
    expect(await prisma.hookRun.findMany({ where: { hookId } })).toEqual([
      expect.objectContaining({ hookId, orgId: DEFAULT_ORG_ID, deliveryKey: 'delivery-1' })
    ])
  })

  it('POST /agents accepts model + daemonId + a git workspace (inline, returned on the DTO)', async () => {
    const app = build()
    const daemonId = 'a1a1a1a1-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    await seedDaemon(prisma, daemonId)

    const create = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: 'deploy-bot',
        runtime: 'claude',
        model: 'opus',
        daemonId,
        workspace: { mode: 'git', gitRepo: 'github.com/acme/infra', agentDir: './services/api' }
      }
    })
    expect(create.statusCode).toBe(201)
    const created = create.json() as {
      id: string
      model: string | null
      daemonId: string | null
      status: string
      workspace: { mode: string; worktree?: boolean; gitRepo?: string; gitBranch?: string; agentDir?: string }
    }
    expect(created.model).toBe('opus')
    expect(created.daemonId).toBe(daemonId) // placed on the chosen daemon
    expect(created.status).toBe('active')
    // Shorthand input is normalized to the full cloneable address, and with no covering
    // installation the derivation lands on the anonymous outcome — so NO credential (§6).
    expect(created.workspace).toEqual({
      mode: 'git',
      worktree: true,
      gitRepo: 'https://github.com/acme/infra',
      gitBranch: 'main',
      agentDir: 'services/api'
    })

    // Persisted inline on the agent row (no separate workspace entity), full address.
    const row = await prisma.agent.findUnique({ where: { id: created.id } })
    expect(row?.workspaceMode).toBe('git')
    expect(row?.gitCredentialProvider).toBeNull()
    expect(row?.workspaceIsolation).toBe('session')
    expect(row?.gitRepo).toBe('https://github.com/acme/infra')
    expect(row?.agentDir).toBe('services/api')
    expect((row?.runtimeOverrides as { model: string }).model).toBe('opus')

    // A plain POST (no workspace) defaults to scratch.
    const scratch = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'fresh-bot', runtime: 'claude' }
    })
    expect((scratch.json() as { workspace: { mode: string } }).workspace).toEqual({ mode: 'scratch' })
  })

  it('POST /agents rejects unsafe and credential-bearing clone targets without persisting or echoing secrets', async () => {
    const app = build()
    const rejected = [
      'http://github.com/acme/infra',
      'file:///tmp/infra',
      'git://github.com/acme/infra',
      'ftp://example.com/acme/infra',
      'ext::sh -c harmless'
    ]

    for (const [index, gitRepo] of rejected.entries()) {
      const name = `unsafe-repo-${index}`
      const response = await app.app.inject({
        method: 'POST',
        url: `${ORG}/agents`,
        payload: { name, runtime: 'claude', workspace: { mode: 'git', gitRepo } }
      })
      expect(response.statusCode).toBe(400)
      expect(await prisma.agent.findFirst({ where: { name } })).toBeNull()
    }

    const secret = 'super-secret-pat'
    const credentialName = 'credential-repo'
    const credential = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: credentialName,
        runtime: 'claude',
        workspace: {
          mode: 'git',
          gitRepo: `https://alice:${secret}@github.com/acme/infra?token=query-secret#fragment`
        }
      }
    })
    expect(credential.statusCode).toBe(400)
    expect(credential.body).not.toContain(secret)
    expect(credential.body).not.toContain('query-secret')
    expect(await prisma.agent.findFirst({ where: { name: credentialName } })).toBeNull()

    const ambiguousSecret = 'ambiguous-secret'
    const ambiguousName = 'ambiguous-authority-repo'
    const ambiguous = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: ambiguousName,
        runtime: 'claude',
        workspace: {
          mode: 'git',
          gitRepo: `https://good.example\\alice:${ambiguousSecret}@127.0.0.1/acme/infra`
        }
      }
    })
    expect(ambiguous.statusCode).toBe(400)
    expect(ambiguous.body).not.toContain(ambiguousSecret)
    expect(await prisma.agent.findFirst({ where: { name: ambiguousName } })).toBeNull()
  })

  it('validates, updates, and clears a GitHub working subdirectory', async () => {
    const app = build()
    const create = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: 'monorepo-bot',
        runtime: 'claude',
        workspace: { mode: 'git', gitRepo: 'acme/monorepo', agentDir: 'apps/web' }
      }
    })
    expect(create.statusCode).toBe(201)
    const agentId = (create.json() as { id: string }).id

    const update = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${agentId}`,
      payload: { agentDir: './services/api' }
    })
    expect(update.statusCode).toBe(200)
    expect((update.json() as { workspace: { agentDir?: string } }).workspace.agentDir).toBe('services/api')
    expect((await prisma.agent.findUnique({ where: { id: agentId } }))?.agentDir).toBe('services/api')

    const clear = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${agentId}`,
      payload: { agentDir: null }
    })
    expect(clear.statusCode).toBe(200)
    expect((clear.json() as { workspace: { agentDir?: string } }).workspace.agentDir).toBeUndefined()
    expect((await prisma.agent.findUnique({ where: { id: agentId } }))?.agentDir).toBeNull()
  })

  it('rejects unsafe working subdirectories and rejects the field for scratch workspaces', async () => {
    const app = build()
    const invalid = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: 'unsafe-bot',
        runtime: 'claude',
        workspace: { mode: 'git', gitRepo: 'acme/monorepo', agentDir: '../outside' }
      }
    })
    expect(invalid.statusCode).toBe(400)

    const scratch = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'scratch-dir-bot', runtime: 'claude' }
    })
    const scratchId = (scratch.json() as { id: string }).id
    const patch = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${scratchId}`,
      payload: { agentDir: 'services/api' }
    })
    expect(patch.statusCode).toBe(409)
  })

  it('keeps historical invalid agentDir values readable', async () => {
    const app = build()
    const agentId = randomUUID()
    await seedAgent(prisma, agentId, { gitRepo: 'https://github.com/acme/legacy' })
    await prisma.agent.update({ where: { id: agentId }, data: { agentDir: '../legacy-outside' } })

    const get = await app.app.inject({ method: 'GET', url: `${ORG}/agents/${agentId}` })

    expect(get.statusCode).toBe(200)
    expect((get.json() as { workspace: { agentDir?: string } }).workspace.agentDir).toBe('../legacy-outside')
  })

  it('keeps a historical credential-bearing gitRepo readable without returning its secrets', async () => {
    const app = build()
    const agentId = randomUUID()
    const missingRepoAgentId = randomUUID()
    const stored = 'https://legacy-user:legacy-password@github.com/acme/legacy.git?access_token=query-secret#fragment'
    await seedAgent(prisma, agentId, { gitRepo: stored })
    await seedAgent(prisma, missingRepoAgentId)
    await prisma.agent.update({
      where: { id: missingRepoAgentId },
      data: { workspaceMode: 'git', gitRepo: null }
    })

    const get = await app.app.inject({ method: 'GET', url: `${ORG}/agents/${agentId}` })
    const getMissing = await app.app.inject({ method: 'GET', url: `${ORG}/agents/${missingRepoAgentId}` })

    expect(get.statusCode).toBe(200)
    expect(get.body).not.toContain('legacy-user')
    expect(get.body).not.toContain('legacy-password')
    expect(get.body).not.toContain('query-secret')
    expect((get.json() as { workspace: { gitRepo: string } }).workspace.gitRepo).toBe(
      'https://github.com/acme/legacy.git'
    )
    // Read sanitization is compatibility protection, not an implicit write.
    expect((await prisma.agent.findUnique({ where: { id: agentId } }))?.gitRepo).toBe(stored)
    expect(getMissing.statusCode).toBe(200)
    expect((getMissing.json() as { workspace: { gitRepo: string } }).workspace.gitRepo).toBe('')
  })

  it('POST /agents rejects write access for anonymous GitHub workspaces', async () => {
    const app = build()

    const create = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: 'public-write-bot',
        runtime: 'claude',
        workspace: { mode: 'git', gitRepo: 'github.com/acme/infra', access: 'write' }
      }
    })

    expect(create.statusCode).toBe(409)
    expect(create.json()).toMatchObject({
      message: 'github write access requires a GitHub App installation'
    })
  })

  it('POST /agents rejects the host-shaped provenance fields a legacy client would send', async () => {
    const app = build()
    // §5: provenance is server-derived, so the input is STRICT — a payload still
    // reporting it must fail loudly rather than quietly drop what it claimed.
    for (const [index, workspace] of [
      { mode: 'git', gitRepo: 'acme/infra', installationId: 'inst-1' },
      { mode: 'git', gitRepo: 'acme/infra', gitAccess: 'write' },
      { mode: 'github', gitRepo: 'acme/infra' },
      { mode: 'gitlab', projectId: '4455667' },
      { mode: 'scratch', gitRepo: 'acme/infra' }
    ].entries()) {
      const res = await app.app.inject({
        method: 'POST',
        url: `${ORG}/agents`,
        payload: { name: `legacy-shape-${index}`, runtime: 'claude', workspace }
      })
      expect(res.statusCode).toBe(400)
      expect(await prisma.agent.findFirst({ where: { name: `legacy-shape-${index}` } })).toBeNull()
    }
  })

  it('name must be a slug; displayName carries the original; duplicate name in an org → 409', async () => {
    const app = build()

    // A non-slug name is rejected (400).
    const bad = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'Acme Network Bot', runtime: 'claude' }
    })
    expect(bad.statusCode).toBe(400)

    // The slug + displayName round-trip.
    const create = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'acme-network-bot', displayName: 'Acme Network Bot', runtime: 'claude' }
    })
    expect(create.statusCode).toBe(201)
    const created = create.json() as { id: string; name: string; displayName: string | null }
    expect(created.name).toBe('acme-network-bot')
    expect(created.displayName).toBe('Acme Network Bot')

    // Same slug in the same org → 409 conflict.
    const dup = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'acme-network-bot', runtime: 'claude' }
    })
    expect(dup.statusCode).toBe(409)

    // PATCH can edit displayName, but the slug (name) is IMMUTABLE — sending it → 400.
    const patch = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { displayName: 'Acme Bot' }
    })
    expect(patch.statusCode).toBe(200)
    const patched = patch.json() as { name: string; displayName: string | null }
    expect(patched.name).toBe('acme-network-bot') // unchanged
    expect(patched.displayName).toBe('Acme Bot')

    // Any attempt to rename the slug is rejected (even a valid slug value).
    const renameSlug = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { name: 'acme-bot' }
    })
    expect(renameSlug.statusCode).toBe(400)
  })

  it('POST + PATCH /agents carries the description (system prompt) and clears it with null', async () => {
    const app = build()
    const create = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'helper', runtime: 'claude', description: 'You are a backend helper.' }
    })
    expect(create.statusCode).toBe(201)
    const created = create.json() as { id: string; description: string | null }
    expect(created.description).toBe('You are a backend helper.')
    expect((await prisma.agent.findUnique({ where: { id: created.id } }))?.description).toBe(
      'You are a backend helper.'
    )

    // PATCH edits displayName + prompt (the slug `name` is immutable)
    const patch = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { displayName: 'Helper 2', description: 'Now you review PRs.' }
    })
    expect(patch.statusCode).toBe(200)
    const patched = patch.json() as { displayName: string | null; description: string | null }
    expect(patched.displayName).toBe('Helper 2')
    expect(patched.description).toBe('Now you review PRs.')

    // null clears the prompt; 404 for unknown id
    const cleared = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { description: null }
    })
    expect((cleared.json() as { description: string | null }).description).toBeNull()
    const miss = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${randomUUID()}`,
      payload: { description: 'x' }
    })
    expect(miss.statusCode).toBe(404)
  })

  it('POST + PATCH /agents round-trips the pause flag and clears it with null (#288)', async () => {
    const app = build()
    // Create paused; GET reflects it and the flag lands in the overrides JSON.
    const create = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'pausable', runtime: 'claude', pause: true }
    })
    expect(create.statusCode).toBe(201)
    const created = create.json() as { id: string; pause: boolean | null }
    expect(created.pause).toBe(true)

    const get = await app.app.inject({ method: 'GET', url: `${ORG}/agents/${created.id}` })
    expect((get.json() as { pause: boolean | null }).pause).toBe(true)

    // PATCH false ⇒ unpaused (kept, not cleared).
    const off = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { pause: false }
    })
    expect((off.json() as { pause: boolean | null }).pause).toBe(false)

    // PATCH null ⇒ the override key is removed entirely (back to "never set").
    const cleared = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { pause: null }
    })
    expect((cleared.json() as { pause: boolean | null }).pause).toBeNull()
  })

  it('PATCH /agents advances the last-modified audit (who + when) without touching the creator', async () => {
    const app = build()
    const created = (
      await app.app.inject({ method: 'POST', url: `${ORG}/agents`, payload: { name: 'audited', runtime: 'claude' } })
    ).json() as { id: string }
    const before = await prisma.agent.findUnique({ where: { id: created.id } })

    // Bracket the edit with a same-process (Node) timestamp: the repo stamps
    // lastModifiedAt with `new Date()` in THIS process, so `>= t0` proves it was
    // freshly re-stamped — without comparing across the Node vs Postgres clocks
    // (the DB-sourced createdAt/before values live on the container clock).
    const t0 = Date.now()
    const patch = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { displayName: 'Audited Bot' }
    })
    expect(patch.statusCode).toBe(200)
    const patched = patch.json() as {
      createdBy: string | null
      lastModifiedBy: string | null
      lastModifiedAt: string
    }
    expect(patched.lastModifiedBy).toBe(patched.createdBy)
    expect(Date.parse(patched.lastModifiedAt)).not.toBeNaN()

    const after = await prisma.agent.findUnique({ where: { id: created.id } })
    // Creator is never reassigned by an edit; the last-modified pair advances.
    expect(after?.createdByUserId).toBe(before?.createdByUserId)
    expect(after?.createdAt).toEqual(before?.createdAt)
    expect(after?.lastModifiedByUserId).toBe(before?.createdByUserId) // devAuth owner did the edit
    expect(after!.lastModifiedAt.getTime()).toBeGreaterThanOrEqual(t0) // re-stamped at edit time
  })

  it('PATCH /agents also updates model, runtime, and capabilities', async () => {
    const app = build()
    const created = (
      await app.app.inject({ method: 'POST', url: `${ORG}/agents`, payload: { name: 'r', runtime: 'claude' } })
    ).json() as { id: string }

    const patch = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { model: 'opus', runtime: 'codex', capabilities: ['fs.read', 'fs.write'] }
    })
    expect(patch.statusCode).toBe(200)
    const p = patch.json() as { model: string; runtime: string; capabilities: string[] }
    expect(p.model).toBe('opus')
    expect(p.runtime).toBe('codex')
    expect(p.capabilities).toEqual(['fs.read', 'fs.write'])

    const row = await prisma.agent.findUnique({ where: { id: created.id } })
    expect(row?.runtime).toBe('codex')
    expect((row?.runtimeOverrides as { model: string }).model).toBe('opus')
    expect(row?.capabilities).toEqual(['fs.read', 'fs.write'])

    // empty patch is rejected
    const bad = await app.app.inject({ method: 'PATCH', url: `${ORG}/agents/${created.id}`, payload: {} })
    expect(bad.statusCode).toBe(400)
  })

  it.each(['anthropic', 'auto'])('rejects %s credentials on unsupported placements', async (modelProvider) => {
    const app = build()
    const daemonId = await seedDaemon(prisma, randomUUID())
    const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
    const cloudAgent = await seedAgent(prisma, randomUUID(), { setId: await poolSetId(prisma) })
    for (const id of [agentId, cloudAgent]) {
      const response = await app.app.inject({
        method: 'PATCH',
        url: `${ORG}/agents/${id}`,
        payload: { modelProvider }
      })
      expect(response.statusCode).toBe(409)
      expect((await prisma.agent.findUniqueOrThrow({ where: { id } })).runtimeOverrides ?? {}).not.toHaveProperty(
        'modelProvider'
      )
    }
    for (const placement of [{ daemonId }, { placementKind: 'pool' }]) {
      const response = await app.app.inject({
        method: 'POST',
        url: `${ORG}/agents`,
        payload: { name: 'provider-agent', runtime: 'claude', modelProvider, ...placement }
      })
      expect(response.statusCode).toBe(409)
    }
  })

  it.each(['anthropic', 'auto'])('saves %s credentials alongside runtime settings', async (modelProvider) => {
    const app = build()
    const create = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: 'tuned',
        runtime: 'claude',
        model: 'opus',
        modelProvider,
        reasoningEffort: 'high',
        env: { GITHUB_TOKEN: 'ghp_x', DEPLOY_ENV: 'production' }
      }
    })
    expect(create.statusCode).toBe(201)
    const created = create.json() as { id: string; reasoningEffort: string | null; env: Record<string, string> }
    expect(created.reasoningEffort).toBe('high')
    expect(create.json().modelProvider).toBe(modelProvider)
    expect(created.env).toEqual({ GITHUB_TOKEN: 'ghp_x', DEPLOY_ENV: 'production' })

    // Provider selection shares the runtimeOverrides JSON with runtime preferences.
    const row = await prisma.agent.findUnique({ where: { id: created.id } })
    expect(row?.runtimeOverrides).toEqual({
      model: 'opus',
      modelProvider,
      reasoningEffort: 'high',
      permissionMode: 'auto',
      chatActions: 'approve',
      env: { GITHUB_TOKEN: 'ghp_x', DEPLOY_ENV: 'production' }
    })

    // Patching env alone leaves model + reasoningEffort untouched.
    const envPatch = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { env: { GITHUB_TOKEN: 'ghp_y' } }
    })
    expect(envPatch.statusCode).toBe(200)
    expect(envPatch.json().modelProvider).toBe(modelProvider)
    const afterEnv = envPatch.json() as {
      model: string | null
      reasoningEffort: string | null
      env: Record<string, string>
    }
    expect(afterEnv.model).toBe('opus')
    expect(afterEnv.reasoningEffort).toBe('high')
    expect(afterEnv.env).toEqual({ GITHUB_TOKEN: 'ghp_y' }) // replaced wholesale, not merged

    // null deletes just its key; {} empties env without touching the others.
    const clearEffort = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { reasoningEffort: null, env: {}, modelProvider: null }
    })
    const cleared = clearEffort.json() as {
      model: string | null
      reasoningEffort: string | null
      env: Record<string, string>
    }
    expect(cleared.reasoningEffort).toBeNull()
    expect(clearEffort.json().modelProvider).toBeNull()
    expect(cleared.env).toEqual({})
    expect(cleared.model).toBe('opus')
    expect((await prisma.agent.findUnique({ where: { id: created.id } }))?.runtimeOverrides).toEqual({
      model: 'opus',
      permissionMode: 'auto',
      chatActions: 'approve',
      env: {}
    })

    // env keys must be legal environment-variable names.
    const badKey = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { env: { 'no spaces': 'x' } }
    })
    expect(badKey.statusCode).toBe(400)
  })

  it('POST + PATCH /agents manages write-only secrets — DTO exposes only key names', async () => {
    const app = build()
    // Create with an initial secret set alongside a plain env var.
    const create = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: 'secret-bot',
        runtime: 'claude',
        env: { PUBLIC_URL: 'https://x' },
        secrets: { API_KEY: 'sk-1', DB_PASSWORD: 'p@ss' }
      }
    })
    expect(create.statusCode).toBe(201)
    const created = create.json() as { id: string; env: Record<string, string>; secretKeys: string[] }
    // The DTO carries only the sorted key NAMES — never the values.
    expect(created.secretKeys).toEqual(['API_KEY', 'DB_PASSWORD'])
    expect(created.env).toEqual({ PUBLIC_URL: 'https://x' })
    expect(JSON.stringify(created)).not.toContain('sk-1')
    expect(JSON.stringify(created)).not.toContain('p@ss')

    // Values are persisted row-per-key in agent_secret behind the AgentSecretStore
    // seam — NEVER in the agent row's runtimeOverrides bag, never a response.
    const row = await prisma.agent.findUnique({ where: { id: created.id } })
    expect(row?.runtimeOverrides).toEqual({
      permissionMode: 'auto',
      chatActions: 'approve',
      env: { PUBLIC_URL: 'https://x' }
    })
    const secretRows = await prisma.agentSecret.findMany({ where: { agentId: created.id }, orderBy: { key: 'asc' } })
    expect(secretRows.map((s) => ({ key: s.key, value: s.value }))).toEqual([
      { key: 'API_KEY', value: 'sk-1' },
      { key: 'DB_PASSWORD', value: 'p@ss' }
    ])

    // PATCH merges key-by-key: replace API_KEY, add SLACK_TOKEN, delete DB_PASSWORD
    // (null), and leave the plain env var untouched.
    const patch = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { secrets: { API_KEY: 'sk-2', SLACK_TOKEN: 'xoxb', DB_PASSWORD: null } }
    })
    expect(patch.statusCode).toBe(200)
    expect((patch.json() as { secretKeys: string[] }).secretKeys).toEqual(['API_KEY', 'SLACK_TOKEN'])
    const secretRows2 = await prisma.agentSecret.findMany({ where: { agentId: created.id }, orderBy: { key: 'asc' } })
    expect(secretRows2.map((s) => ({ key: s.key, value: s.value }))).toEqual([
      { key: 'API_KEY', value: 'sk-2' },
      { key: 'SLACK_TOKEN', value: 'xoxb' }
    ])
    const row2 = await prisma.agent.findUnique({ where: { id: created.id } })
    expect((row2?.runtimeOverrides as { env?: Record<string, string> }).env).toEqual({ PUBLIC_URL: 'https://x' })

    // Deleting the last secret leaves no rows behind.
    const clear = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { secrets: { API_KEY: null, SLACK_TOKEN: null } }
    })
    expect(clear.statusCode).toBe(200)
    expect((clear.json() as { secretKeys: string[] }).secretKeys).toEqual([])
    expect(await prisma.agentSecret.count({ where: { agentId: created.id } })).toBe(0)

    // Secret keys must be legal environment-variable names.
    const badKey = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { secrets: { 'no spaces': 'x' } }
    })
    expect(badKey.statusCode).toBe(400)
  })

  it('PATCH saves a live secret beside the environment, names only in the DTO, and refuses a name the environment uses', async () => {
    const app = build()
    const create = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'live-bot', runtime: 'claude', env: { PUBLIC_URL: 'https://x' }, secrets: { API_KEY: 'sk-1' } }
    })
    const id = (create.json() as { id: string }).id
    const saved = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${id}`,
      payload: { liveSecrets: { GRAFANA_TOKEN: { value: 'gt-1', description: 'Grafana API token' } } }
    })
    expect(saved.statusCode, saved.body).toBe(200)
    const dto = saved.json() as { secretKeys: string[]; liveSecrets: unknown }
    // capability-requests.md §4.9.2: the live secret is no environment secret, and its value never comes back.
    expect(dto.secretKeys).toEqual(['API_KEY'])
    expect(dto.liveSecrets).toEqual([{ name: 'GRAFANA_TOKEN', description: 'Grafana API token' }])
    expect(saved.body).not.toContain('gt-1')
    const got = await app.app.inject({ method: 'GET', url: `${ORG}/agents/${id}` })
    expect((got.json() as { liveSecrets: unknown }).liveSecrets).toEqual([
      { name: 'GRAFANA_TOKEN', description: 'Grafana API token' }
    ])

    // A name an env var or a spawn-time secret already uses is refused, and a live one never turns into a spawn-time one.
    const clashes: Array<[string, Record<string, unknown>]> = [
      ['PUBLIC_URL', { liveSecrets: { PUBLIC_URL: { value: 'v' } } }],
      ['API_KEY', { liveSecrets: { API_KEY: { value: 'v' } } }],
      ['GRAFANA_TOKEN', { secrets: { GRAFANA_TOKEN: 'spawn' } }],
      ['GRAFANA_TOKEN', { env: { PUBLIC_URL: 'https://x', GRAFANA_TOKEN: 'plain' } }]
    ]
    for (const [name, payload] of clashes) {
      const clash = await app.app.inject({ method: 'PATCH', url: `${ORG}/agents/${id}`, payload })
      expect(clash.statusCode, JSON.stringify(payload)).toBe(409)
      expect(clash.json().message).toContain(name)
    }
    // A live secret is named like A_NAME, and never named in both maps at once.
    for (const payload of [
      { liveSecrets: { grafana: { value: 'v' } } },
      { secrets: { NEW_ONE: 'a' }, liveSecrets: { NEW_ONE: { value: 'b' } } }
    ]) {
      expect((await app.app.inject({ method: 'PATCH', url: `${ORG}/agents/${id}`, payload })).statusCode).toBe(400)
    }
    expect(
      await prisma.agentSecret.findUnique({ where: { agentId_key: { agentId: id, key: 'GRAFANA_TOKEN' } } })
    ).toMatchObject({
      delivery: 'live'
    })
    // A delete names its own kind: neither map removes a secret of the other.
    for (const payload of [{ liveSecrets: { API_KEY: null } }, { secrets: { GRAFANA_TOKEN: null } }]) {
      const crossDelete = await app.app.inject({ method: 'PATCH', url: `${ORG}/agents/${id}`, payload })
      expect(crossDelete.statusCode, JSON.stringify(payload)).toBe(409)
    }
    expect(await prisma.agentSecret.count({ where: { agentId: id, key: { in: ['API_KEY', 'GRAFANA_TOKEN'] } } })).toBe(
      2
    )
    // The spec ships at most LIVE_SECRETS_MAX, so a save past it is refused rather than left unable to sync.
    const many = Object.fromEntries(
      Array.from({ length: LIVE_SECRETS_MAX }, (_, i) => [`LIVE_${i}`, { value: `v${i}` }])
    )
    const tooMany = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${id}`,
      payload: { liveSecrets: many }
    })
    expect(tooMany.statusCode).toBe(409)
    expect(tooMany.json().message).toContain(String(LIVE_SECRETS_MAX))
  })

  it('POST + PATCH /agents carries output and chat runtime controls in runtimeOverrides', async () => {
    const app = build()
    const create = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: {
        name: 'verbose',
        runtime: 'codex',
        outputMode: 'high',
        showFooter: false,
        showStatusBar: false,
        fastMode: true,
        chatActions: 'settings'
      }
    })
    expect(create.statusCode).toBe(201)
    const created = create.json() as {
      id: string
      outputMode: string | null
      showFooter: boolean
      showStatusBar: boolean
      fastMode: boolean | null
      chatActions: string
    }
    expect(created.outputMode).toBe('high')
    expect(created.showFooter).toBe(false)
    expect(created.showStatusBar).toBe(false)
    expect(created.fastMode).toBe(true)
    expect(created.chatActions).toBe('settings')
    expect((await prisma.agent.findUnique({ where: { id: created.id } }))?.runtimeOverrides).toEqual({
      outputMode: 'high',
      showFooter: false,
      showStatusBar: false,
      fastMode: true,
      permissionMode: 'agent',
      chatActions: 'settings'
    })

    // Explicit false/true booleans persist; nullable runtime selectors can still be cleared.
    const patch = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: {
        outputMode: 'low',
        showFooter: true,
        showStatusBar: true,
        fastMode: false,
        chatActions: 'talk'
      }
    })
    expect(patch.statusCode).toBe(200)
    const patched = patch.json() as {
      outputMode: string | null
      showFooter: boolean
      showStatusBar: boolean
      fastMode: boolean | null
      chatActions: string
    }
    expect(patched.outputMode).toBe('low')
    expect(patched.showFooter).toBe(true)
    expect(patched.showStatusBar).toBe(true)
    expect(patched.fastMode).toBe(false)
    expect(patched.chatActions).toBe('talk')

    const cleared = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { outputMode: null, fastMode: null }
    })
    expect((cleared.json() as { outputMode: string | null }).outputMode).toBeNull()
    expect((cleared.json() as { fastMode: boolean | null }).fastMode).toBeNull()
    expect((await prisma.agent.findUnique({ where: { id: created.id } }))?.runtimeOverrides).toEqual({
      showFooter: true,
      showStatusBar: true,
      permissionMode: 'agent',
      chatActions: 'talk'
    })

    // outputMode vocabulary is closed — anything else is a 400.
    const bad = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { outputMode: 'verbose' }
    })
    expect(bad.statusCode).toBe(400)
  })

  it('a new agent lets people in chat approve tool calls, and the level round-trips', async () => {
    const app = build()
    const create = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'chat-actions-default', runtime: 'claude' }
    })
    expect(create.statusCode).toBe(201)
    const created = create.json() as { id: string; chatActions: string }
    expect(created.chatActions).toBe('approve')
    expect((await prisma.agent.findUnique({ where: { id: created.id } }))?.runtimeOverrides).toEqual({
      permissionMode: 'auto',
      chatActions: 'approve'
    })

    for (const level of ['settings', 'talk', 'approve'] as const) {
      const patch = await app.app.inject({
        method: 'PATCH',
        url: `${ORG}/agents/${created.id}`,
        payload: { chatActions: level }
      })
      expect(patch.statusCode).toBe(200)
      const read = await app.app.inject({ method: 'GET', url: `${ORG}/agents/${created.id}` })
      expect((read.json() as { chatActions: string }).chatActions).toBe(level)
    }

    // The level is closed, and the boolean it replaced is no longer accepted.
    for (const payload of [{ chatActions: 'everything' }, { allowRuntimeChangesInChat: true }]) {
      const bad = await app.app.inject({ method: 'PATCH', url: `${ORG}/agents/${created.id}`, payload })
      expect(bad.statusCode).toBe(400)
    }
  })

  it('an agent row without a stored level reads as only talking to the agent', async () => {
    const app = build()
    const agentId = randomUUID()
    await prisma.agent.create({
      data: { id: agentId, orgId: DEFAULT_ORG_ID, name: 'chat-actions-absent', runtime: 'claude' }
    })
    const read = await app.app.inject({ method: 'GET', url: `${ORG}/agents/${agentId}` })
    expect(read.statusCode).toBe(200)
    expect((read.json() as { chatActions: string }).chatActions).toBe('talk')
  })

  it('proxies the editor approval queue to the agent’s owning daemon', async () => {
    const daemonId = randomUUID()
    const agentId = randomUUID()
    const requestId = randomUUID()
    await seedDaemon(prisma, daemonId)
    await seedAgent(prisma, agentId, { daemonId })

    const agentPermissionRequests = vi.fn(async () => ({
      agentId,
      requests: [
        {
          id: requestId,
          agentId,
          sessionId: 'session-1',
          createdAt: new Date(100).toISOString(),
          requesterId: 'user-1',
          requesterName: 'Ada',
          command: 'Bash: pnpm test',
          status: 'pending' as const,
          resolvedAt: null,
          options: [
            { optionId: 'once', name: 'Allow', kind: 'allow_once' as const },
            { optionId: 'always', name: 'Always Allow', kind: 'allow_always' as const }
          ]
        }
      ]
    }))
    const agentPermissionDecision = vi.fn(async () => ({ ok: true as const }))
    const control = { agentPermissionRequests, agentPermissionDecision } as unknown as ControlSender
    running = buildHttpApp(prisma, undefined, undefined, control)

    const listed = await running.app.inject({
      method: 'GET',
      url: `${ORG}/agents/${agentId}/permission-requests`
    })
    expect(listed.statusCode).toBe(200)
    expect(listed.json()).toEqual({
      requests: [
        expect.objectContaining({
          id: requestId,
          sessionId: 'session-1',
          requesterName: 'Ada',
          command: 'Bash: pnpm test',
          status: 'pending',
          options: [
            { optionId: 'once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'always', name: 'Always Allow', kind: 'allow_always' }
          ]
        })
      ]
    })
    expect(agentPermissionRequests).toHaveBeenCalledWith(daemonId, { agentId, limit: 100 })

    const decided = await running.app.inject({
      method: 'POST',
      url: `${ORG}/agents/${agentId}/permission-requests/${requestId}/decision`,
      payload: { decision: 'deny' }
    })
    expect(decided.statusCode).toBe(200)
    // The decider is stamped server-side from the authenticated caller (slack-approval-dm.md §6.2).
    expect(agentPermissionDecision).toHaveBeenCalledWith(daemonId, {
      agentId,
      requestId,
      decision: 'deny',
      decidedBy: expect.stringMatching(/^user:/),
      decidedByName: expect.any(String)
    })

    // The chosen option rides through to the daemon, which re-derives it against the request (#1969).
    const chosen = await running.app.inject({
      method: 'POST',
      url: `${ORG}/agents/${agentId}/permission-requests/${requestId}/decision`,
      payload: { decision: 'allow', optionId: 'always' }
    })
    expect(chosen.statusCode).toBe(200)
    expect(agentPermissionDecision).toHaveBeenLastCalledWith(
      daemonId,
      expect.objectContaining({ decision: 'allow', optionId: 'always' })
    )
  })

  it('POST + PATCH /agents carries mcpServers in the runtimeOverrides JSON; null clears to []', async () => {
    const app = build()
    const create = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'tooled', runtime: 'claude', mcpServers: ['github', 'metrics'] }
    })
    expect(create.statusCode).toBe(201)
    const created = create.json() as { id: string; mcpServers: string[] }
    expect(created.mcpServers).toEqual(['github', 'metrics'])
    expect((await prisma.agent.findUnique({ where: { id: created.id } }))?.runtimeOverrides).toEqual({
      permissionMode: 'auto',
      chatActions: 'approve',
      mcpServers: ['github', 'metrics']
    })

    // Replaced wholesale; siblings in the overrides JSON stay untouched.
    const patch = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { model: 'opus', mcpServers: ['metrics'] }
    })
    expect(patch.statusCode).toBe(200)
    const patched = patch.json() as { model: string | null; mcpServers: string[] }
    expect(patched.model).toBe('opus')
    expect(patched.mcpServers).toEqual(['metrics'])

    // null deletes just its key; the read defaults back to [] (none attached).
    const cleared = await app.app.inject({
      method: 'PATCH',
      url: `${ORG}/agents/${created.id}`,
      payload: { mcpServers: null }
    })
    expect((cleared.json() as { mcpServers: string[] }).mcpServers).toEqual([])
    expect((await prisma.agent.findUnique({ where: { id: created.id } }))?.runtimeOverrides).toEqual({
      model: 'opus',
      permissionMode: 'auto',
      chatActions: 'approve'
    })

    // An agent created without the field reads [] (never undefined/null).
    const plain = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: 'plain', runtime: 'claude' }
    })
    expect((plain.json() as { mcpServers: string[] }).mcpServers).toEqual([])
  })

  it("GET /agents lists the org's agents; GET /agents/:id 404s for an unknown id", async () => {
    const app = build()
    await app.app.inject({ method: 'POST', url: `${ORG}/agents`, payload: { name: 'a', runtime: 'claude' } })
    await app.app.inject({ method: 'POST', url: `${ORG}/agents`, payload: { name: 'b', runtime: 'codex' } })

    const list = await app.app.inject({ method: 'GET', url: `${ORG}/agents` })
    expect(list.statusCode).toBe(200)
    expect((list.json() as unknown[]).length).toBe(2)

    const miss = await app.app.inject({ method: 'GET', url: `${ORG}/agents/${randomUUID()}` })
    expect(miss.statusCode).toBe(404)
  })

  it('GET /crons and GET /crons/:id carry a failure streak, and null for a schedule that is not failing', async () => {
    const app = build()
    const agentId = randomUUID()
    await seedAgent(prisma, agentId)
    const [failing, healthy] = [randomUUID(), randomUUID()]
    for (const cronId of [failing, healthy]) {
      const put = await app.app.inject({
        method: 'PUT',
        url: `${ORG}/crons/${cronId}`,
        payload: { agentId, schedule: '0 9 * * *', trigger: 'daily check', enabled: true }
      })
      expect(put.statusCode).toBe(200)
      expect((put.json() as { failing: unknown }).failing).toBeNull()
    }
    const repo = new PgCronRepo(prisma)
    const at = (day: number) => new Date(`2026-07-0${day}T09:00:00.000Z`)
    await repo.recordReport(CronId(failing), { firedAt: at(1), status: 'failed', reason: 'Authentication required' })
    await repo.recordReport(CronId(failing), { firedAt: at(2), status: 'skipped', reason: 'agent is paused' })
    await repo.recordReport(CronId(failing), { firedAt: at(3), status: 'failed', reason: 'Authentication required' })
    await repo.recordReport(CronId(healthy), { firedAt: at(1), status: 'failed', reason: 'dispatch failed' })
    await repo.recordReport(CronId(healthy), { firedAt: at(2), status: 'success' })

    const list = (await app.app.inject({ method: 'GET', url: `${ORG}/crons` })).json() as Array<{
      id: string
      failing: { streak: number; since: string; reason: string | null } | null
    }>
    const streak = { streak: 2, since: at(1).toISOString(), reason: 'Authentication required' }
    expect(list.find((c) => c.id === failing)?.failing).toEqual(streak)
    expect(list.find((c) => c.id === healthy)?.failing).toBeNull()
    const one = await app.app.inject({ method: 'GET', url: `${ORG}/crons/${failing}` })
    expect((one.json() as { failing: unknown }).failing).toEqual(streak)
  })

  it('PUT /crons (upsert) → GET /crons → DELETE round-trips through the real repo', async () => {
    const app = build()
    const cronId = randomUUID()
    const cronAgentId = randomUUID()
    await seedAgent(prisma, cronAgentId)
    const put = await app.app.inject({
      method: 'PUT',
      url: `${ORG}/crons/${cronId}`,
      payload: {
        agentId: cronAgentId,
        schedule: '0 9 * * 1',
        targetPlatform: 'slack',
        targetChannel: '#standup',
        trigger: 'post the standup',
        enabled: true
      }
    })
    expect(put.statusCode).toBe(200)
    const cron = put.json() as { id: string; schedule: string; targetChannel: string; enabled: boolean }
    expect(cron.id).toBe(cronId)
    expect(cron.schedule).toBe('0 9 * * 1')
    expect(cron.targetChannel).toBe('#standup')

    const row = await prisma.cronDef.findUnique({ where: { id: cronId } })
    expect(row?.targetChannel).toBe('#standup')

    const list = await app.app.inject({ method: 'GET', url: `${ORG}/crons` })
    expect(list.statusCode).toBe(200)
    expect((list.json() as unknown[]).length).toBe(1)

    // Re-PUT is idempotent (upsert): updates, does not duplicate.
    const put2 = await app.app.inject({
      method: 'PUT',
      url: `${ORG}/crons/${cronId}`,
      payload: {
        agentId: cronAgentId,
        schedule: '0 10 * * 1',
        targetChannel: '#standup',
        trigger: 'post the standup',
        enabled: false
      }
    })
    expect(put2.statusCode).toBe(200)
    expect((put2.json() as { enabled: boolean }).enabled).toBe(false)
    const after = await app.app.inject({ method: 'GET', url: `${ORG}/crons` })
    expect((after.json() as unknown[]).length).toBe(1)

    const del = await app.app.inject({ method: 'DELETE', url: `${ORG}/crons/${cronId}` })
    expect(del.statusCode).toBe(204)
    expect(await prisma.cronDef.findUnique({ where: { id: cronId } })).toBeNull()
  })

  it('GET /health is served from the http server and needs no auth', async () => {
    const app = build()
    const res = await app.app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'ok' })
  })
})

describe('agent rows written before the memory binding carried `home`', () => {
  it('GET /agents fills the default on read instead of failing the response schema', async () => {
    const app = build()
    const id = 'c3c3c3c3-cccc-4ccc-8ccc-cccccccccccc'
    // Written by a CP older than the field: a managed binding with no `home`, as every pre-#1865 row is.
    await seedAgent(prisma, id, { runtimeOverrides: { memory: { provider: 'managed', autoDistill: true } } })

    type Row = { id: string; memory?: { provider: string; autoDistill?: boolean; home?: string } }
    const list = await app.app.inject({ method: 'GET', url: `${ORG}/agents` })
    expect(list.statusCode).toBe(200)
    const listed = (list.json() as Row[]).find((a) => a.id === id)
    expect(listed?.memory).toEqual({ provider: 'managed', autoDistill: true, home: 'daemon' })

    const one = await app.app.inject({ method: 'GET', url: `${ORG}/agents/${id}` })
    expect(one.statusCode).toBe(200)
    expect((one.json() as Row).memory).toEqual({ provider: 'managed', autoDistill: true, home: 'daemon' })
  })
})
