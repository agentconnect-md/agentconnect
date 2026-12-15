import { randomBytes } from 'node:crypto'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it } from 'vitest'
import { signComputerChannelToken, type ComputerChannelTokenClaims } from '@agentconnect.md/protocol/computer'
import { COMPUTER_MEETING_TOOLS, MeetingAudio, MeetingStatus } from '@agentconnect.md/protocol/meetings'
import { Computer } from '../computer.js'
import { ChannelAuthority } from '../cp/authority.js'
import { channelPrincipal, createRelayedMcpHandler } from '../mcp-access.js'
import { FakeDriver, testConfig } from '../testing.js'
import { createComputerMcpServer } from '../tools.js'
import { harness } from './testing.js'
import { meetingAware } from './tools.js'

const COMPUTER = '00000000-0000-4000-8000-000000000001'
const AGENT = '00000000-0000-4000-8000-0000000000bb'
const MEETING = '00000000-0000-4000-8000-00000000aaaa'
const OTHER_MEETING = '00000000-0000-4000-8000-00000000bbbb'
const key = randomBytes(32)
const keyId = '1760000000000'
const MEETING_TOOLS = COMPUTER_MEETING_TOOLS.map((tool) => tool.name)

const stops: Array<() => void> = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

// The desktop's `/mcp` as the relay reaches it, with a meeting manager whose joins the test drives.
function desktop() {
  const authority = new ChannelAuthority({ registered: true })
  stops.push(() => authority.close())
  authority.syncClock(new Date().toISOString())
  authority.accept({
    keyId,
    key: key.toString('base64url'),
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 300_000).toISOString()
  })
  const computer = new Computer({ driver: new FakeDriver(), config: testConfig({ actionScreenshot: false }) })
  const meetings = harness({ audio: true })
  const handle = createRelayedMcpHandler({
    authenticate: (header) => channelPrincipal(header, authority, () => COMPUTER),
    createMcpServer: meetingAware(
      ({ client, viewOnly }) => createComputerMcpServer({ computer, client, viewOnly }),
      meetings.meetings
    ),
    log: () => undefined
  })
  const fetchVia: typeof fetch = async (_input, init) => {
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, name) => (headers[name] = value))
    const res = await handle({
      method: (init?.method ?? 'GET') as 'GET' | 'POST' | 'DELETE',
      path: '/mcp',
      headers,
      ...(init?.body ? { body: Buffer.from(String(init.body)).toString('base64') } : {})
    })
    return new Response(res.body ? Buffer.from(res.body, 'base64') : null, { status: res.status, headers: res.headers })
  }
  const connect = async (claims: Partial<ComputerChannelTokenClaims> = {}) => {
    const now = Date.now()
    const token = signComputerChannelToken(
      {
        aud: 'mcp',
        cmp: COMPUTER,
        kid: keyId,
        iat: now,
        exp: now + 120_000,
        ses: 'sess-1',
        agt: AGENT,
        mode: 'control',
        ...claims
      },
      key
    )
    const client = new Client({ name: 'agent-daemon', version: '0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://relay.invalid/cr/computers/x/mcp'), {
        fetch: fetchVia,
        requestInit: { headers: { authorization: `Bearer ${token}` } }
      })
    )
    stops.push(() => void client.close())
    return client
  }
  return { connect, ...meetings }
}

const text = (result: Awaited<ReturnType<Client['callTool']>>) =>
  JSON.parse((result.content as { text: string }[])[0]!.text) as Record<string, unknown>

describe('computer-meeting-v1 tools (meeting-notetaker.md §4.1)', () => {
  it('lists the meeting tools to a meeting token alone, and nothing else to it', async () => {
    const { connect } = desktop()
    const meeting = await connect({ mtg: MEETING })
    expect((await meeting.listTools()).tools.map((tool) => tool.name).sort()).toEqual([...MEETING_TOOLS].sort())
    // A meeting token that also claims a tier still gets no shell, files, browser or desktop tool.
    const greedy = await connect({ mtg: MEETING, sh: 'on', fs: 'read-write', br: true })
    expect((await greedy.listTools()).tools.map((tool) => tool.name).sort()).toEqual([...MEETING_TOOLS].sort())
    await expect(greedy.callTool({ name: 'computer_screenshot', arguments: {} })).rejects.toThrow(/not found/)

    const session = await connect()
    const tools = (await session.listTools()).tools.map((tool) => tool.name)
    expect(tools).toContain('computer_screenshot')
    for (const name of MEETING_TOOLS) expect(tools).not.toContain(name)
  })

  it('starts, reads and leaves the meeting the token names, as its agent session', async () => {
    const { connect, joins, records } = desktop()
    const client = await connect({ mtg: MEETING })
    const chatLine = "I'm Ada's notetaker agent, transcribing this meeting"
    const args = { meetingId: MEETING, code: 'abc-defg-hij', displayName: 'Notetaker', chatLine }
    const started = await client.callTool({ name: 'meeting_start', arguments: args })
    // The agent's daemon reads the status from structuredContent, or from the first text block.
    expect(MeetingStatus.parse(started.structuredContent)).toEqual({
      meetingId: MEETING,
      state: 'joining',
      attempts: 1
    })
    expect(MeetingStatus.parse(text(started))).toEqual(started.structuredContent)
    expect(text(await client.callTool({ name: 'meeting_start', arguments: args }))).toMatchObject({ state: 'joining' })
    expect(joins).toHaveLength(1)
    joins[0]!.emit({ state: 'in_call' })
    await new Promise((resolve) => setImmediate(resolve))
    expect(joins[0]!.chats).toEqual([chatLine])
    expect(text(await client.callTool({ name: 'meeting_state', arguments: { meetingId: MEETING } }))).toMatchObject({
      state: 'in_call'
    })
    expect(text(await client.callTool({ name: 'meeting_leave', arguments: { meetingId: MEETING } }))).toMatchObject({
      state: 'ended'
    })
    expect(records.map((record) => record.tool)).toEqual(['meeting_join', 'meeting_leave'])
    expect(records[0]).toMatchObject({ client: `${AGENT}/sess-1`, agentId: AGENT, sessionId: 'sess-1' })
  })

  it('pages the audio of the meeting the token names, as structured content', async () => {
    const { connect, joins, audios } = desktop()
    const client = await connect({ mtg: MEETING })
    await client.callTool({
      name: 'meeting_start',
      arguments: { meetingId: MEETING, code: 'abc-defg-hij', displayName: 'Notetaker' }
    })
    joins[0]!.emit({ state: 'in_call' })
    for (const seq of [1, 2, 3, 4]) audios[0]!.chunk(seq)
    const read = async (after: number) =>
      MeetingAudio.parse(
        (await client.callTool({ name: 'meeting_audio', arguments: { meetingId: MEETING, after } })).structuredContent
      )
    expect((await read(0)).chunks.map((chunk) => chunk.seq)).toEqual([1, 2, 3])
    expect(await read(3)).toMatchObject({ chunks: [{ seq: 4, mime: 'audio/ogg' }], final: false })
    await client.callTool({ name: 'meeting_leave', arguments: { meetingId: MEETING } })
    expect(await read(4)).toEqual({ meetingId: MEETING, chunks: [], captions: [], final: true })
    const bad = await client.callTool({ name: 'meeting_audio', arguments: { meetingId: MEETING, after: -1 } })
    expect(bad.isError).toBe(true)
  })

  it("refuses a call for any meeting but the token's", async () => {
    const { connect, joins } = desktop()
    const client = await connect({ mtg: MEETING })
    const refused = await client.callTool({
      name: 'meeting_start',
      arguments: { meetingId: OTHER_MEETING, code: 'abc-defg-hij', displayName: 'Notetaker' }
    })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatchObject({ error: 'computer_unavailable' })
    expect(joins).toHaveLength(0)
    const read = await client.callTool({ name: 'meeting_state', arguments: { meetingId: OTHER_MEETING } })
    expect(read.isError).toBe(true)
    const left = await client.callTool({ name: 'meeting_leave', arguments: { meetingId: OTHER_MEETING } })
    expect(left.isError).toBe(true)
    const audio = await client.callTool({ name: 'meeting_audio', arguments: { meetingId: OTHER_MEETING, after: 0 } })
    expect(audio.isError).toBe(true)
    expect(text(audio)).toMatchObject({ error: 'computer_unavailable' })
  })

  it('refuses a call to a meeting tool from a token that names no meeting', async () => {
    const { connect, joins } = desktop()
    const client = await connect()
    await expect(
      client.callTool({
        name: 'meeting_start',
        arguments: { meetingId: MEETING, code: 'abc-defg-hij', displayName: 'Notetaker' }
      })
    ).rejects.toThrow(/not found/)
    await expect(
      client.callTool({ name: 'meeting_audio', arguments: { meetingId: MEETING, after: 0 } })
    ).rejects.toThrow(/not found/)
    expect(joins).toHaveLength(0)
  })
})
