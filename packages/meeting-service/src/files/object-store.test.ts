import { describe, expect, it } from 'vitest'
import { createObjectStore, taggingTags } from './object-store.js'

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

/** A store whose requests `answer` serves, recording each URL and its headers. */
function fakeStore(answer: (url: URL) => Response, tagging?: string) {
  const urls: URL[] = []
  const sent: { method: string; url: URL; headers: Record<string, string>; body?: unknown }[] = []
  const fetch = (async (input: string, init: RequestInit) => {
    const url = new URL(input)
    urls.push(url)
    sent.push({ method: init.method ?? 'GET', url, headers: init.headers as Record<string, string>, body: init.body })
    return answer(url)
  }) as typeof globalThis.fetch
  const store = createObjectStore({
    endpoint: 'https://s3.example.test',
    bucket: 'shared',
    region: 'us-east-1',
    prefix: 'meetings/',
    credentialsFile: 'creds',
    readFile: () => JSON.stringify({ accessKeyId: 'a', secretAccessKey: 'b' }),
    fetch,
    ...(tagging ? { tagging } : {})
  })
  return { store, urls, sent }
}

describe('object tagging (§10.4)', () => {
  const answer = (url: URL) =>
    url.searchParams.has('uploads')
      ? new Response('<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>')
      : url.searchParams.has('uploadId') && !url.searchParams.has('partNumber')
        ? new Response('<CompleteMultipartUploadResult/>')
        : new Response('OggS', { status: 200, headers: { etag: '"e1"' } })

  it('tags each PUT and multipart start, signing the header, and nothing else', async () => {
    const { store, sent } = fakeStore(answer, 'ac-cache=unreferenced')
    await store.put('org/m/parts/audio-1/00001', Buffer.from('OggS'), 'application/octet-stream')
    await store.concat('org/m/audio-1.ogg', ['org/m/parts/audio-1/00001'], 'audio/ogg')
    const tags = sent.map((req) => [req.method, req.headers['x-amz-tagging']])
    expect(tags).toEqual([
      ['PUT', 'ac-cache=unreferenced'],
      ['POST', 'ac-cache=unreferenced'],
      ['GET', undefined],
      ['PUT', undefined],
      ['POST', undefined]
    ])
    expect(sent[0]!.headers.authorization).toContain('x-amz-tagging')
  })

  it('sends no tag header when none is configured', async () => {
    const { store, sent } = fakeStore(answer)
    await store.put('org/m/transcript.json', Buffer.from('{}'), 'application/json')
    expect(sent[0]!.headers['x-amz-tagging']).toBeUndefined()
  })

  it("replaces a kept recording's tags with one signed PUT of the tagging set", async () => {
    const { store, sent, urls } = fakeStore(() => new Response('', { status: 200 }))
    await store.retag('org/m/audio-1.ogg', 'ac-cache=live&team=x')
    expect(sent[0]!.method).toBe('PUT')
    expect(sent[0]!.body).toBe(
      '<Tagging><TagSet><Tag><Key>ac-cache</Key><Value>live</Value></Tag><Tag><Key>team</Key><Value>x</Value></Tag></TagSet></Tagging>'
    )
    expect(urls[0]!.pathname).toBe('/shared/meetings/org/m/audio-1.ogg')
    expect(urls[0]!.searchParams.has('tagging')).toBe(true)
    expect(sent[0]!.headers['x-amz-tagging']).toBeUndefined()
    await expect(
      fakeStore(() => new Response('<Error/>', { status: 403 })).store.retag('org/m/audio-1.ogg', 'ac-cache=live')
    ).rejects.toThrow('HTTP 403')
  })

  it('reads a MEETING_S3_TAGGING value as its tags', () => {
    expect(taggingTags('ac-cache=unreferenced&team=x')).toEqual([
      { key: 'ac-cache', value: 'unreferenced' },
      { key: 'team', value: 'x' }
    ])
    expect(taggingTags(undefined)).toEqual([])
  })
})

describe('the lifecycle read (§10.4)', () => {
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
