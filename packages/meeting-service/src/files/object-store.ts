// The service's own S3 client over the shared store, limited to its prefix (google-meeting-service.md §7.3).
import { readFileSync } from 'node:fs'
import {
  addressFor,
  amzDate,
  canonicalQuery,
  canonicalUri,
  sha256Hex,
  signHeaders
} from '@agentconnect.md/object-store'
import type { ObjectTag } from '@agentconnect.md/object-store'
import { z } from 'zod'

const REQUEST_TIMEOUT_MS = 60_000
const Credentials = z.object({ accessKeyId: z.string().min(1), secretAccessKey: z.string().min(1) })
type Credentials = z.infer<typeof Credentials>

export class ObjectStoreError extends Error {
  constructor(
    readonly status: number,
    operation: string
  ) {
    super(`object store ${operation} failed: HTTP ${status}`)
    this.name = 'ObjectStoreError'
  }
}

export interface ObjectStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>
  get(key: string, range?: string): Promise<Response>
  delete(key: string): Promise<void>
  /** Concatenates small objects into one, in order, through a multipart upload; S3 needs every part but the last at 5 MiB. */
  concat(target: string, sources: readonly string[], contentType: string): Promise<number>
  /** The bucket's lifecycle configuration XML, or null when it has none (§10.4). */
  bucketLifecycle(): Promise<string | null>
  /** Replaces an object's tags with `tagging`, `key=value` pairs joined by `&`, as a kept recording's are (§7.3). */
  retag(key: string, tagging: string): Promise<void>
}

export interface ObjectStoreOptions {
  endpoint: string
  bucket: string
  region: string
  prefix: string
  forcePathStyle?: boolean
  /** A JSON file `{ accessKeyId, secretAccessKey }`, re-read every minute so a rotated Secret is picked up. */
  credentialsFile: string
  /** MEETING_S3_TAGGING, sent as `x-amz-tagging` on every object written. */
  tagging?: string
  fetch?: typeof fetch
  readFile?: (path: string) => string
  /** A request's timeout, and for a GET the longest pause in its body; 60 seconds unless a test shortens it. */
  requestTimeoutMs?: number
}

const MIN_PART = 5 * 1024 * 1024
/** A lifecycle configuration holds at most 1,000 rules; anything larger is not read. */
const LIFECYCLE_MAX_CHARS = 256 * 1024

/** The tags a MEETING_S3_TAGGING value puts on each object. */
export function taggingTags(tagging: string | undefined): ObjectTag[] {
  if (!tagging) return []
  return tagging.split('&').map((pair) => {
    const [key, value = ''] = pair.split('=')
    return { key: key!, value }
  })
}

export function createObjectStore(opts: ObjectStoreOptions): ObjectStore {
  const doFetch = opts.fetch ?? fetch
  const timeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
  const readFile = opts.readFile ?? ((path: string) => readFileSync(path, 'utf8'))
  const address = addressFor(opts.endpoint, opts.bucket, opts.forcePathStyle ?? true)
  let creds: { at: number; value: Credentials } | undefined
  const credentials = (): Credentials => {
    if (!creds || Date.now() - creds.at > 60_000)
      creds = { at: Date.now(), value: Credentials.parse(JSON.parse(readFile(opts.credentialsFile))) }
    return creds.value
  }
  const path = (key: string | null): string => {
    if (key === null) return address.basePath
    if (key.includes('..') || key.startsWith('/')) throw new Error('bad object key')
    return `${address.basePath}${opts.prefix}${key}`
  }
  const send = async (input: {
    method: 'GET' | 'PUT' | 'POST' | 'DELETE'
    /** null for a request on the bucket itself, such as its lifecycle. */
    key: string | null
    query?: Record<string, string>
    headers?: Record<string, string>
    body?: Buffer | string
    signal?: AbortSignal
  }): Promise<Response> => {
    const payloadHash = sha256Hex(input.body ?? '')
    const headers: Record<string, string> = {
      ...input.headers,
      'x-amz-date': amzDate(Date.now()),
      'x-amz-content-sha256': payloadHash
    }
    const signed = signHeaders({
      method: input.method,
      protocol: address.protocol,
      host: address.host,
      path: path(input.key),
      ...(input.query ? { query: input.query } : {}),
      headers,
      credentials: credentials(),
      region: opts.region,
      datetime: headers['x-amz-date']!,
      payloadHash
    })
    const query = input.query ? `?${canonicalQuery(input.query)}` : ''
    return doFetch(`${address.protocol}//${address.host}${canonicalUri(path(input.key))}${query}`, {
      method: input.method,
      headers: { ...headers, authorization: signed.authorization },
      ...(input.body === undefined ? {} : { body: input.body }),
      redirect: 'manual',
      signal: input.signal ?? AbortSignal.timeout(timeoutMs)
    })
  }
  const tagged = (headers: Record<string, string>) =>
    opts.tagging ? { ...headers, 'x-amz-tagging': opts.tagging } : headers
  const ok = async (res: Response, operation: string, accept: number[] = [200]): Promise<Response> => {
    if (!accept.includes(res.status)) {
      await res.body?.cancel().catch(() => undefined)
      throw new ObjectStoreError(res.status, operation)
    }
    return res
  }
  const store: ObjectStore = {
    async put(key, body, contentType) {
      await (
        await ok(await send({ method: 'PUT', key, headers: tagged({ 'content-type': contentType }), body }), 'PUT')
      ).arrayBuffer()
    },
    async get(key, range) {
      // A body may stream for longer than one request's timeout: the timer covers the headers, then each pause between chunks.
      const abort = new AbortController()
      let timer = setTimeout(() => abort.abort(new Error('object store GET timed out')), timeoutMs)
      const idle = () => {
        clearTimeout(timer)
        timer = setTimeout(() => abort.abort(new Error('object store GET stalled')), timeoutMs)
      }
      let res: Response
      try {
        res = await ok(
          await send({ method: 'GET', key, ...(range ? { headers: { range } } : {}), signal: abort.signal }),
          'GET',
          [200, 206]
        )
      } catch (error) {
        clearTimeout(timer)
        throw error
      }
      if (!res.body) {
        clearTimeout(timer)
        return res
      }
      idle()
      const body = res.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            idle()
            controller.enqueue(chunk)
          },
          flush() {
            clearTimeout(timer)
          }
        })
      )
      return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
    },
    async delete(key) {
      await (await ok(await send({ method: 'DELETE', key }), 'DELETE', [200, 204, 404])).arrayBuffer()
    },
    async retag(key, tagging) {
      const xml = `<Tagging><TagSet>${taggingTags(tagging)
        .map((tag) => `<Tag><Key>${xmlText(tag.key)}</Key><Value>${xmlText(tag.value)}</Value></Tag>`)
        .join('')}</TagSet></Tagging>`
      await (
        await ok(
          await send({
            method: 'PUT',
            key,
            query: { tagging: '' },
            headers: { 'content-type': 'application/xml' },
            body: xml
          }),
          'PUT tagging'
        )
      ).arrayBuffer()
    },
    async bucketLifecycle() {
      const res = await send({ method: 'GET', key: null, query: { lifecycle: '' } })
      if (res.status === 404) {
        const body = await res.text().catch(() => '')
        if (body.includes('NoSuchLifecycleConfiguration')) return null
        throw new ObjectStoreError(404, 'lifecycle read')
      }
      const xml = await (await ok(res, 'lifecycle read')).text()
      if (xml.length > LIFECYCLE_MAX_CHARS) throw new ObjectStoreError(200, 'lifecycle read')
      return xml
    },
    async concat(target, sources, contentType) {
      const created = await ok(
        await send({
          method: 'POST',
          key: target,
          query: { uploads: '' },
          headers: tagged({ 'content-type': contentType })
        }),
        'multipart start'
      )
      const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await created.text())?.[1]
      if (!uploadId) throw new ObjectStoreError(created.status, 'multipart start')
      const etags: string[] = []
      let pending: Buffer[] = []
      let size = 0
      let total = 0
      const flush = async (): Promise<void> => {
        if (pending.length === 0) return
        const body = Buffer.concat(pending)
        const part = String(etags.length + 1)
        const res = await ok(
          await send({ method: 'PUT', key: target, query: { partNumber: part, uploadId }, body }),
          'upload part'
        )
        etags.push(res.headers.get('etag') ?? '')
        await res.arrayBuffer()
        total += body.length
        pending = []
        size = 0
      }
      try {
        for (const source of sources) {
          const piece = Buffer.from(await (await store.get(source)).arrayBuffer())
          pending.push(piece)
          size += piece.length
          if (size >= MIN_PART) await flush()
        }
        await flush()
        if (etags.length === 0) {
          await store.put(target, Buffer.alloc(0), contentType)
          return 0
        }
        const xml = `<CompleteMultipartUpload>${etags.map((etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${etag}</ETag></Part>`).join('')}</CompleteMultipartUpload>`
        const done = await ok(
          await send({
            method: 'POST',
            key: target,
            query: { uploadId },
            body: xml,
            headers: { 'content-type': 'application/xml' }
          }),
          'multipart complete'
        )
        const text = await done.text()
        if (/<Error>/.test(text)) throw new ObjectStoreError(done.status, 'multipart complete')
        return total
      } catch (error) {
        await send({ method: 'DELETE', key: target, query: { uploadId } })
          .then((res) => res.arrayBuffer())
          .catch(() => undefined)
        throw error
      }
    }
  }
  return store
}

const xmlText = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** One process's store, for tests; `lifecycle` is what `bucketLifecycle` answers, or throws when it is an error. */
export function memoryObjectStore(): ObjectStore & {
  objects: Map<string, Buffer>
  tags: Map<string, string>
  lifecycle: string | null | Error
} {
  const objects = new Map<string, Buffer>()
  const tags = new Map<string, string>()
  return {
    objects,
    tags,
    lifecycle: null,
    async retag(key, tagging) {
      if (!objects.has(key)) throw new ObjectStoreError(404, 'PUT tagging')
      tags.set(key, tagging)
    },
    async bucketLifecycle() {
      if (this.lifecycle instanceof Error) throw this.lifecycle
      return this.lifecycle
    },
    async put(key, body) {
      objects.set(key, Buffer.from(body))
    },
    async get(key, range) {
      const body = objects.get(key)
      if (!body) throw new ObjectStoreError(404, 'GET')
      const match = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null
      if (match) {
        const start = Number(match[1])
        const end = Math.min(match[2] ? Number(match[2]) : body.length - 1, body.length - 1)
        if (start > end) throw new ObjectStoreError(416, 'GET')
        return new Response(new Uint8Array(body.subarray(start, end + 1)), {
          status: 206,
          headers: {
            'content-length': String(end - start + 1),
            'content-range': `bytes ${start}-${end}/${body.length}`
          }
        })
      }
      return new Response(new Uint8Array(body), { status: 200, headers: { 'content-length': String(body.length) } })
    },
    async delete(key) {
      objects.delete(key)
      tags.delete(key)
    },
    async concat(target, sources) {
      const joined = Buffer.concat(sources.map((source) => objects.get(source) ?? Buffer.alloc(0)))
      objects.set(target, joined)
      return joined.length
    }
  }
}
