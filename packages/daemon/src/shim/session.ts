import { ShimChannel, type ShimRequestOptions } from './channels.js'
import type { ShimConnection } from './connection.js'
import type { ShimCapability, ShimEvent, ShimFeature } from './protocol.js'
import { parseShimFrame } from './protocol.js'

/**
 * A logical channel to one agent's sandbox that survives the physical connection.
 *
 * A runtime lives for hours; a shim connection does not. The shim closes at half the TTL and
 * the daemon dials a replacement — so
 * anything holding one `ShimConnection` for a runtime's lifetime is stranded on the first
 * ordinary renewal. This tracks the current connection instead, re-attaching when the same
 * launch rebinds and reporting a genuine loss when a NEW launch takes over.
 */
export class ShimSession {
  private channel?: ShimChannel
  private connection?: ShimConnection
  private readonly eventListeners = new Set<(event: ShimEvent) => void>()
  private readonly lostListeners = new Set<(reason: string) => void>()
  private readonly attachListeners = new Set<() => void>()
  private readonly dataListeners = new Set<(frame: Buffer) => void>()
  private closed = false
  private shimInstance?: string

  constructor(
    /** The launch's subject: the agent id, or `<agentId>/<session leaf>` for a confined session's own pod. */
    readonly agentId: string,
    readonly generation: number,
    private readonly timers: { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (h: unknown) => void }
  ) {}

  /**
   * Attach (or re-attach) the physical connection serving this launch.
   *
   * A rebind at the same generation is a renewal: in-flight requests are failed, because
   * their replies would have gone to a socket that no longer exists, but the session itself
   * continues and a caller can simply ask again. A different generation is a new launch, so
   * the session is finished rather than reused.
   */
  attach(connection: ShimConnection): void {
    if (this.closed) return
    // Idempotent for the SAME connection. `onFrame` only ever appends, and its listeners are
    // never removed, so re-attaching one would deliver every ACP chunk and event twice — and the
    // path that does it is ordinary: preparing a workspace binds the channel, then launching
    // binds it again and gets the same connection back.
    if (this.connection === connection) return
    if (connection.binding.generation !== this.generation) {
      this.lose(`superseded by generation ${connection.binding.generation}`)
      return
    }
    this.channel?.abort('shim channel renewed')
    this.connection = connection
    this.shimInstance = connection.shimInstance ?? this.shimInstance
    const channel = new ShimChannel(connection, connection.issuedCredential, this.timers)
    this.channel = channel
    connection.onFrame((text) => {
      if (channel.accept(text)) return
      const frame = parseShimFrame(text)
      if (frame?.type !== 'shim/event') return
      for (const listener of this.eventListeners) listener(frame)
    })
    connection.onData?.((frame) => {
      for (const listener of this.dataListeners) listener(frame)
    })
    // Announced AFTER the replacement is usable. A caller that had work in flight on the socket
    // just abandoned learns here that its delivery is no longer accounted for — the abort above
    // says a reply was lost, not whether the request itself ever landed.
    for (const listener of this.attachListeners) listener()
  }

  /** Whether another shim process answers than the one this session's streams live in; false when either is unnamed. */
  isOtherShimProcess(connection: ShimConnection): boolean {
    return (
      this.shimInstance !== undefined &&
      connection.shimInstance !== undefined &&
      this.shimInstance !== connection.shimInstance
    )
  }

  /** Report that this launch's channel is gone for good. */
  lose(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.channel?.abort(reason)
    this.channel = undefined
    this.connection = undefined
    for (const listener of this.lostListeners) listener(reason)
  }

  onEvent(listener: (event: ShimEvent) => void): void {
    this.eventListeners.add(listener)
  }

  onLost(listener: (reason: string) => void): void {
    this.lostListeners.add(listener)
  }

  /** Observe each (re)attach, including the routine half-TTL renewal. */
  onAttach(listener: () => void): void {
    this.attachListeners.add(listener)
  }

  /** Drop a subscription — the runtime it belonged to is gone, and a session outlives it. */
  offEvent(listener: (event: ShimEvent) => void): void {
    this.eventListeners.delete(listener)
  }

  /** Observe the shim's binary data frames, on whichever connection is attached. */
  onData(listener: (frame: Buffer) => void): void {
    this.dataListeners.add(listener)
  }

  offData(listener: (frame: Buffer) => void): void {
    this.dataListeners.delete(listener)
  }

  offAttach(listener: () => void): void {
    this.attachListeners.delete(listener)
  }

  isAttached(): boolean {
    return this.channel !== undefined
  }

  /**
   * Settle once a usable channel is in place, for a caller that means to retry what a renewal failed.
   *
   * Ordinarily this is already true when the rejection arrives — `attach` aborts the old channel
   * after binding the replacement — so this is the ordering guarantee, not a wait anyone expects
   * to spend time in. A launch that never rebinds rejects on the grace window rather than hanging
   * the retry behind a pod that is gone.
   */
  waitForAttach(timeoutMs: number): Promise<void> {
    if (this.isAttached()) return Promise.resolve()
    if (this.closed) return Promise.reject(new Error(`shim session for agent ${this.agentId} is closed`))
    return new Promise<void>((resolve, reject) => {
      const listener = (): void => {
        this.timers.clearTimeout(handle)
        this.offAttach(listener)
        resolve()
      }
      const handle = this.timers.setTimeout(() => {
        this.offAttach(listener)
        reject(new Error(`shim session for agent ${this.agentId} did not re-attach within ${timeoutMs}ms`))
      }, timeoutMs)
      this.onAttach(listener)
    })
  }

  hasCapability(capability: ShimCapability): boolean {
    return this.connection?.binding.grants.includes(capability) === true
  }

  /** Whether the attached connection's shim advertised `feature`. */
  hasFeature(feature: ShimFeature): boolean {
    return this.connection?.features?.includes(feature) === true
  }

  /** Whether the attached connection carries binary frames. */
  carriesData(): boolean {
    return this.connection?.sendData !== undefined
  }

  /** Send a binary frame on the attached connection; throws with none attached, and the caller re-sends on the next attach. */
  sendData(frame: Uint8Array): void {
    const send = this.connection?.sendData
    if (!send) throw new Error(`agent ${this.agentId} has no attached shim channel that carries binary frames`)
    send(frame)
  }

  request(capability: ShimCapability, payload: unknown, options?: ShimRequestOptions): Promise<unknown> {
    if (!this.channel) throw new Error(`agent ${this.agentId} has no attached shim channel`)
    return this.channel.request(capability, payload, options)
  }
}
