// One audio file's transcription, for a meeting chunk (meeting-notetaker.md §4.3) and a dictated clip (webchat-voice-input.md §5): OpenAI's transcription endpoint with the organization's `openai` connection.
import {
  PROVIDER_KEY_PROFILES,
  ProviderEndpoint,
  type MeetingAudioChunk,
  type ProviderCredential
} from '@agentconnect.md/protocol'

/** The transcription model; `MEETING_TRANSCRIPTION_MODEL` overrides it. */
export const MEETING_TRANSCRIPTION_MODEL = 'gpt-transcribe'
/** The longest one chunk's request may take. */
const REQUEST_TIMEOUT_MS = 60_000
/** The largest answer read; ten seconds of speech is far smaller. */
const MAX_RESPONSE_BYTES = 256 * 1024

/** The model meetings transcribe with: the override when set, else the constant. */
export function meetingTranscriptionModel(env: NodeJS.ProcessEnv = process.env): string {
  return env.MEETING_TRANSCRIPTION_MODEL?.trim() || MEETING_TRANSCRIPTION_MODEL
}

/** `refused`: the key or endpoint refuses transcription; `chunk`: this chunk was refused; `transient`: try again later. */
export type TranscriptionErrorKind = 'refused' | 'chunk' | 'transient'

export class TranscriptionError extends Error {
  constructor(
    readonly kind: TranscriptionErrorKind,
    message: string,
    /** The error status the endpoint answered with, where it answered: it served nothing. */
    readonly status?: number
  ) {
    super(message)
    this.name = 'TranscriptionError'
  }
}

export interface TranscribeRequest {
  credentials: ProviderCredential
  model: string
  /** One standalone file: Ogg Opus from a Computer, webm (Opus) from this daemon's own join, any of the three from a browser. */
  audio: Buffer
  mime?: MeetingAudioChunk['mime'] | 'audio/mp4'
  /** A short glossary of names and terms the speech may use. */
  prompt?: string | undefined
  signal?: AbortSignal | undefined
  fetcher?: typeof fetch
}

/** A file's text, empty for silence, and the seconds the endpoint says it billed, where it says. */
export interface Transcription {
  text: string
  billedSeconds?: number
}

/** The upload's name: an OpenAI-compatible endpoint reads the container from it. */
const FILE_NAMES = { 'audio/webm': 'chunk.webm', 'audio/ogg': 'chunk.ogg', 'audio/mp4': 'chunk.mp4' } as const

/** Transcribe one chunk; its text, empty for silence, or a {@link TranscriptionError}. */
export async function transcribeChunk(req: TranscribeRequest): Promise<string> {
  return (await transcribeClip(req)).text
}

/** Transcribe one file and report what it was billed; a {@link TranscriptionError} when there is no text. */
export async function transcribeClip(req: TranscribeRequest): Promise<Transcription> {
  const base = ProviderEndpoint.safeParse(req.credentials.endpoint ?? PROVIDER_KEY_PROFILES.openai.defaultEndpoint)
  if (!base.success) throw new TranscriptionError('refused', "The organization's OpenAI endpoint is not a valid URL.")
  const url = new URL('audio/transcriptions', `${base.data.replace(/\/+$/, '')}/`)
  const headers = new Headers(req.credentials.headers)
  headers.set('authorization', `Bearer ${req.credentials.apiKey}`)
  const form = new FormData()
  const mime = req.mime ?? 'audio/ogg'
  form.append('file', new Blob([new Uint8Array(req.audio)], { type: mime }), FILE_NAMES[mime])
  form.append('model', req.model)
  form.append('response_format', 'json')
  if (req.prompt) form.append('prompt', req.prompt)
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout
  let response: Response
  try {
    response = await (req.fetcher ?? fetch)(url, { method: 'POST', headers, body: form, signal, redirect: 'error' })
  } catch (error) {
    if (req.signal?.aborted) throw error
    throw new TranscriptionError('transient', `The transcription request failed: ${messageOf(error)}`)
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    const status = response.status
    // A 404 is an endpoint or model that does not serve transcription, as final as a refused key.
    if (status === 401 || status === 403 || status === 404)
      throw new TranscriptionError('refused', `The OpenAI endpoint answered ${status} to transcription.`)
    if (status === 400 || status === 413 || status === 415 || status === 422)
      throw new TranscriptionError('chunk', `The OpenAI endpoint refused this chunk (${status}).`)
    throw new TranscriptionError('transient', `The OpenAI endpoint answered ${status}.`, status)
  }
  let body: unknown
  try {
    body = JSON.parse(await readText(response))
  } catch {
    throw new TranscriptionError('transient', 'The OpenAI endpoint answered with no transcription.')
  }
  const text = (body as { text?: unknown } | null)?.text
  if (typeof text !== 'string') throw new TranscriptionError('transient', 'The OpenAI endpoint answered with no text.')
  // `usage: { type: 'duration', seconds }` on OpenAI's endpoint; another compatible one may send none.
  const seconds = (body as { usage?: { seconds?: unknown } }).usage?.seconds
  // A figure of zero is no figure: the caller's own estimate must not be switched off by an endpoint that reports nothing real.
  const billed = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
  return { text: text.trim(), ...(billed ? { billedSeconds: seconds } : {}) }
}

async function readText(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) throw new Error('response too large')
      chunks.push(value)
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
