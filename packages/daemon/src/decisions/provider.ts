import {
  DECISION_UNAVAILABLE_DETAIL_MAX_CHARS,
  ProviderEndpoint,
  type DecisionEvaluation,
  type DecisionQuestion,
  type ProviderCredential
} from '@agentconnect.md/protocol'

export type DecisionProviderEvaluator = (
  question: DecisionQuestion,
  body: string,
  credentials: ProviderCredential,
  signal: AbortSignal,
  fetcher?: typeof fetch,
  onRawResponse?: (text: string) => void
) => Promise<DecisionEvaluation>

type UnavailableReason = Extract<DecisionEvaluation, { status: 'unavailable' }>['reason']
export class DecisionProviderError extends Error {
  constructor(
    readonly reason: UnavailableReason,
    readonly detail?: string
  ) {
    super(`Decision evaluation unavailable: ${reason}`)
  }
}

/** The `error` a rejection body carries: its message cut to the detail cap, and its code. */
export function providerError(text: string | null): { detail?: string; code?: string } {
  let error: unknown
  try {
    error = (JSON.parse(text ?? '') as { error?: unknown } | null)?.error
  } catch {
    return {}
  }
  const fields = error && typeof error === 'object' ? (error as { message?: unknown; code?: unknown }) : undefined
  const message = typeof error === 'string' ? error : fields?.message
  const line = typeof message === 'string' ? message.replace(/\s+/g, ' ').trim() : ''
  // A cut never ends on half of a surrogate pair.
  const detail = line.slice(0, DECISION_UNAVAILABLE_DETAIL_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '')
  return {
    ...(detail ? { detail } : {}),
    ...(typeof fields?.code === 'string' ? { code: fields.code } : {})
  }
}

const MISSING_MODEL =
  /\b(does not exist|doesn't exist|not found|no such model|unknown model|invalid model|not a valid model|no endpoints found)\b/i
/** Whether a rejection says the requested model does not exist, as opposed to refusing the input. */
export const namesUnknownModel = (error: { detail?: string; code?: string }): boolean =>
  error.code === 'model_not_found' ||
  (!!error.detail && /\bmodel\b/i.test(error.detail) && MISSING_MODEL.test(error.detail))

async function readText(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) throw new DecisionProviderError('invalid_response')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 128 * 1024) throw new DecisionProviderError('invalid_response')
      chunks.push(value)
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export async function requestDecision(
  path: string,
  body: string,
  credentials: ProviderCredential,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
  onRawResponse?: (text: string) => void
): Promise<string> {
  const base = ProviderEndpoint.safeParse(credentials.endpoint)
  if (!base.success) throw new DecisionProviderError('credentials')
  const url = new URL(path, `${base.data.replace(/\/+$/, '')}/`)
  const headers = new Headers(credentials.headers)
  headers.set('authorization', `Bearer ${credentials.apiKey}`)
  headers.set('content-type', 'application/json')
  const response = await fetcher(url, { method: 'POST', headers, body, signal, redirect: 'error' })
  if (!response.ok) {
    // An error body is kept best effort for the evaluation record; only a rejection naming a missing model reads past the status.
    const text = await readText(response).catch(() => null)
    if (text !== null) onRawResponse?.(text)
    const error = providerError(text)
    const reason = [401, 403].includes(response.status)
      ? 'credentials'
      : [429, 529].includes(response.status)
        ? 'capacity'
        : [400, 404, 422].includes(response.status) && namesUnknownModel(error)
          ? 'unknown_model'
          : [400, 413, 422].includes(response.status)
            ? 'unsupported_input'
            : 'provider'
    throw new DecisionProviderError(reason, error.detail)
  }
  const text = await readText(response)
  onRawResponse?.(text)
  return text
}
