// Fake HTTP peers for integration tests: OpenAI's transcription endpoint and the Control Plane's event route.
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface Received {
  path: string
  headers: IncomingMessage['headers']
  body: Buffer
}

export interface FakeServer<T> {
  url: string
  calls: T[]
  close(): Promise<void>
}

type Answer = { status: number; json: unknown }

async function serve<T>(
  parse: (received: Received) => Promise<T>,
  answer: (call: T, index: number) => Answer | Promise<Answer>
): Promise<FakeServer<T>> {
  const calls: T[] = []
  const server: Server = createServer((req, res) => {
    const parts: Buffer[] = []
    req.on('data', (part: Buffer) => parts.push(part))
    req.on('end', () => {
      void (async () => {
        const call = await parse({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(parts) })
        calls.push(call)
        const { status, json } = await answer(call, calls.length - 1)
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(json))
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, calls, close: () => new Promise((resolve) => server.close(() => resolve())) }
}

export interface TranscriptionCall {
  path: string
  authorization: string | undefined
  model: string
  format: string
  bytes: Buffer
  prompt: string | null
  keywords: string[]
}

/** OpenAI's `/v1/audio/transcriptions`, answering as `answer` says. */
export function fakeOpenAi(answer: (call: TranscriptionCall, index: number) => Answer | Promise<Answer>) {
  return serve<TranscriptionCall>(async ({ path, headers, body }) => {
    const form = await new Request('http://fake', {
      method: 'POST',
      headers: { 'content-type': String(headers['content-type']) },
      body: new Uint8Array(body)
    }).formData()
    const file = form.get('file') as File
    return {
      path,
      authorization: headers.authorization,
      model: String(form.get('model')),
      format: String(form.get('response_format')),
      bytes: Buffer.from(await file.arrayBuffer()),
      prompt: form.has('prompt') ? String(form.get('prompt')) : null,
      keywords: form.getAll('keywords[]').map(String)
    }
  }, answer)
}

export interface EventsCall {
  path: string
  authorization: string | undefined
  events: { id: string; route: string; meetingId: string; seq: number; kind: string; at: string }[]
}

/** The Control Plane's `POST /api/v1/internal/meeting-service/events`. */
export function fakeControlPlane(answer: (call: EventsCall, index: number) => Answer | Promise<Answer>) {
  return serve<EventsCall>(
    async ({ path, headers, body }) => ({
      path,
      authorization: headers.authorization,
      events: (JSON.parse(body.toString('utf8')) as { events: EventsCall['events'] }).events
    }),
    answer
  )
}
