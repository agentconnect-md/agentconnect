import { SESSION_KINDS, type SessionKind } from './api'

const SESSION_FILTER_KEYS = ['agent', 'integration', 'channel', 'trigger'] as const

type SearchParamsReader = Pick<URLSearchParams, 'get' | 'getAll'>

/** The All sessions Type filter: repeated once per kind it shows, absent while it shows conversations alone. */
export const SESSION_TYPE_PARAM = 'type'
const DEFAULT_KINDS: readonly SessionKind[] = ['conversation']

export function isFlatSessionView(params: SearchParamsReader): boolean {
  return params.get('view') === 'flat'
}

/** The kinds the list shows, in a fixed order; conversations alone unless the address names others. */
export function sessionListKinds(params: SearchParamsReader): SessionKind[] {
  const named = new Set(params.getAll(SESSION_TYPE_PARAM))
  const kinds = SESSION_KINDS.filter((kind) => named.has(kind))
  return kinds.length > 0 ? kinds : [...DEFAULT_KINDS]
}

/** Whether the list shows conversations alone, the Type filter's resting state. */
export function isDefaultSessionKinds(kinds: readonly SessionKind[]): boolean {
  return kinds.length === DEFAULT_KINDS.length && DEFAULT_KINDS.every((kind) => kinds.includes(kind))
}

/** `params` with the Type filter set to `kinds`, every other key kept. */
export function withSessionListKinds(params: URLSearchParams, kinds: readonly SessionKind[]): URLSearchParams {
  const next = new URLSearchParams(params.toString())
  next.delete(SESSION_TYPE_PARAM)
  appendKinds(
    next,
    SESSION_KINDS.filter((kind) => kinds.includes(kind))
  )
  return next
}

function appendKinds(params: URLSearchParams, kinds: readonly SessionKind[]): void {
  if (kinds.length === 0 || isDefaultSessionKinds(kinds)) return
  for (const kind of kinds) params.append(SESSION_TYPE_PARAM, kind)
}

/** Query state that remains meaningful while moving between the Sessions list
 *  and one raw session. Unknown list modes are deliberately dropped. */
export function sessionListSearchParams(params: SearchParamsReader): URLSearchParams {
  const next = new URLSearchParams()
  if (isFlatSessionView(params)) next.set('view', 'flat')
  for (const key of SESSION_FILTER_KEYS) {
    const value = params.get(key)
    if (value && value !== 'all') next.set(key, value)
  }
  appendKinds(next, sessionListKinds(params))
  return next
}
