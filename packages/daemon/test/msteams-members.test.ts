import { describe, expect, it } from 'vitest'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { msTeamsPagedMembersUrl, msTeamsTokenEndpoint } from '../src/platforms/msteams/api.js'
import { MsTeamsConnection, msTeamsConnKey } from '../src/platforms/msteams/connection.js'

const ZERO = '00000000-0000-0000-0000-000000000000'
const SERVICE_URL = `https://smba.trafficmanager.net/amer/${ZERO}/`
const TEAM = '19:example-team@thread.tacv2'
const CHANNEL = '19:example-design@thread.tacv2'
const ALICE = '11111111-1111-1111-1111-111111111111'
const BOB = '22222222-2222-2222-2222-222222222222'

function connection(answer: (url: string) => Response) {
  const reads: string[] = []
  const fetchImpl = (async (url: unknown) => {
    if (String(url) === msTeamsTokenEndpoint(ZERO)) return Response.json({ access_token: 'tok', expires_in: 3600 })
    reads.push(String(url))
    return answer(String(url))
  }) as typeof fetch
  const config = { appId: ZERO, tenantId: ZERO, clientSecret: 'client-secret-example' }
  let t = 1_000_000
  const conn = new MsTeamsConnection({
    group: { key: msTeamsConnKey(config), agentId: 'a', integrationId: 'i', config, integrations: [] },
    fetchImpl,
    sendIntervalMs: 0,
    now: () => t
  })
  return { conn, reads, advance: (ms: number) => (t += ms) }
}

/** A channel post from Alice, as the normalizer hands it on: the sender keyed by Entra object ID. */
function post(): NormalizedMessage {
  return {
    platform: 'msteams',
    channel: CHANNEL,
    isDm: false,
    sender: { id: ALICE, name: 'Alice', isBot: false },
    adapterExt: {
      msteams: { serviceUrl: SERVICE_URL, conversationId: `${CHANNEL};messageid=1700000000000`, teamId: TEAM }
    }
  } as unknown as NormalizedMessage
}

describe('Teams conversation members', () => {
  it('reads every page, keyed as a sender is, once per TTL', async () => {
    const { conn, reads } = connection((url) =>
      url.includes('continuationToken')
        ? Response.json({ members: [{ id: '28:example-bot', name: 'Bot' }] })
        : Response.json({
            members: [
              { id: '29:alice', aadObjectId: ALICE, name: 'Alice' },
              { id: '29:bob', aadObjectId: BOB, name: 'Bob' }
            ],
            continuationToken: 'next-page'
          })
    )
    conn.noteMessage(post())
    expect(await conn.listMembers(CHANNEL)).toEqual([
      { id: ALICE, name: 'Alice', isBot: false },
      { id: BOB, name: 'Bob', isBot: false },
      { id: '28:example-bot', name: 'Bot', isBot: true }
    ])
    await conn.listMembers(CHANNEL)
    expect(reads.filter((url) => url.includes('/pagedmembers'))).toEqual([
      msTeamsPagedMembersUrl(SERVICE_URL, CHANNEL),
      msTeamsPagedMembersUrl(SERVICE_URL, CHANNEL, 'next-page')
    ])
    expect((await conn.getUserProfile(BOB)).name).toBe('Bob')
  })

  it('falls back to the people seen speaking when the read is refused, and asks again after the TTL', async () => {
    let answer = () => Response.json({ error: { code: 'NotEnoughPermissions' } }, { status: 403 })
    const { conn, reads, advance } = connection(() => answer())
    conn.noteMessage(post())
    expect(await conn.listMembers(CHANNEL)).toEqual([{ id: ALICE, name: 'Alice', isBot: false }])
    await conn.listMembers(CHANNEL)
    expect(reads.filter((url) => url.includes('/pagedmembers'))).toHaveLength(1)
    answer = () => Response.json({ members: [{ id: '29:bob', aadObjectId: BOB, name: 'Bob' }] })
    advance(10 * 60_000 + 1)
    expect(await conn.listMembers(CHANNEL)).toEqual([{ id: BOB, name: 'Bob', isBot: false }])
  })

  it('says from the roster’s own roles whether a conversation holds a guest or a person from another tenant', async () => {
    const OTHER_TENANT = '33333333-3333-3333-3333-333333333333'
    const alice = { id: '29:alice', aadObjectId: ALICE, name: 'Alice', userRole: 'user', tenantId: ZERO }
    const roster = (bob: Record<string, unknown>) => {
      const { conn, reads } = connection((url) =>
        url.includes('/pagedmembers')
          ? Response.json({ members: [alice, { id: '29:bob', aadObjectId: BOB, ...bob }, { id: '28:example-bot' }] })
          : Response.json({})
      )
      conn.noteMessage(post())
      return { conn, reads }
    }
    // Everyone was in the channel before the bot saw it: no join is ever reported for them.
    const members = roster({ userRole: 'user', tenantId: ZERO })
    expect(await members.conn.outsideMemberReason(CHANNEL)).toBeNull()
    expect(members.reads.filter((url) => url.includes('/pagedmembers'))).toHaveLength(1)
    expect(await members.conn.outsidePersonReason(BOB)).toBeNull()
    expect(await roster({ userRole: 'guest', tenantId: ZERO }).conn.outsideMemberReason(CHANNEL)).toBe('guestMember')
    const visitor = roster({ userRole: 'user', tenantId: OTHER_TENANT })
    expect(await visitor.conn.outsideMemberReason(CHANNEL)).toBe('externalMember')
    expect(await visitor.conn.outsidePersonReason(BOB)).toBe('externalMember')
    // A member whose role the roster does not report is nobody the platform vouched for.
    const unsaid = roster({})
    await expect(unsaid.conn.outsideMemberReason(CHANNEL)).rejects.toThrow(/standing/)
    await expect(unsaid.conn.outsidePersonReason(BOB)).rejects.toThrow(/standing/)
  })

  it('does not answer for a roster longer than five pages, and reads no further', async () => {
    let page = 0
    const { conn, reads } = connection((url) => {
      if (!url.includes('/pagedmembers')) return Response.json({})
      page += 1
      const members = Array.from({ length: 100 }, (_, i) => ({
        id: `29:member-${page}-${i}`,
        userRole: 'user',
        tenantId: ZERO
      }))
      return Response.json({ members, continuationToken: `page-${page + 1}` })
    })
    conn.noteMessage(post())
    await expect(conn.outsideMemberReason(CHANNEL)).rejects.toThrow(/more members/)
    expect(reads.filter((url) => url.includes('/pagedmembers'))).toHaveLength(5)
  })

  it('reads nothing for a conversation the bot has not seen', async () => {
    const { conn, reads } = connection(() => Response.json({ members: [] }))
    expect(await conn.listMembers(CHANNEL)).toEqual([])
    expect(reads).toEqual([])
  })
})
