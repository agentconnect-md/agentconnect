// A dictated clip to the transcription endpoint (webchat-voice-input.md §5): the MP4 container and the seconds billed.
import { describe, expect, it } from 'vitest'
import type { ProviderCredential } from '@agentconnect.md/protocol'
import { transcribeClip } from '../src/speech/transcription.js'

const KEY: ProviderCredential = { apiKey: 'sk-test', endpoint: null, headers: {} }

function endpoint(body: unknown) {
  const seen: Request[] = []
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push(new Request(url, init))
    return Response.json(body)
  }) as unknown as typeof fetch
  return { seen, fetcher }
}

describe('one clip to the transcription endpoint', () => {
  it('uploads an MP4 clip under an .mp4 name and with no prompt', async () => {
    const { seen, fetcher } = endpoint({ text: 'hi' })
    await transcribeClip({
      credentials: KEY,
      model: 'gpt-transcribe',
      audio: Buffer.from('mp4-bytes'),
      mime: 'audio/mp4',
      fetcher
    })
    const form = await seen[0]!.formData()
    const file = form.get('file') as File
    expect(file.type).toBe('audio/mp4')
    expect(file.name).toBe('chunk.mp4')
    expect(form.has('prompt')).toBe(false)
  })

  it('returns the seconds the endpoint billed beside the text', async () => {
    const { fetcher } = endpoint({ text: ' hello ', usage: { type: 'duration', seconds: 12 } })
    const clip = { credentials: KEY, model: 'gpt-transcribe', audio: Buffer.from('x'), fetcher }
    expect(await transcribeClip(clip)).toEqual({ text: 'hello', billedSeconds: 12 })
  })

  it('reports no figure for an endpoint that sends none, or one that is not a count', async () => {
    for (const usage of [undefined, {}, { seconds: '12' }, { seconds: -1 }, { seconds: 0 }, { seconds: Number.NaN }]) {
      const { fetcher } = endpoint({ text: 'hello', ...(usage ? { usage } : {}) })
      const clip = { credentials: KEY, model: 'gpt-transcribe', audio: Buffer.from('x'), fetcher }
      expect(await transcribeClip(clip)).toEqual({ text: 'hello' })
    }
  })
})
