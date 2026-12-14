// mobile-push.md §2.1: a webchat session's snapshot says when its own agent last posted, so a silent turn never reads unread.
import { describe, expect, it, vi } from 'vitest'
import type { EventSession } from '@agentconnect.md/protocol'
import { SessionMetadataOutbox, type SessionMetadataHost } from '../src/store/session-metadata-outbox.js'
import { sessionKey } from '../src/store/local-store.js'
import { appendChatTextRow } from '../src/session/chat-transcript.js'
import { openTestStore } from './store-support.js'

const A = 'a0a0a0a0-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'b0b0b0b0-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CHAT = '11111111-1111-4111-8111-111111111111'
const THREAD = `webchat:${CHAT}`
const NOW = Date.parse('2026-12-07T11:41:50.000Z')

async function world() {
  const store = await openTestStore()
  const sent: EventSession[] = []
  const cp = { state: 'READY', supportsServerFeature: () => false, emitEventSession: (e: EventSession) => sent.push(e) }
  const host: SessionMetadataHost = {
    store: () => store,
    warn: vi.fn(),
    debug: vi.fn(),
    clock: () => ({ now: () => NOW, setTimeout, clearTimeout }) as never,
    daemonId: () => 'd1',
    controlPlaneConfigured: () => true,
    draining: () => false,
    cpClient: () => cp as never,
    agents: () => new Map([A, B].map((id) => [id, { id } as never])),
    servesAgent: () => true,
    sessionLink: (id) => `https://console.example.test/sessions/${id}`,
    sessionThreadUrl: () => undefined
  }
  const outbox = new SessionMetadataOutbox(host)
  const member = async (agentId: string, platform = 'webchat', channel = CHAT, thread = THREAD) => {
    const key = sessionKey(platform, channel, thread, agentId)
    await store.upsertSession({
      key,
      agentId,
      platform,
      channel,
      thread,
      acpSessionId: `acp-${agentId}`,
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: NOW
    })
    return { key, agentId, platform, channel, outward: await store.ensureOutwardSessionId(key, agentId, NOW) }
  }
  const report = async (s: Awaited<ReturnType<typeof member>>) => {
    await outbox.emitSessionMetadataSnapshot({
      sessionId: `acp-${s.agentId}`,
      sessionKey: s.key,
      agentId: s.agentId,
      phase: 'plan',
      platform: s.platform,
      channel: s.channel
    })
    return sent.at(-1)!
  }
  /** A post fanned to every member, as the author's commit and the peers' context copies record it. */
  const post = async (sender: string, at: number, members: Awaited<ReturnType<typeof member>>[]) => {
    for (const m of members)
      await appendChatTextRow(store, CHAT, THREAD, String(at), {
        sender,
        text: `post at ${at}`,
        postId: `post-${sender}-${at}`,
        admission: { agentId: m.agentId, sessionKey: m.key }
      })
  }
  return { store, outbox, member, report, post }
}

describe('a webchat snapshot reports its agent’s last reply', () => {
  it('names the replying member’s post and none for a member that only received it', async () => {
    const w = await world()
    const a = await w.member(A)
    const b = await w.member(B)
    const asked = Date.parse('2026-12-07T11:40:40.596Z')
    const replied = Date.parse('2026-12-07T11:41:49.010Z')
    await w.post('user-1', asked, [a, b])
    await w.post(A, replied, [a, b])
    expect((await w.report(a)).lastReplyAt).toBe(new Date(replied).toISOString())
    expect((await w.report(b)).lastReplyAt).toBeNull()
    // B's own earlier reply is its last one, however much later A's lands.
    await w.post(B, asked - 60_000, [a, b])
    expect((await w.report(b)).lastReplyAt).toBe(new Date(asked - 60_000).toISOString())
    w.outbox.dispose()
    await w.store.close()
  })

  it('still names a reply after more than 500 later rows from others', async () => {
    const w = await world()
    const a = await w.member(A)
    const replied = Date.parse('2026-12-07T11:41:49.010Z')
    await w.post(A, replied, [a])
    for (let i = 1; i <= 501; i++) await w.post('user-1', replied + i, [a])
    expect((await w.report(a)).lastReplyAt).toBe(new Date(replied).toISOString())
    w.outbox.dispose()
    await w.store.close()
  })

  it('reads the reply time from the session row, walking the conversation once at most', async () => {
    const w = await world()
    const a = await w.member(A)
    const b = await w.member(B)
    const walk = vi.spyOn(w.store, 'lastReplyEventTimeUs')
    const first = Date.parse('2026-12-07T11:41:49.010Z')
    await w.post(A, first, [a, b])
    // A's post stamped its row; B's row was never stamped, so its first read walks and records none.
    expect((await w.report(a)).lastReplyAt).toBe(new Date(first).toISOString())
    expect((await w.report(b)).lastReplyAt).toBeNull()
    expect(walk).toHaveBeenCalledTimes(1)
    expect(Number((await w.store.getSession(b.key))?.lastReplyUs)).toBe(0)
    const later = first + 5_000
    await w.post(B, later, [a, b])
    await w.post(A, later + 1_000, [a, b])
    expect((await w.report(b)).lastReplyAt).toBe(new Date(later).toISOString())
    expect((await w.report(a)).lastReplyAt).toBe(new Date(later + 1_000).toISOString())
    expect(walk).toHaveBeenCalledTimes(1)
    w.outbox.dispose()
    await w.store.close()
  })

  it('finds a reply posted before its session row existed', async () => {
    const w = await world()
    const replied = Date.parse('2026-12-07T11:41:49.010Z')
    await appendChatTextRow(w.store, CHAT, THREAD, String(replied), { sender: A, text: 'early', postId: 'early' })
    const a = await w.member(A)
    expect((await w.report(a)).lastReplyAt).toBe(new Date(replied).toISOString())
    w.outbox.dispose()
    await w.store.close()
  })

  it('stamps a reply admitted to the session from a thread of its own', async () => {
    const w = await world()
    const a = await w.member(A)
    expect((await w.report(a)).lastReplyAt).toBeNull()
    const replied = Date.parse('2026-12-07T11:41:49.010Z')
    await appendChatTextRow(w.store, CHAT, '22222222-2222-4222-8222-222222222222', String(replied), {
      sender: A,
      text: 'in a thread',
      postId: 'threaded',
      admission: { agentId: A, sessionKey: a.key }
    })
    expect((await w.report(a)).lastReplyAt).toBe(new Date(replied).toISOString())
    w.outbox.dispose()
    await w.store.close()
  })

  it('reports nothing for another platform', async () => {
    const w = await world()
    const slack = await w.member(A, 'slack', 'C1', 'T1')
    expect(await w.report(slack)).not.toHaveProperty('lastReplyAt')
    w.outbox.dispose()
    await w.store.close()
  })
})
