// The transcription calls (google-meeting-service.md §7.2): OpenAI's `/audio/transcriptions` at MEETING_OPENAI_BASE_URL, the gateway where one is set.
import { parseOrgRefusal, type MeetingTranscriptIssue, type OrgRefusalCode } from '@agentconnect.md/protocol'
import { z } from 'zod'
import { CredentialError } from './credentials.js'

/** An utterance is at most thirty seconds; its call should never take long. */
export const LIVE_CALL_TIMEOUT_MS = 30_000

export class TranscribeError extends Error {
  constructor(
    readonly status: number | undefined,
    message: string,
    /** The organization refusal the gateway named, if any (org-refusal-tag.md §4.2). */
    readonly orgRefusal?: OrgRefusalCode
  ) {
    super(message)
    this.name = 'TranscribeError'
  }

  /** A refusal of the credential, including the gateway's; still a failed call like any other (§12.8). */
  get refused(): boolean {
    return this.status === 401 || this.status === 402 || this.status === 403
  }
}

/** What a failed call says about the meeting's transcription, for the console (§14). */
export function transcriptIssueOf(error: unknown): MeetingTranscriptIssue {
  const refusal = error instanceof TranscribeError || error instanceof CredentialError ? error.orgRefusal : undefined
  return refusal === 'out_of_credits' || refusal === 'never_funded' ? 'out_of_credits' : 'failed'
}

const Text = z.object({ text: z.string() })

/** What a call is told besides the audio: the text it continues and the words to listen for (§7.2). */
export interface TranscriptionContext {
  prompt?: string
  keywords?: string[]
}

export interface TranscriptionClient {
  /** One utterance or chunk, text only. */
  text(input: { key: string; model: string; audio: Buffer } & TranscriptionContext): Promise<string>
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
    // The body of a refusal may echo the request, so only its status and a registered refusal code are kept.
    if (!res.ok) {
      const refusal = parseOrgRefusal(await res.text().catch(() => ''))?.known ?? undefined
      throw new TranscribeError(res.status, `transcription failed: HTTP ${res.status}`, refusal)
    }
    try {
      return await res.json()
    } catch {
      throw new TranscribeError(res.status, 'transcription answered with no JSON')
    }
  }
  const file = (audio: Buffer): Blob => new Blob([new Uint8Array(audio)], { type: 'audio/ogg' })
  return {
    async text({ key, model, audio, prompt, keywords }) {
      const form = new FormData()
      form.set('file', file(audio), 'chunk.ogg')
      form.set('model', model)
      form.set('response_format', 'json')
      if (prompt) form.set('prompt', prompt)
      for (const word of keywords ?? []) form.append('keywords[]', word)
      const parsed = Text.safeParse(await call(key, form, LIVE_CALL_TIMEOUT_MS))
      if (!parsed.success) throw new TranscribeError(200, 'transcription answered in an unknown shape')
      return parsed.data.text.trim()
    }
  }
}
