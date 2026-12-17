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

/** A store whose requests `answer` serves, recording each URL. */
function fakeStore(answer: (url: URL) => Response) {
  const urls: URL[] = []
  const fetch = (async (input: string) => {
    const url = new URL(input)
    urls.push(url)
    return answer(url)
  }) as typeof globalThis.fetch
  const store = createObjectStore({
    endpoint: 'https://s3.example.test',
    bucket: 'shared',
    region: 'us-east-1',
    prefix: 'meetings/',
    credentialsFile: 'creds',
    readFile: () => JSON.stringify({ accessKeyId: 'a', secretAccessKey: 'b' }),
    fetch
  })
  return { store, urls }
}

describe('a listing and the lifecycle read (§10.4)', () => {
  it('lists every key under a meeting across pages, relative to the service prefix', async () => {
    const { store, urls } = fakeStore((url) => {
      const page = url.searchParams.get('continuation-token')
      const xml = page
        ? '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>meetings/org/m/transcript.json</Key></Contents></ListBucketResult>'
        : '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t&amp;2</NextContinuationToken><Contents><Key>meetings/org/m/audio-1.ogg</Key></Contents><Contents><Key>meetings/org/m/parts/audio-1/00001</Key></Contents></ListBucketResult>'
      return new Response(xml, { status: 200 })
    })
    expect(await store.list('org/m/')).toEqual([
      'org/m/audio-1.ogg',
      'org/m/parts/audio-1/00001',
      'org/m/transcript.json'
    ])
    expect(urls.map((url) => url.pathname)).toEqual(['/shared/', '/shared/'])
    expect(urls[0]!.searchParams.get('prefix')).toBe('meetings/org/m/')
    expect(urls[0]!.searchParams.get('list-type')).toBe('2')
    expect(urls[1]!.searchParams.get('continuation-token')).toBe('t&2')
    await expect(store.list('../x/')).rejects.toThrow('bad object prefix')
  })

  it('throws on a page cut short or without its pagination state, never answering empty', async () => {
    const pages = [
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>meetings/org/m/aud',
      '<ListBucketResult><Contents><Key>meetings/org/m/audio-1.ogg</Key></Contents></ListBucketResult>',
      '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>'
    ]
    const { store } = fakeStore(() => new Response(pages.shift()!, { status: 200 }))
    for (let i = 0; i < 3; i++) await expect(store.list('org/m/')).rejects.toThrow('list failed')
  })

  it("reads the bucket's lifecycle, null when it has none, and throws on a refusal", async () => {
    const answers = [
      new Response('<LifecycleConfiguration/>', { status: 200 }),
      new Response('<Error><Code>NoSuchLifecycleConfiguration</Code></Error>', { status: 404 }),
      new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 })
    ]
    const { store, urls } = fakeStore(() => answers.shift()!)
    expect(await store.bucketLifecycle()).toBe('<LifecycleConfiguration/>')
    expect(urls[0]!.pathname).toBe('/shared/')
    expect(urls[0]!.searchParams.has('lifecycle')).toBe(true)
    expect(await store.bucketLifecycle()).toBeNull()
    await expect(store.bucketLifecycle()).rejects.toThrow('HTTP 403')
  })
})
