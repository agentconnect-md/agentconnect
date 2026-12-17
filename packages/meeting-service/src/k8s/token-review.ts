// A runner proves its pod and slot with its container's projected token, checked by TokenReview with the five checks the CP applies (§9.1).
import type { K8sHttp } from '@agentconnect.md/k8s-client'
import { RUNNER_SLOTS_MAX, runnerTokenAudience } from '@agentconnect.md/protocol'

const POD_NAME = 'authentication.kubernetes.io/pod-name'
const POD_UID = 'authentication.kubernetes.io/pod-uid'

export interface RunnerIdentity {
  podName: string
  podUid: string
  slot: number
}

export interface ExpectedRunner {
  namespace: string
  serviceAccount: string
}

const SLOT_AUDIENCES = Array.from({ length: RUNNER_SLOTS_MAX }, (_, slot) => runnerTokenAudience(slot))

export type ReviewToken = (token: string) => Promise<RunnerIdentity | null>

interface TokenReviewStatus {
  authenticated?: boolean
  audiences?: string[]
  user?: { username?: string; extra?: Record<string, string[]> }
}

/** Authenticated, exactly one slot audience echoed, a ServiceAccount subject, the expected account and namespace, and bound to a pod. */
export function runnerFromReview(status: TokenReviewStatus, expected: ExpectedRunner): RunnerIdentity | null {
  if (status.authenticated !== true) return null
  const slots = (status.audiences ?? []).map((audience) => SLOT_AUDIENCES.indexOf(audience)).filter((slot) => slot >= 0)
  if (slots.length !== 1) return null
  if (status.user?.username !== `system:serviceaccount:${expected.namespace}:${expected.serviceAccount}`) return null
  const podName = status.user.extra?.[POD_NAME]?.[0]
  const podUid = status.user.extra?.[POD_UID]?.[0]
  return podName && podUid ? { podName, podUid, slot: slots[0]! } : null
}

/** Reviews a token with the API server, caching an answer for a minute so uploads do not review every part. */
export function tokenReviewer(http: K8sHttp, expected: ExpectedRunner, now: () => number = Date.now): ReviewToken {
  const cache = new Map<string, { at: number; identity: RunnerIdentity | null }>()
  return async (token) => {
    const hit = cache.get(token)
    if (hit && now() - hit.at < 60_000) return hit.identity
    const review = await http.json<{ status?: TokenReviewStatus }>({
      method: 'POST',
      path: '/apis/authentication.k8s.io/v1/tokenreviews',
      body: {
        apiVersion: 'authentication.k8s.io/v1',
        kind: 'TokenReview',
        spec: { token, audiences: SLOT_AUDIENCES }
      }
    })
    const identity = runnerFromReview(review.status ?? {}, expected)
    if (cache.size > 1000) cache.clear()
    cache.set(token, { at: now(), identity })
    return identity
  }
}
