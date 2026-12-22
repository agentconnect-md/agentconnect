import { describe, expect, it } from 'vitest'
import { keyServerCredentials, staticCredentials } from './credentials.js'
import { transcriptIssueOf } from './openai.js'

const payer = { meetingId: 'm-1', orgId: 'org-1', agentId: 'agent-1', sessionId: 'session-1' }

function keyServer(answers: { issue?: () => Response | Promise<Response> } = {}) {
  let t = 1_000_000
  const requests: { path: string; auth: string | null; body: Record<string, unknown> }[] = []
  let n = 0
  const fetch = (async (input: URL | string, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    requests.push({ path, auth: new Headers(init?.headers).get('authorization'), body })
    if (path === '/v1/issue-key') {
      if (answers.issue) return answers.issue()
      n++
      return Response.json({ keyId: `kid-${n}`, key: `key-${n}`, expiresInSeconds: 600, refreshInSeconds: 300 })
    }
    return Response.json({})
  }) as typeof globalThis.fetch
  const credentials = keyServerCredentials({
    url: 'https://keys.example.test/base',
    tokenFile: '/token',
    ttlSec: 600,
    clock: { now: () => new Date(t) },
    fetch,
    readFile: () => 'service-token\n',
    retireAfterMs: 1
  })
  return { credentials, requests, advance: (ms: number) => (t += ms) }
}

describe('the key server credential (§7.2)', () => {
  it("issues once per meeting with the meeting's payer and its own token, then reuses the key", async () => {
    const { credentials, requests } = keyServer()
    expect(await Promise.all([credentials.keyFor(payer), credentials.keyFor(payer)])).toEqual(['key-1', 'key-1'])
    expect(await credentials.keyFor(payer)).toBe('key-1')
    expect(requests).toEqual([
      {
        path: '/v1/issue-key',
        auth: 'Bearer service-token',
        body: { orgId: 'org-1', agentId: 'agent-1', sessionId: 'session-1', provider: 'openai', ttlSeconds: 600 }
      }
    ])
  })

  it('renews when the issuer says and revokes the key it replaced, and revokes at release', async () => {
    const { credentials, requests, advance } = keyServer()
    await credentials.keyFor(payer)
    advance(300_000)
    expect(await credentials.keyFor(payer)).toBe('key-2')
    // The replaced key is revoked once calls already sent with it have had their time.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(requests.filter((r) => r.path === '/v1/revoke-key').map((r) => r.body)).toEqual([{ keyId: 'kid-1' }])
    await credentials.release('m-1')
    expect(requests.filter((r) => r.path === '/v1/revoke-key').map((r) => r.body)).toEqual([
      { keyId: 'kid-1' },
      { keyId: 'kid-2' }
    ])
    expect(credentials.held().size).toBe(0)
  })

  it('keeps a key whose renewal failed while it is valid, and refuses a grant longer than asked', async () => {
    let fail = false
    const server = keyServer({
      issue: () =>
        fail
          ? Response.json({ error: { code: 'unavailable' } }, { status: 503 })
          : Response.json({ keyId: 'kid', key: 'key', expiresInSeconds: 600, refreshInSeconds: 300 })
    })
    await server.credentials.keyFor(payer)
    fail = true
    server.advance(400_000)
    expect(await server.credentials.keyFor(payer)).toBe('key')
    server.advance(300_000)
    await expect(server.credentials.keyFor(payer)).rejects.toThrow('HTTP 503 unavailable')
    const greedy = keyServer({ issue: () => Response.json({ keyId: 'k', key: 'k', expiresInSeconds: 9_999 }) })
    await expect(greedy.credentials.keyFor(payer)).rejects.toThrow('grant refused')
  })

  it('revokes a key whose issue lands after the process stopped, and issues nothing more', async () => {
    let land: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (land = resolve))
    const slow = keyServer({
      issue: () => gate.then(() => Response.json({ keyId: 'late', key: 'late-key', expiresInSeconds: 600 }))
    })
    const asked = slow.credentials.keyFor(payer)
    const closing = slow.credentials.close()
    land()
    await closing
    await expect(asked).rejects.toThrow('closed')
    expect(slow.requests.filter((r) => r.path === '/v1/revoke-key').map((r) => r.body)).toEqual([{ keyId: 'late' }])
    await expect(slow.credentials.keyFor(payer)).rejects.toThrow('closed')
  })

  it('names the organization refusal the key server answered, for the console', async () => {
    const refused = (message: string) =>
      keyServer({ issue: () => Response.json({ error: { code: 'org_suspended', message } }, { status: 402 }) })
    const failure = await refused('[ERR:out_of_credits] Add credits.')
      .credentials.keyFor(payer)
      .catch((e: unknown) => e)
    expect(failure).toMatchObject({ name: 'CredentialError', orgRefusal: 'out_of_credits' })
    expect(transcriptIssueOf(failure)).toBe('out_of_credits')
    const other = await refused('suspended')
      .credentials.keyFor(payer)
      .catch((e: unknown) => e)
    expect(transcriptIssueOf(other)).toBe('failed')
  })

  it('reads the static key from its file and never revokes it', async () => {
    const credentials = staticCredentials('/key', () => ' sk-test \n')
    expect(await credentials.keyFor(payer)).toBe('sk-test')
    await credentials.release('m-1')
    await expect(staticCredentials('/key', () => '').keyFor(payer)).rejects.toThrow('empty')
  })
})
