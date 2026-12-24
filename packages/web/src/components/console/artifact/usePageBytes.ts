'use client'

// The bytes of the page a frame opens, read beside the frame: a failed read shows as a load problem, not as an error page inside it (artifacts.md §11.8).
import { useCallback } from 'react'
import { PORT_CACHE_BYTES, type PortServer, type PortServerFile } from '@/lib/artifact-content/port-server'
import { useLoaded, type Loaded } from './useLoadRetry'

/** `data` once the server holds `file`; a file too large for its cache is left to the frame. */
export function usePageBytes(server: PortServer, file: PortServerFile | undefined): Loaded<true> {
  const path = file && file.bytes <= PORT_CACHE_BYTES ? file.path : null
  const load = useCallback(async (): Promise<true> => {
    if (path !== null) await server.file(path)
    return true
  }, [server, path])
  return useLoaded(load)
}
