'use client'

// One revision's content frame (artifacts.md §5.5): the shim framed on its origin, handed ports bound to the revision, heard only from that frame.
import { useEffect, useRef, useState, type RefObject } from 'react'
import type { PortServer } from '@/lib/artifact-content/port-server'
import type { ShimToConsole } from '@/lib/artifact-content/protocol'
import { readShimMessage, SHIM_READY_MS } from '@/lib/artifact-content/viewer-path'

/** What a frame's owner hears: everything but the port handshake. */
export type ShimFrameMessage = Exclude<ShimToConsole, { t: 'ready' } | { t: 'need-port' }>

export function useShimFrame(options: {
  origin: string
  server: PortServer
  /** The path the nested frame opens, read when the shim says ready, so a reloaded shim reopens the page shown. */
  entry: () => string
  onMessage: (message: ShimFrameMessage) => void
  /** The shim did not say ready in time. */
  onTimeout: () => void
  /** No frame is mounted, so nothing is listened for. */
  disabled?: boolean
}): { frame: RefObject<HTMLIFrameElement | null>; ready: boolean } {
  const { origin, server, disabled = false } = options
  const frame = useRef<HTMLIFrameElement | null>(null)
  const [ready, setReady] = useState(false)
  const latest = useRef(options)
  useEffect(() => {
    latest.current = options
  })

  useEffect(() => {
    if (disabled) return
    const timer = window.setTimeout(() => latest.current.onTimeout(), SHIM_READY_MS)
    const send = (message: { t: 'port'; entry?: string }) =>
      frame.current?.contentWindow?.postMessage(message, origin, [server.port()])
    const listener = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow || event.origin !== origin) return
      const message = readShimMessage(event.data)
      if (!message) return
      if (message.t === 'ready') {
        window.clearTimeout(timer)
        setReady(true)
        send({ t: 'port', entry: latest.current.entry() })
      } else if (message.t === 'need-port') send({ t: 'port' })
      else latest.current.onMessage(message)
    }
    window.addEventListener('message', listener)
    return () => {
      window.removeEventListener('message', listener)
      window.clearTimeout(timer)
    }
  }, [disabled, origin, server])

  return { frame, ready }
}
