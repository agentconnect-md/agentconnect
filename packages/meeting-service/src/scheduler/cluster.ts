// The scheduler's Kubernetes surface (§4.3): meeting claims against the warm pool, and the pods they bound.
import { K8sApiError, type K8sHttp, type K8sList } from '@agentconnect.md/k8s-client'

const EXTENSIONS = 'extensions.agents.x-k8s.io/v1beta1'
/** The label a meeting claim and its pod carry; its value is the service's pod row id. */
export const MEETING_LABEL = 'agentconnect.md/meeting'
/** A browser container is named for its slot. */
export const BROWSER_CONTAINER = /^browser-(\d+)$/

export const claimName = (podRowId: string): string => `meeting-${podRowId}`

export interface ClusterClaim {
  name: string
  podRowId?: string
}

export interface ClusterContainer {
  slot: number
  restarts: number
  terminated: boolean
  /** When the container's current run started, if it is running. */
  startedAt?: Date
}

export interface ClusterPod {
  name: string
  uid: string
  podRowId: string
  ip?: string
  node?: string
  /** Its browser containers' image; every slot runs the same one. */
  image?: string
  /** Failed or Succeeded: its browsers are gone although the object is not. */
  finished: boolean
  browsers: ClusterContainer[]
}

export interface PoolCluster {
  createClaim(podRowId: string): Promise<void>
  deleteClaim(name: string): Promise<void>
  listClaims(): Promise<ClusterClaim[]>
  listPods(): Promise<ClusterPod[]>
}

interface PodObject {
  metadata?: { name?: string; uid?: string; labels?: Record<string, string> }
  spec?: { nodeName?: string; containers?: Array<{ name?: string; image?: string }> }
  status?: {
    phase?: string
    podIP?: string
    containerStatuses?: Array<{
      name?: string
      restartCount?: number
      state?: { terminated?: unknown; running?: { startedAt?: string } }
    }>
  }
}

interface ClaimObject {
  metadata?: { name?: string; labels?: Record<string, string> }
}

export function podFromObject(object: PodObject): ClusterPod | null {
  const name = object.metadata?.name
  const uid = object.metadata?.uid
  const podRowId = object.metadata?.labels?.[MEETING_LABEL]
  if (!name || !uid || !podRowId) return null
  const browsers: ClusterContainer[] = []
  for (const status of object.status?.containerStatuses ?? []) {
    const match = BROWSER_CONTAINER.exec(status.name ?? '')
    if (!match) continue
    browsers.push({
      slot: Number(match[1]),
      restarts: status.restartCount ?? 0,
      terminated: Boolean(status.state?.terminated),
      ...(status.state?.running?.startedAt ? { startedAt: new Date(status.state.running.startedAt) } : {})
    })
  }
  const phase = object.status?.phase
  const image = object.spec?.containers?.find((container) => BROWSER_CONTAINER.test(container.name ?? ''))?.image
  return {
    name,
    uid,
    podRowId,
    ...(object.status?.podIP ? { ip: object.status.podIP } : {}),
    ...(object.spec?.nodeName ? { node: object.spec.nodeName } : {}),
    ...(image ? { image } : {}),
    finished: phase === 'Failed' || phase === 'Succeeded',
    browsers: browsers.sort((a, b) => a.slot - b.slot)
  }
}

export function k8sPoolCluster(http: K8sHttp, namespace: string, warmPool: string): PoolCluster {
  const claims = `/apis/${EXTENSIONS}/namespaces/${namespace}/sandboxclaims`
  return {
    async createClaim(podRowId) {
      const labels = { [MEETING_LABEL]: podRowId }
      try {
        await http.json({
          method: 'POST',
          path: claims,
          body: {
            apiVersion: EXTENSIONS,
            kind: 'SandboxClaim',
            metadata: { name: claimName(podRowId), labels },
            spec: { warmPoolRef: { name: warmPool }, additionalPodMetadata: { labels } }
          }
        })
      } catch (error) {
        if (!(error instanceof K8sApiError && error.isAlreadyExists)) throw error
      }
    },
    async deleteClaim(name) {
      try {
        await http.json({ method: 'DELETE', path: `${claims}/${name}` })
      } catch (error) {
        if (!(error instanceof K8sApiError && error.isNotFound)) throw error
      }
    },
    async listClaims() {
      const list = await http.json<K8sList<ClaimObject>>({
        method: 'GET',
        path: claims,
        query: { labelSelector: MEETING_LABEL }
      })
      return (list.items ?? []).flatMap((item) => {
        const name = item.metadata?.name
        if (!name) return []
        const podRowId = item.metadata?.labels?.[MEETING_LABEL]
        return [{ name, ...(podRowId ? { podRowId } : {}) }]
      })
    },
    async listPods() {
      const list = await http.json<K8sList<PodObject>>({
        method: 'GET',
        path: `/api/v1/namespaces/${namespace}/pods`,
        query: { labelSelector: MEETING_LABEL }
      })
      return (list.items ?? []).flatMap((item) => podFromObject(item) ?? [])
    }
  }
}
