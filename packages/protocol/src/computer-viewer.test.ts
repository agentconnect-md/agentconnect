import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  BrowserFrameAssembler,
  ComputerViewerClosed,
  COMPUTER_BROWSER_FRAME_CHUNK_BYTES,
  COMPUTER_VIEWER_LADDER_TIMEOUTS_MS,
  COMPUTER_VIEWER_RENEW_RETRY_MS,
  ComputerStunUrl,
  computerViewerBase,
  relayComputerViewBase,
  viewerLadder,
  viewerPeerToPeerAllowed,
  viewerRenewalDelayMs,
  viewerRenewalFailure
} from './computer-viewer.js'

// The shared vectors the mobile app's Dart port checks too (mobile-computer-viewer.md §4.2).
const vectors = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`../test-vectors/computer-viewer/${name}`, import.meta.url), 'utf8')) as T

const ID = '00000000-0000-4000-8000-000000000001'

describe('relayComputerViewBase', () => {
  it('builds the viewer API base from a public origin or a roster address', () => {
    expect(relayComputerViewBase('https://relay.example.com', ID)).toBe(
      `https://relay.example.com/cr/computers/${ID}/view/api`
    )
    expect(relayComputerViewBase('https://relay.example.com/', ID)).toBe(
      `https://relay.example.com/cr/computers/${ID}/view/api`
    )
    expect(relayComputerViewBase('wss://relay.example.com/i/relay-2/rd/ws?x=1', ID)).toBe(
      `https://relay.example.com/i/relay-2/cr/computers/${ID}/view/api`
    )
    expect(relayComputerViewBase('ws://127.0.0.1:8090/rd/ws', ID)).toBe(
      `http://127.0.0.1:8090/cr/computers/${ID}/view/api`
    )
  })
})

describe('viewerPeerToPeerAllowed', () => {
  it('follows an explicit setting, and otherwise allows hole punching only while just the owner may watch', () => {
    const own = { ownerUserId: 'owner', kind: 'self-hosted' as const }
    expect(viewerPeerToPeerAllowed({ allowedMembers: [] }, own)).toBe(true)
    expect(viewerPeerToPeerAllowed({ allowedMembers: ['owner'] }, own)).toBe(true)
    expect(viewerPeerToPeerAllowed({ allowedMembers: ['owner', 'peer'] }, own)).toBe(false)
    expect(viewerPeerToPeerAllowed({ allowedMembers: ['owner', 'peer'], viewerPeerToPeer: true }, own)).toBe(true)
    expect(viewerPeerToPeerAllowed({ allowedMembers: ['owner'], viewerPeerToPeer: false }, own)).toBe(false)
  })

  it('defaults off for a managed Computer, whose editors may watch too, unless the policy turns it on', () => {
    const managed = { ownerUserId: 'owner', kind: 'managed' as const }
    expect(viewerPeerToPeerAllowed({ allowedMembers: ['owner'] }, managed)).toBe(false)
    expect(viewerPeerToPeerAllowed({ allowedMembers: ['owner'], viewerPeerToPeer: true }, managed)).toBe(true)
  })
})

describe('ComputerStunUrl', () => {
  it('takes a stun: host with an optional port and nothing else', () => {
    for (const ok of ['stun:stun-0.example.com:3478', 'stun:203.0.113.4', 'stun:[2001:db8::1]:3478']) {
      expect(ComputerStunUrl.safeParse(ok).success).toBe(true)
    }
    for (const bad of [
      'turn:turn.example.com:3478',
      'stun:',
      'stun:host:3478?transport=udp',
      'stuns:host',
      'stun:a b'
    ]) {
      expect(ComputerStunUrl.safeParse(bad).success).toBe(false)
    }
  })
})

describe('shared viewer vectors', () => {
  it('relay-base.json: the viewer API base for each relay address and desktop', () => {
    const { cases } = vectors<{
      cases: { name: string; relayUrl: string; computerId: string; desktop: string | null; base: string }[]
    }>('relay-base.json')
    for (const c of cases) expect(computerViewerBase(c.relayUrl, c.computerId, c.desktop), c.name).toBe(c.base)
  })

  it('renewal.json: when to renew and what a failed renewal means', () => {
    const { retryMs, delays, failures } = vectors<{
      retryMs: number
      delays: { expiresInMs: number; delayMs: number }[]
      failures: { status: number | null; outcome: 'terminate' | 'retry' }[]
    }>('renewal.json')
    expect(COMPUTER_VIEWER_RENEW_RETRY_MS).toBe(retryMs)
    for (const d of delays) expect(viewerRenewalDelayMs(d.expiresInMs), String(d.expiresInMs)).toBe(d.delayMs)
    for (const f of failures) expect(viewerRenewalFailure(f.status ?? undefined), String(f.status)).toBe(f.outcome)
  })

  it('ladder.json: the WebRTC transports in order, or why there is no WebRTC', () => {
    const { timeoutsMs, cases } = vectors<{
      timeoutsMs: Record<string, number>
      cases: {
        name: string
        grant: { stunUrls: string[]; iceServers: unknown[]; directMedia: boolean }
        webrtc: { unavailable: string | null; stun: boolean; turn: boolean } | null
        browser: boolean
        unavailable: string | null
        transports: string[]
        turnMissing: boolean
      }[]
    }>('ladder.json')
    expect(COMPUTER_VIEWER_LADDER_TIMEOUTS_MS).toEqual(timeoutsMs)
    for (const c of cases) {
      expect(viewerLadder({ grant: c.grant, webrtc: c.webrtc, browser: c.browser }), c.name).toEqual({
        unavailable: c.unavailable,
        transports: c.transports,
        turnMissing: c.turnMissing
      })
    }
  })

  it('browser-frame-chunks.json: the frames reassembled from DataChannel packets', () => {
    const { chunkBytes, cases } = vectors<{
      chunkBytes: number
      cases: { name: string; packets: string[]; frames: string[] }[]
    }>('browser-frame-chunks.json')
    expect(COMPUTER_BROWSER_FRAME_CHUNK_BYTES).toBe(chunkBytes)
    for (const c of cases) {
      const assembler = new BrowserFrameAssembler()
      const frames: string[] = []
      for (const packet of c.packets) {
        const chunks = assembler.push(Uint8Array.from(Buffer.from(packet, 'hex')))
        if (chunks) frames.push(Buffer.concat(chunks).toString('hex'))
      }
      expect(frames, c.name).toEqual(c.frames)
    }
  })
})

describe('ComputerViewerClosed', () => {
  it('names why the desktop closed a viewer session', () => {
    expect(ComputerViewerClosed.parse({ type: 'closed', reason: 'token' })).toEqual({ type: 'closed', reason: 'token' })
    expect(ComputerViewerClosed.safeParse({ type: 'closed', reason: 'other' }).success).toBe(false)
    expect(ComputerViewerClosed.safeParse({ seq: 1, ok: true }).success).toBe(false)
  })
})
