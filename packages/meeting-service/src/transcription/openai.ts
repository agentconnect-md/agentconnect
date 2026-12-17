// The transcription calls (google-meeting-service.md §7.2): OpenAI's `/audio/transcriptions` at MEETING_OPENAI_BASE_URL, the gateway where one is set.
import { z } from 'zod'

/** A live chunk is ten seconds; its call should never take long. */
export const LIVE_CALL_TIMEOUT_MS = 30_000
/** A final piece is twenty minutes of audio, and diarizing it takes a while. */
export const FINAL_CALL_TIMEOUT_MS = 10 * 60_000

export class TranscribeError extends Error {
  constructor(
    readonly status: number | undefined,
    message: string
  ) {
    super(message)
    this.name = 'TranscribeError'
  }

  /** A refusal of the credential, including the gateway's; still a failed call like any other (§12.8). */
  get refused(): boolean {
    return this.status === 401 || this.status === 402 || this.status === 403
  }
}

const Text = z.object({ text: z.string() })
const Diarized = z.object({
  segments: z.array(z.object({ start: z.number(), end: z.number(), text: z.string(), speaker: z.string().min(1) }))
})
export type DiarizedSegment = z.infer<typeof Diarized>['segments'][number]

export interface SpeakerReference {
  name: string
  /** A 2 to 10 second Ogg Opus clip of that speaker. */
  clip: Buffer
}

export interface TranscriptionClient {
  /** The live pass: one chunk, text only. */
  text(input: { key: string; model: string; audio: Buffer }): Promise<string>
  /** The final pass: one piece, with speakers, named after the references where they match. */
  diarize(input: {
    key: string
    model: string
    audio: Buffer
    references: SpeakerReference[]
  }): Promise<DiarizedSegment[]>
}

export function openAiTranscription(opts: { baseUrl: string; fetch?: typeof fetch }): TranscriptionClient {
  const doFetch = opts.fetch ?? fetch
  const call = async (key: string, form: FormData, timeoutMs: number): Promise<unknown> => {
    let res: Response
    try {
      res = await doFetch(`${opts.baseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}` },
        body: form,
        signal: AbortSignal.timeout(timeoutMs)
      })
    } catch (error) {
      throw new TranscribeError(
        undefined,
        `transcription unreachable: ${error instanceof Error ? error.name : 'error'}`
      )
    }
    // The body of a refusal may echo the request, so only its status is kept.
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      throw new TranscribeError(res.status, `transcription failed: HTTP ${res.status}`)
    }
    try {
      return await res.json()
    } catch {
      throw new TranscribeError(res.status, 'transcription answered with no JSON')
    }
  }
  const file = (audio: Buffer): Blob => new Blob([new Uint8Array(audio)], { type: 'audio/ogg' })
  return {
    async text({ key, model, audio }) {
      const form = new FormData()
      form.set('file', file(audio), 'chunk.ogg')
      form.set('model', model)
      form.set('response_format', 'json')
      const parsed = Text.safeParse(await call(key, form, LIVE_CALL_TIMEOUT_MS))
      if (!parsed.success) throw new TranscribeError(200, 'transcription answered in an unknown shape')
      return parsed.data.text.trim()
    },
    async diarize({ key, model, audio, references }) {
      const form = new FormData()
      form.set('file', file(audio), 'piece.ogg')
      form.set('model', model)
      form.set('response_format', 'diarized_json')
      form.set('chunking_strategy', 'auto')
      for (const ref of references) {
        form.append('known_speaker_names[]', ref.name)
        form.append('known_speaker_references[]', `data:audio/ogg;base64,${ref.clip.toString('base64')}`)
      }
      const parsed = Diarized.safeParse(await call(key, form, FINAL_CALL_TIMEOUT_MS))
      if (!parsed.success) throw new TranscribeError(200, 'diarization answered in an unknown shape')
      return parsed.data.segments
    }
  }
}
