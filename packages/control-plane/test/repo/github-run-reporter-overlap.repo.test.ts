import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { AgentId, DaemonId } from '../../src/domain/ids.js'
import { GithubRunReporter, type GithubRunReporterDeps } from '../../src/github/run-reporter.js'
import { GitCredDeniedError } from '../../src/github/service.js'
import { PgAgentRepo } from '../../src/persistence/repositories/agent.repo.js'
import { PgHookRepo } from '../../src/persistence/repositories/hook.repo.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { FakeClock } from '../fakes/fake-clock.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { prisma } from '../setup.db.js'

const START = Date.parse('2026-07-11T00:00:00.000Z')
const SHA = 'a'.repeat(40)

function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

// Two Control Planes overlap during a rolling update; docs/designs/specs/check-projection models the race.
it('a reporter whose lease lapsed cannot free the write of the reporter that replaced it', async () => {
  const daemonId = DaemonId(randomUUID())
  await seedDaemon(prisma, daemonId)
  const agentId = AgentId(randomUUID())
  await seedAgent(prisma, agentId, { daemonId, name: 'overlap-agent' })
  const hooks = new PgHookRepo(prisma)
  const id = randomUUID()
  await prisma.hookReviewProjection.create({
    data: {
      id,
      hookId: randomUUID(),
      orgId: DEFAULT_ORG_ID,
      agentId,
      repoId: 42n,
      repoFullName: 'acme/repo',
      headSha: SHA,
      reportSha: SHA,
      projectionEpoch: 1n,
      generation: 1n,
      externalId: id,
      mode: 'check',
      gateMode: 'informational',
      desiredState: 'in_progress',
      lastResolvedInstallationId: 77n,
      nextAttemptAt: new Date(START)
    }
  })

  const oldMinting = gate()
  const denyOld = gate()
  const createSent = gate()
  const answerCreate = gate()
  let creates = 0
  const reporter = (workerId: string, at: number, mint: () => Promise<unknown>) =>
    new GithubRunReporter({
      hooks,
      agents: new PgAgentRepo(prisma),
      github: { mintChecksForAgent: mint } as unknown as GithubRunReporterDeps['github'],
      clock: new FakeClock(at),
      workerId,
      fetchImpl: async () => {
        creates += 1
        createSent.open()
        await answerCreate.opened
        return Response.json({ id: String(1000 + creates), external_id: id, status: 'in_progress', conclusion: null })
      }
    })
  const granted = async () => ({
    cred: { token: 'ghs_test' },
    resolved: { repoId: 42n, repoFullName: 'acme/repo', installation: { installationId: 77n } }
  })

  const outgoing = reporter('outgoing', START, async () => {
    oldMinting.open()
    await denyOld.opened
    throw new GitCredDeniedError('denied', 'SCOPE_DENIED', false)
  }).tick()
  await oldMinting.opened
  const incoming = reporter('incoming', START + 31_000, granted).tick()
  await createSent.opened
  const inFlight = await hooks.getReviewProjection(id)
  expect(inFlight).toMatchObject({ leaseOwner: 'incoming', writePhase: 'create' })

  denyOld.open()
  await outgoing
  expect(await hooks.getReviewProjection(id)).toMatchObject({
    leaseOwner: 'incoming',
    writePhase: 'create',
    writeMarker: inFlight!.writeMarker,
    lastErrorCode: null
  })

  answerCreate.open()
  await incoming
  expect(await hooks.getReviewProjection(id)).toMatchObject({
    checkRunId: '1001',
    observedState: 'in_progress',
    writeMarker: null,
    leaseOwner: null
  })
  expect(creates).toBe(1)
})
