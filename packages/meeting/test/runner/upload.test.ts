import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Backoff, FakeClock } from '@agentconnect.md/connection'
import { FileUpload, uploadVideo } from '../../src/runner/upload.js'

const ATTEMPT = '6c1f9a2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b'

interface Call {
  method: string
  path: string
  auth: string | undefined
  type: string | undefined
  body: Buffer
  status?: number
}

let server: Server
let origin: string
let calls: Call[]
let answer: (call: Call) => number

beforeEach(async () => {
  calls = []
  answer = () => 200
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const call = {
        method: req.method!,
        path: req.url!,
        auth: req.headers.authorization,
        type: req.headers['content-type'],
        body: Buffer.concat(chunks)
      }
      const status = answer(call)
      calls.push({ ...call, status })
      res.writeHead(status, { 'content-type': 'application/json' }).end(status === 200 ? '{"stored":true}' : '{}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const upload = ({
  begun = true,
  ...options
}: Partial<ConstructorParameters<typeof FileUpload>[0]> & { begun?: boolean } = {}) => {
  const file = new FileUpload({
    origin,
    attemptId: ATTEMPT,
    token: () => 'token-1',
    backoff: () => new Backoff({ baseMs: 5, capMs: 10, jitter: () => 0 }),
    ...options
  })
  if (begun) file.begin()
  return file
}

const base = `/v1/runner/attempts/${ATTEMPT}/files/audio`

describe('the recording upload (§9.4)', () => {
  it('holds the file until something is recorded, and sends nothing when nothing ever is (§7.5)', async () => {
    const never = upload({ begun: false, partBytes: 4 })
    never.write(Buffer.from('silence'))
    expect(await never.finish()).toBe(true)
    expect(calls).toEqual([])
    const file = upload({ begun: false, partBytes: 4 })
    file.write(Buffer.from('silence, '))
    expect(file.count).toBe(0)
    file.begin()
    file.write(Buffer.from('then sound'))
    expect(await file.finish()).toBe(true)
    expect(calls.map((c) => c.body.toString())).toEqual(['silence, ', 'then sound', '{"parts":2}'])
  })

  it('cuts parts by size and time, sends them in order, and completes with their count', async () => {
    const clock = new FakeClock(1_000)
    const file = upload({ clock, partBytes: 8, partMs: 30_000 })
    file.write(Buffer.from('OggS-one'))
    file.write(Buffer.from('two'))
    clock.advance(30_000)
    file.write(Buffer.from('-three'))
    file.write(Buffer.from('-tail'))
    expect(await file.finish()).toBe(true)
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['PUT', `${base}/parts/1`],
      ['PUT', `${base}/parts/2`],
      ['PUT', `${base}/parts/3`],
      ['POST', `${base}/complete`]
    ])
    expect(calls.slice(0, 3).map((c) => c.body.toString())).toEqual(['OggS-one', 'two-three', '-tail'])
    expect(Buffer.concat(calls.slice(0, 3).map((c) => c.body)).toString()).toBe('OggS-onetwo-three-tail')
    expect(calls[0]).toMatchObject({ auth: 'Bearer token-1', type: 'application/octet-stream' })
    expect(JSON.parse(calls[3]!.body.toString())).toEqual({ parts: 3 })
  })

  it('retries a part until it is stored, reading the token again each time', async () => {
    let failures = 2
    answer = (call) => (call.method === 'PUT' && failures-- > 0 ? 503 : 200)
    let n = 0
    const file = upload({ token: () => `token-${++n}` })
    file.write(Buffer.from('bytes'))
    expect(await file.finish()).toBe(true)
    expect(calls.map((c) => [c.method, c.auth])).toEqual([
      ['PUT', 'Bearer token-1'],
      ['PUT', 'Bearer token-2'],
      ['PUT', 'Bearer token-3'],
      ['POST', 'Bearer token-4']
    ])
  })

  it('keeps retrying a 403, which a failed TokenReview also gives, and resumes the parts in order', async () => {
    let refusals = 7
    answer = () => (refusals-- > 0 ? 403 : 200)
    const file = upload({ partBytes: 2 })
    file.write(Buffer.from('aa'))
    file.write(Buffer.from('bb'))
    expect(await file.finish()).toBe(true)
    expect(calls.filter((c) => c.status === 200).map((c) => c.path)).toEqual([
      `${base}/parts/1`,
      `${base}/parts/2`,
      `${base}/complete`
    ])
  })

  it('stops on a refusal the service will not change, and completes nothing', async () => {
    answer = () => 409
    const file = upload({ partBytes: 2 })
    file.write(Buffer.from('aa'))
    file.write(Buffer.from('bb'))
    expect(await file.finish()).toBe(false)
    expect(calls.map((c) => c.path)).toEqual([`${base}/parts/1`])
  })

  it('completes nothing when nothing was written', async () => {
    expect(await upload().finish()).toBe(true)
    expect(calls).toEqual([])
  })
})

describe('a finished video file (§7.6)', () => {
  const send = async (audio: () => Promise<void> = async () => undefined) => {
    const dir = mkdtempSync(join(tmpdir(), 'video-'))
    const path = join(dir, 'video-3.webm')
    writeFileSync(path, 'abcdefghij')
    const file = await open(path, 'r')
    // Its path may be gone while it is sent.
    rmSync(dir, { recursive: true })
    try {
      return await uploadVideo({
        origin,
        attemptId: ATTEMPT,
        token: () => 'token-1',
        backoff: () => new Backoff({ baseMs: 5, capMs: 10, jitter: () => 0 }),
        partBytes: 4,
        n: 3,
        file,
        part: { share: 2, presenter: 'Ada', startMs: 1000, endMs: 21_000 },
        audio
      })
    } finally {
      await file.close()
    }
  }

  it('sends its parts in order, each after the audio that waits, then what it shows and when', async () => {
    let waits = 0
    expect(await send(async () => void waits++)).toBe(true)
    const at = `/v1/runner/attempts/${ATTEMPT}/files/video-3`
    expect(calls.map((c) => [c.method, c.path, c.body.toString()])).toEqual([
      ['PUT', `${at}/parts/1`, 'abcd'],
      ['PUT', `${at}/parts/2`, 'efgh'],
      ['PUT', `${at}/parts/3`, 'ij'],
      ['POST', `${at}/complete`, JSON.stringify({ parts: 3, share: 2, presenter: 'Ada', startMs: 1000, endMs: 21_000 })]
    ])
    expect(waits).toBe(3)
  })

  it('stops at a refusal the service will not change', async () => {
    answer = () => 409
    expect(await send()).toBe(false)
    expect(calls).toHaveLength(1)
  })
})
