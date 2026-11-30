import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { CredentialsProvider } from '../src/credentials.js'
import { compositeSha256, createObjectClient, headHolds, SourceCacheObjectError } from '../src/object-client.js'
import { canonicalUri, sha256Hex } from '../src/sigv4.js'

// Header-signed HEAD, PutObjectTagging, CopyObject, DELETE and lifecycle read (source-cache.md §9, §10), against a fake fetch.

const NOW = Date.UTC(2026, 9, 3, 12, 0, 0)
const KEY = 'src/org_1/cred/github:42/bundles/0b5c3f8e-8d0a-4c4e-9a1e-0123456789ab.bundle'
// The daemon admits bundle keys only; this stand-in admits keys ending in `.bundle` under src/.
const isBundle = (key: string): key is string => /^src\/[^.]+\/bundles\/[0-9a-f-]{36}\.bundle$/.test(key)

interface Captured {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
}

function harness(opts: { response?: Response; forcePathStyle?: boolean; sessionToken?: string; prefix?: string } = {}) {
  const captured: Captured[] = []
  const credentials: CredentialsProvider = {
    source: 'static',
    get: async () => ({
      accessKeyId: 'AKID',
      secretAccessKey: 'secret',
      ...(opts.sessionToken ? { sessionToken: opts.sessionToken } : {})
    })
  }
  const client = createObjectClient({
    config: {
      endpoint: 'https://s3.example.com',
      region: 'us-east-1',
      bucket: 'cache',
      prefix: opts.prefix ?? 'agentconnect',
      forcePathStyle: opts.forcePathStyle ?? true
    },
    credentials,
    isKey: isBundle,
    now: () => NOW,
    fetch: (async (url: string, init: RequestInit) => {
      captured.push({
        url,
        method: init.method!,
        headers: init.headers as Record<string, string>,
        ...(typeof init.body === 'string' ? { body: init.body } : {})
      })
      return opts.response?.clone() ?? new Response(null, { status: 200 })
    }) as typeof fetch
  })
  return { client, captured }
}

describe('Source Cache object client', () => {
  it('HEADs a bundle with checksum mode, signed headers, and parses length, checksum and etag', async () => {
    const response = new Response(null, {
      status: 200,
      headers: { 'content-length': '4096', 'x-amz-checksum-sha256': 'abc=', etag: '"e1"' }
    })
    const { client, captured } = harness({ response, sessionToken: 'tok' })
    expect(await client.head(KEY)).toEqual({ exists: true, contentLength: 4096, checksumSha256: 'abc=', etag: '"e1"' })
    const [req] = captured
    expect(req!.method).toBe('HEAD')
    expect(req!.url).toBe(`https://s3.example.com${canonicalUri(`/cache/agentconnect/${KEY}`)}`)
    expect(req!.headers['x-amz-checksum-mode']).toBe('ENABLED')
    expect(req!.headers['x-amz-date']).toBe('20261003T120000Z')
    expect(req!.headers['x-amz-content-sha256']).toBe(sha256Hex(''))
    expect(req!.headers['x-amz-security-token']).toBe('tok')
    expect(req!.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKID\/20261003\/us-east-1\/s3\/aws4_request,SignedHeaders=host;x-amz-checksum-mode;x-amz-content-sha256;x-amz-date;x-amz-security-token,Signature=[0-9a-f]{64}$/
    )
  })

  it('reads a HEAD without Content-Length as an unknown length, and a malformed one as an error', async () => {
    const compressed = new Response(null, {
      status: 200,
      headers: { 'content-encoding': 'gzip', 'x-amz-checksum-sha256': 'abc=' }
    })
    expect(await harness({ response: compressed }).client.head(KEY)).toEqual({ exists: true, checksumSha256: 'abc=' })
    const malformed = new Response(null, { status: 200, headers: { 'content-length': '12abc' } })
    await expect(harness({ response: malformed }).client.head(KEY)).rejects.toBeInstanceOf(SourceCacheObjectError)
  })

  it('proves stored bytes by checksum, and by length only when the store reports no checksum', () => {
    const expected = { bytes: 5, sha256: 'abc=' }
    expect(headHolds({ exists: true, contentLength: 5, checksumSha256: 'abc=' }, expected)).toBe(true)
    expect(headHolds({ exists: true, checksumSha256: 'abc=' }, expected)).toBe(true)
    expect(headHolds({ exists: true, contentLength: 5 }, expected)).toBe(true)
    expect(headHolds({ exists: true }, expected)).toBe(false)
    expect(headHolds({ exists: true, contentLength: 0, checksumSha256: 'abc=' }, expected)).toBe(false)
    expect(headHolds({ exists: true, checksumSha256: 'xyz=' }, expected)).toBe(false)
    expect(headHolds({ exists: false }, expected)).toBe(false)
  })

  it('accepts a multipart object’s composite checksum only when asked to', () => {
    const multipart = { exists: true as const, contentLength: 5, checksumSha256: 'abc=-12' }
    expect(headHolds(multipart, { bytes: 5, sha256: 'abc=', composite: true })).toBe(true)
    expect(headHolds(multipart, { bytes: 5, sha256: 'abc=' })).toBe(false)
    expect(headHolds({ ...multipart, checksumSha256: 'abc=-0' }, { bytes: 5, sha256: 'abc=', composite: true })).toBe(
      false
    )
    expect(headHolds({ ...multipart, checksumSha256: 'abc=-1x' }, { bytes: 5, sha256: 'abc=', composite: true })).toBe(
      false
    )
  })

  it('computes S3’s COMPOSITE checksum over the parts’ raw digests', () => {
    const parts = ['one', 'two'].map((p) => createHash('sha256').update(p).digest())
    const expected = createHash('sha256').update(Buffer.concat(parts)).digest('base64')
    expect(compositeSha256(parts.map((p) => p.toString('base64')))).toBe(expected)
  })

  it('starts a SHA-256 multipart upload with its tag and returns the store’s upload id', async () => {
    const response = new Response(
      '<InitiateMultipartUploadResult><Bucket>cache</Bucket><Key>k</Key><UploadId>mp-1</UploadId></InitiateMultipartUploadResult>',
      { status: 200 }
    )
    const { client, captured } = harness({ response })
    expect(await client.createMultipartUpload(KEY, 'ac-cache=pending')).toBe('mp-1')
    const [req] = captured
    expect(req!.method).toBe('POST')
    expect(req!.url).toBe(`https://s3.example.com${canonicalUri(`/cache/agentconnect/${KEY}`)}?uploads=`)
    expect(req!.headers['x-amz-checksum-algorithm']).toBe('SHA256')
    expect(req!.headers['x-amz-tagging']).toBe('ac-cache=pending')
    expect(req!.headers.authorization).toContain(
      'SignedHeaders=host;x-amz-checksum-algorithm;x-amz-content-sha256;x-amz-date;x-amz-tagging,'
    )
    await expect(
      harness({
        response: new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 })
      }).client.createMultipartUpload(KEY, 'ac-cache=pending')
    ).rejects.toMatchObject({ code: 'AccessDenied' })
    await expect(
      harness({
        response: new Response('<InitiateMultipartUploadResult/>', { status: 200 })
      }).client.createMultipartUpload(KEY, 'ac-cache=pending')
    ).rejects.toMatchObject({ code: 'NoUploadId' })
  })

  it('copies inside the bucket with a signed copy source, replaced tag and SHA-256 checksum', async () => {
    const response = new Response('<CopyObjectResult><ETag>"e"</ETag></CopyObjectResult>', { status: 200 })
    const dest = 'src/org_1/cred/github:42/bundles/1b5c3f8e-8d0a-4c4e-9a1e-0123456789ab.bundle'
    const { client, captured } = harness({ response, forcePathStyle: false })
    await client.copy(KEY, dest, 'ac-cache=live')
    const [req] = captured
    expect(req!.method).toBe('PUT')
    expect(req!.url).toBe(`https://cache.s3.example.com${canonicalUri(`/agentconnect/${dest}`)}`)
    // The source names the bucket even when the request is virtual-hosted.
    expect(req!.headers['x-amz-copy-source']).toBe(canonicalUri(`/cache/agentconnect/${KEY}`))
    expect(req!.headers['x-amz-copy-source']).toContain('github%3A42')
    expect(req!.headers['x-amz-tagging-directive']).toBe('REPLACE')
    expect(req!.headers['x-amz-tagging']).toBe('ac-cache=live')
    expect(req!.headers['x-amz-checksum-algorithm']).toBe('SHA256')
    expect(req!.body).toBeUndefined()
    expect(req!.headers.authorization).toContain(
      'SignedHeaders=host;x-amz-checksum-algorithm;x-amz-content-sha256;x-amz-copy-source;x-amz-date;x-amz-tagging;x-amz-tagging-directive,'
    )
  })

  it('refuses a copy the store refused, including a 200 that carries an error', async () => {
    const denied = new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 })
    await expect(harness({ response: denied }).client.copy(KEY, KEY, 'ac-cache=live')).rejects.toMatchObject({
      status: 403,
      code: 'AccessDenied'
    })
    const missing = new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
    await expect(harness({ response: missing }).client.copy(KEY, KEY, 'ac-cache=live')).rejects.toMatchObject({
      code: 'NoSuchKey'
    })
    const late = new Response('<Error><Code>InternalError</Code></Error>', { status: 200 })
    await expect(harness({ response: late }).client.copy(KEY, KEY, 'ac-cache=live')).rejects.toMatchObject({
      status: 200,
      code: 'InternalError'
    })
    await expect(
      harness({ response: new Response('', { status: 200 }) }).client.copy(KEY, KEY, 'ac-cache=live')
    ).rejects.toMatchObject({ code: 'NoResult' })
  })

  it('addresses virtual-hosted style when not forced to path style', async () => {
    const { client, captured } = harness({ forcePathStyle: false, prefix: '' })
    await client.head(KEY)
    expect(captured[0]!.url).toBe(`https://cache.s3.example.com${canonicalUri(`/${KEY}`)}`)
  })

  it('reads 404 as absent and any other failure as a typed error', async () => {
    expect(await harness({ response: new Response(null, { status: 404 }) }).client.head(KEY)).toEqual({ exists: false })
    await expect(harness({ response: new Response(null, { status: 403 }) }).client.head(KEY)).rejects.toBeInstanceOf(
      SourceCacheObjectError
    )
  })

  it('retags with a signed Tagging body, its MD5 and payload hash', async () => {
    const { client, captured } = harness()
    await client.putTagging(KEY, 'ac-cache=live')
    const [req] = captured
    expect(req!.method).toBe('PUT')
    expect(req!.url).toBe(`https://s3.example.com${canonicalUri(`/cache/agentconnect/${KEY}`)}?tagging=`)
    expect(req!.body).toBe(
      '<Tagging xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><TagSet><Tag><Key>ac-cache</Key><Value>live</Value></Tag></TagSet></Tagging>'
    )
    expect(req!.headers['content-md5']).toBe(createHash('md5').update(req!.body!).digest('base64'))
    expect(req!.headers['x-amz-content-sha256']).toBe(sha256Hex(req!.body!))
    expect(req!.headers.authorization).toContain(
      'SignedHeaders=content-md5;content-type;host;x-amz-content-sha256;x-amz-date,'
    )
  })

  it('surfaces a refused retag with its S3 code and no credentials', async () => {
    const response = new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 })
    const failure = await harness({ response })
      .client.putTagging(KEY, 'ac-cache=live')
      .catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(SourceCacheObjectError)
    expect(failure).toMatchObject({ status: 403, code: 'AccessDenied' })
    expect((failure as Error).message).not.toContain('secret')
  })

  it('deletes a bundle with a header-signed DELETE, and reads 204, 200 and 404 as gone', async () => {
    const { client, captured } = harness({ response: new Response(null, { status: 204 }) })
    await client.delete(KEY)
    const [req] = captured
    expect(req!.method).toBe('DELETE')
    expect(req!.url).toBe(`https://s3.example.com${canonicalUri(`/cache/agentconnect/${KEY}`)}`)
    expect(req!.headers['x-amz-content-sha256']).toBe(sha256Hex(''))
    expect(req!.headers.authorization).toContain('SignedHeaders=host;x-amz-content-sha256;x-amz-date,')
    await harness({ response: new Response(null, { status: 200 }) }).client.delete(KEY)
    const gone = new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
    await harness({ response: gone }).client.delete(KEY)
  })

  it('surfaces a refused DELETE and a missing bucket as typed errors with no secret', async () => {
    const denied = new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 })
    const failure = await harness({ response: denied })
      .client.delete(KEY)
      .catch((err: unknown) => err)
    expect(failure).toMatchObject({ status: 403, code: 'AccessDenied' })
    expect((failure as Error).message).not.toContain('secret')
    const noBucket = new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 })
    await expect(harness({ response: noBucket }).client.delete(KEY)).rejects.toMatchObject({
      status: 404,
      code: 'NoSuchBucket'
    })
  })

  it('reads the bucket lifecycle with a signed GET on the bucket root, path and virtual-hosted', async () => {
    const xml = '<LifecycleConfiguration><Rule><ID>x</ID></Rule></LifecycleConfiguration>'
    const path = harness({ response: new Response(xml, { status: 200 }) })
    expect(await path.client.getBucketLifecycle()).toEqual({ kind: 'rules', xml })
    expect(path.captured[0]!.method).toBe('GET')
    expect(path.captured[0]!.url).toBe('https://s3.example.com/cache/?lifecycle=')
    expect(path.captured[0]!.headers.authorization).toContain('SignedHeaders=host;x-amz-content-sha256;x-amz-date,')
    const virtual = harness({ response: new Response(xml, { status: 200 }), forcePathStyle: false })
    await virtual.client.getBucketLifecycle()
    expect(virtual.captured[0]!.url).toBe('https://cache.s3.example.com/?lifecycle=')
  })

  it('maps NoSuchLifecycleConfiguration to none and a refusal or an oversized body to a typed error', async () => {
    const none = new Response('<Error><Code>NoSuchLifecycleConfiguration</Code></Error>', { status: 404 })
    expect(await harness({ response: none }).client.getBucketLifecycle()).toEqual({ kind: 'none' })
    const denied = new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 })
    await expect(harness({ response: denied }).client.getBucketLifecycle()).rejects.toMatchObject({
      status: 403,
      code: 'AccessDenied'
    })
    const huge = new Response('x'.repeat(300 * 1024), { status: 200 })
    await expect(harness({ response: huge }).client.getBucketLifecycle()).rejects.toMatchObject({ code: 'TooLarge' })
  })

  it('refuses any key its validator does not admit, before signing', async () => {
    const pointer = 'src/org_1/cred/github:42/refs/' + 'a'.repeat(64) + '/full/latest'
    const { client, captured } = harness()
    await expect(client.head(pointer)).rejects.toThrow(/may touch/)
    await expect(client.putTagging(pointer, 'ac-cache=live')).rejects.toThrow(/may touch/)
    await expect(client.delete(pointer)).rejects.toThrow(/may touch/)
    await expect(client.copy(pointer, KEY, 'ac-cache=live')).rejects.toThrow(/may touch/)
    await expect(client.copy(KEY, pointer, 'ac-cache=live')).rejects.toThrow(/may touch/)
    await expect(client.head('src/../x')).rejects.toThrow(/may touch/)
    expect(captured).toEqual([])
  })
})
