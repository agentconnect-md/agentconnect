import { metrics } from '@opentelemetry/api'

/** What an ask is: an MCP tool approval, a URL-mode consent, or a question for the reader. */
export type ElicitKind = 'approval' | 'url' | 'question'

/** Which road answered the ask; only `chat` and `webchat` put a card in front of a person. */
export type ElicitPath = 'auto' | 'suppressed' | 'api_caller' | 'editor' | 'webchat' | 'chat' | 'unrenderable'

/** The ACP action handed back, or `none` when the daemon returned no response at all. */
export type ElicitAction = 'accept' | 'decline' | 'cancel' | 'none'

/** One ask's labels, filled in as `onAcpElicit` learns them; never agent text or ids, which would explode cardinality. */
export interface ElicitTrace {
  platform?: string
  kind?: ElicitKind
  path?: ElicitPath
}

export interface ElicitMetrics {
  received(platform: string, kind: ElicitKind): void
  resolved(platform: string, kind: ElicitKind, path: ElicitPath, action: ElicitAction): void
}

const meter = metrics.getMeter('@agentconnect.md/daemon-elicitation', '1.0.0')
const received = meter.createCounter('elicitation_received_total')
const resolved = meter.createCounter('elicitation_resolved_total')

export const defaultElicitMetrics: ElicitMetrics = {
  received(platform, kind) {
    received.add(1, { platform, kind })
  },
  resolved(platform, kind, path, action) {
    resolved.add(1, { platform, kind, path, action })
  }
}
