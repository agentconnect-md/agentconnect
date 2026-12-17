import { describe, expect, it } from 'vitest'
import { createObjectStore } from './object-store.js'

const TIMEOUT_MS = 100
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A store whose GET body sends `chunks`, waiting `gaps[i]` ms before each, and errors when the request is aborted. */
function slowStore(gaps: number[]) {
  const fetch = (async (_url: string, init: RequestInit) => {
    const signal = init.signal!
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        signal.addEventListener('abort', () => controller.error(signal.reason))
        for (const gap of gaps) {
          await sleep(gap)
          if (signal.aborted) return
          controller.enqueue(new TextEncoder().encode('x'))
        }
        controller.close()
      }
    })
    return new Response(body, { status: 200 })
  }) as typeof globalThis.fetch
  return createObjectStore({
    endpoint: 'https://s3.example.test',
    bucket: 'meetings',
    region: 'us-east-1',
    prefix: 'meetings/',
    credentialsFile: 'creds',
    readFile: () => JSON.stringify({ accessKeyId: 'a', secretAccessKey: 'b' }),
    fetch,
    requestTimeoutMs: TIMEOUT_MS
  })
}

describe('a streaming GET', () => {
  it('finishes a body that keeps flowing past the request timeout', async () => {
    const res = await slowStore([40, 40, 40, 40, 40]).get('org/m/audio-1.ogg')
    expect(await res.text()).toBe('xxxxx')
  })

  it('aborts a body that stalls longer than the timeout', async () => {
    const res = await slowStore([10, TIMEOUT_MS * 3]).get('org/m/audio-1.ogg')
    await expect(res.text()).rejects.toThrow()
  })
})
