// The console's embedded viewer (computer-use.md §7, §10): signaling rides the relay; media goes direct, hole-punched, or via TURN.
import { z } from 'zod'

/** The desktop's viewer API prefix; the relay forwards only paths under it besides `/mcp`. */
export const COMPUTER_VIEWER_API_PREFIX = '/view/api/'

/** The browser's entry on a relay: `<relay>/cr/computers/<id>/view/api/<endpoint>` reaches the desktop's `/view/api/<endpoint>`. */
export const RELAY_COMPUTER_VIEW_ROUTE = '/cr/computers/:computerId/view/api/*'

/** A viewer request body is small JSON (an SDP, an input event); a frame response may be large. */
export const COMPUTER_VIEWER_MAX_REQUEST_BYTES = 64 * 1024

/** A viewer token lives this long, or less when its key runs out first; the console renews it at half-life. */
export const COMPUTER_VIEWER_TOKEN_TTL_MS = 120_000

/** How the browser reaches the desktop's media: ICE-lite host candidates, full ICE hole-punched through relay STUN, or TURN. */
export const COMPUTER_VIEWER_TRANSPORTS = ['direct', 'stun', 'turn'] as const
export type ComputerViewerTransport = (typeof COMPUTER_VIEWER_TRANSPORTS)[number]

/** One TURN server with coturn REST-API credentials (`<expiry>:<user>`, HMAC-SHA1 of the shared secret). */
export const ComputerIceServer = z
  .object({
    urls: z
      .array(
        z
          .string()
          .regex(/^turns?:/)
          .max(256)
      )
      .min(1)
      .max(4),
    username: z.string().min(1).max(256),
    credential: z.string().min(1).max(256)
  })
  .strict()
export type ComputerIceServer = z.infer<typeof ComputerIceServer>

/** The most TURN servers one viewer token or grant names. */
export const COMPUTER_ICE_SERVERS_MAX = 2

/** A relay's STUN address (`stun:<host>:<port>`, RFC 7064), which both peers ask for their public address. */
export const ComputerStunUrl = z
  .string()
  .max(256)
  .regex(/^stun:(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?$/, 'expected stun:<host>[:<port>]')

/** A relay's TURN address (`turn:` or `turns:` `<host>[:<port>][?transport=udp|tcp]`, RFC 7065), registered for viewer media. */
export const ComputerTurnUrl = z
  .string()
  .max(256)
  .regex(
    /^turns?:(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?(\?transport=(udp|tcp))?$/,
    'expected turn:<host>[:<port>][?transport=udp|tcp] or turns:'
  )

/** The most TURN URLs one relay registers, which is what one ICE server entry may carry. */
export const COMPUTER_TURN_URLS_MAX = 4

/** The most STUN servers one viewer token or grant names. */
export const COMPUTER_STUN_URLS_MAX = 2

/** Whether viewer media may hole-punch: the policy's explicit setting, else on only for a self-hosted Computer only its owner may watch. */
export const viewerPeerToPeerAllowed = (
  policy: { allowedMembers: readonly string[]; viewerPeerToPeer?: boolean | undefined },
  computer: { ownerUserId: string | null | undefined; kind: 'self-hosted' | 'managed' }
): boolean =>
  policy.viewerPeerToPeer ??
  // A managed Computer's editors may watch it too, so it is never owner-only by default.
  (computer.kind === 'self-hosted' && policy.allowedMembers.every((member) => member === computer.ownerUserId))

/** `POST /view/api/rtc/candidate` body: one browser candidate trickled to the desktop; null ends the browser's gathering. */
export const ComputerViewerCandidate = z.object({
  id: z.string().min(1).max(64),
  candidate: z
    .object({
      candidate: z.string().max(1024),
      sdpMid: z.string().max(64).nullish(),
      sdpMLineIndex: z.number().int().min(0).max(64).nullish()
    })
    .nullable()
})
export type ComputerViewerCandidate = z.infer<typeof ComputerViewerCandidate>

/** `POST /view/api/rtc/candidates` body: the desktop's candidates after the first `after` the browser already has. */
export const ComputerViewerCandidatesRequest = z.object({
  id: z.string().min(1).max(64),
  after: z.number().int().min(0).max(1000).default(0)
})
export type ComputerViewerCandidatesRequest = z.infer<typeof ComputerViewerCandidatesRequest>

/** `POST /view/api/rtc/offer` body; absent means `direct`. */
export const ComputerViewerOfferRequest = z.object({
  transport: z.enum(COMPUTER_VIEWER_TRANSPORTS).optional(),
  browser: z
    .object({
      maxWidth: z.number().int().min(64).max(2048).default(1280),
      maxHeight: z.number().int().min(64).max(2048).default(1024)
    })
    .optional()
})
export type ComputerViewerOfferRequest = z.infer<typeof ComputerViewerOfferRequest>

const BrowserAddress = z.string().trim().min(1).max(4096)
export const BrowserBarAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('open'), url: BrowserAddress }),
  z.object({ action: z.literal('navigate'), url: BrowserAddress }),
  z.object({ action: z.enum(['back', 'forward', 'reload']) }),
  z.object({ action: z.enum(['select', 'close']), pageId: z.string().min(1).max(64) }),
  z.object({ action: z.literal('dialog'), accept: z.boolean(), text: z.string().max(4096).optional() })
])
export type BrowserBarAction = z.infer<typeof BrowserBarAction>

export interface BrowserViewerStatus {
  available: boolean
  running: boolean
  pages: { id: string; title: string; url: string }[]
  frontPageId: string | null
  dialog: { type: string; message: string; defaultPrompt: string } | null
}

// A binary browser frame chunk starts with ACBF, a big-endian frame id, chunk index and chunk count.
export const COMPUTER_BROWSER_FRAME_HEADER_BYTES = 12
export const COMPUTER_BROWSER_FRAME_CHUNK_BYTES = 16 * 1024

/** The desktop's last word on a viewer DataChannel before it closes the session; the viewer reconnects or ends. */
export const ComputerViewerClosed = z.object({
  type: z.literal('closed'),
  reason: z.enum(['token', 'heartbeat', 'transport', 'unanswered', 'stopped'])
})
export type ComputerViewerClosed = z.infer<typeof ComputerViewerClosed>

/** A fresh viewer token sent over the DataChannel before the old one lapses; the session closes without one. */
export const ComputerViewerRenewal = z.object({ type: z.literal('auth'), token: z.string().min(1).max(4096) })
export type ComputerViewerRenewal = z.infer<typeof ComputerViewerRenewal>

const RELAY_DAEMON_PATH_SUFFIX = '/rd/ws'

/** The viewer API base on a relay, from either its public origin or a roster `/rd/ws` address. */
export function relayComputerViewBase(relayUrl: string, computerId: string): string {
  const url = new URL(relayUrl)
  const prefix = url.pathname.endsWith(RELAY_DAEMON_PATH_SUFFIX)
    ? url.pathname.slice(0, -RELAY_DAEMON_PATH_SUFFIX.length)
    : url.pathname.replace(/\/+$/, '')
  if (url.protocol === 'ws:') url.protocol = 'http:'
  if (url.protocol === 'wss:') url.protocol = 'https:'
  url.pathname = `${prefix}/cr/computers/${encodeURIComponent(computerId)}/view/api`
  url.search = ''
  url.hash = ''
  return url.toString()
}

/** The viewer API base for one desktop: the main one at the relay base, an agent desktop under `/d/<id>` (computer-use.md §3.9). */
export function computerViewerBase(relayUrl: string, computerId: string, desktop?: string | null): string {
  const base = relayComputerViewBase(relayUrl, computerId)
  return desktop && desktop !== 'main' ? `${base}/d/${encodeURIComponent(desktop)}` : base
}

/** A viewer asks for a fresh token at this share of the grant's lifetime, timed from `expiresInMs` since a client clock may be off. */
export const COMPUTER_VIEWER_RENEW_FRACTION = 0.5
export const COMPUTER_VIEWER_RENEW_MIN_MS = 5_000
/** How long a viewer waits before retrying a renewal that failed for a reason other than the end of the viewing. */
export const COMPUTER_VIEWER_RENEW_RETRY_MS = 10_000

/** When to renew a grant that lives `expiresInMs`, in whole milliseconds. */
export function viewerRenewalDelayMs(expiresInMs: number): number {
  return Math.max(COMPUTER_VIEWER_RENEW_MIN_MS, Math.floor(expiresInMs * COMPUTER_VIEWER_RENEW_FRACTION))
}

/** What a failed renewal means: 403/404/409 end the viewing (removed, revoked, offline), anything else is retried; a client's own sign-in failing (401) is its HTTP layer's to handle first. */
export function viewerRenewalFailure(status: number | undefined): 'terminate' | 'retry' {
  return status === 403 || status === 404 || status === 409 ? 'terminate' : 'retry'
}

/** What decides a viewer's WebRTC ladder: the grant's media and the desktop's `status.webrtc`. */
export interface ViewerLadderInput {
  grant: { stunUrls?: readonly string[]; iceServers: readonly unknown[]; directMedia?: boolean }
  webrtc: { unavailable?: string | null; stun?: boolean; turn?: boolean } | null | undefined
  /** The Browser view, which a desktop's own capture being unavailable does not stop (only `disabled` does). */
  browser?: boolean
}

/** The transports to try in order, or why there is no WebRTC; `turnMissing` notes a ladder cut short for want of TURN. */
export interface ViewerLadder {
  unavailable: string | null
  transports: ComputerViewerTransport[]
  turnMissing: boolean
}

/** How long each ladder step may take to connect before the next is tried. */
export const COMPUTER_VIEWER_LADDER_TIMEOUTS_MS: Readonly<Record<ComputerViewerTransport, number>> = {
  direct: 6_000,
  stun: 8_000,
  turn: 12_000
}

/** The media ladder (mobile-computer-viewer.md §4.2): hole punching or direct first, then TURN, then the caller's screenshots. */
export function viewerLadder({ grant, webrtc, browser = false }: ViewerLadderInput): ViewerLadder {
  const unavailable = browser && webrtc?.unavailable !== 'disabled' ? null : (webrtc?.unavailable ?? null)
  if (unavailable) return { unavailable, transports: [], turnMissing: false }
  // With relay STUN, one full-ICE attempt covers both: ICE checks host pairs first, then punched ones.
  const punch = (grant.stunUrls?.length ?? 0) > 0 && webrtc?.stun === true
  const turn = grant.iceServers.length > 0 && webrtc?.turn === true
  // A desktop without reachable UDP (a managed computer's pod) skips the direct attempt when TURN can carry it.
  const first: ComputerViewerTransport | null = punch ? 'stun' : grant.directMedia === false && turn ? null : 'direct'
  const transports: ComputerViewerTransport[] = [...(first ? [first] : []), ...(turn ? (['turn'] as const) : [])]
  return { unavailable: null, transports, turnMissing: !turn }
}

const BROWSER_FRAME_MAGIC = 0x41434246
const BROWSER_FRAME_MAX_CHUNKS = 1024

/** Reassembles Browser view frames from DataChannel packets: an `ACBF` header (frame id, chunk index, chunk count) and a JPEG slice. */
export class BrowserFrameAssembler {
  private frame: { id: number; count: number; chunks: Uint8Array[] } | undefined

  /** One binary packet; the frame's chunks once its last one arrives, else null. Out-of-order or malformed packets are dropped. */
  push(packet: Uint8Array): Uint8Array[] | null {
    if (
      packet.byteLength <= COMPUTER_BROWSER_FRAME_HEADER_BYTES ||
      packet.byteLength > COMPUTER_BROWSER_FRAME_CHUNK_BYTES
    )
      return null
    const header = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)
    if (header.getUint32(0) !== BROWSER_FRAME_MAGIC) return null
    const id = header.getUint32(4)
    const index = header.getUint16(8)
    const count = header.getUint16(10)
    if (count === 0 || count > BROWSER_FRAME_MAX_CHUNKS) return null
    if (index === 0) this.frame = { id, count, chunks: [] }
    const frame = this.frame
    if (!frame || frame.id !== id || frame.count !== count || index !== frame.chunks.length) return null
    frame.chunks.push(packet.slice(COMPUTER_BROWSER_FRAME_HEADER_BYTES))
    if (frame.chunks.length < count) return null
    this.frame = undefined
    return frame.chunks
  }
}
