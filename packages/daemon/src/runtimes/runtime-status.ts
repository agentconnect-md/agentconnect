import { writeFileSync } from 'node:fs'
import type { FactsRuntimeProfile } from '@agentconnect.md/protocol'
import { runtimeStatusPath } from '../paths.js'

/** What `agentconnect status` prints per runtime; the CLI parses the same names (packages/cli/src/runtime-status.ts). */
export type RuntimeReadiness = 'ready' | 'login-required' | 'not-installed' | 'unconfirmed'

/** The console's `runtimeUsable` rule (packages/web/src/lib/data.ts): a pending or failed probe is not ready. */
export function runtimeReadiness(
  profile: Pick<FactsRuntimeProfile, 'unavailableReason' | 'authRequired' | 'acpProtocolVersion'>
): RuntimeReadiness {
  if (profile.unavailableReason) return 'not-installed'
  if (profile.authRequired) return 'login-required'
  return profile.acpProtocolVersion != null ? 'ready' : 'unconfirmed'
}

/** Rewrite the local readiness file; the pid lets a reader ignore what an earlier daemon left behind. */
export function writeRuntimeStatus(root: string, profiles: FactsRuntimeProfile[], pid = process.pid): void {
  const runtimes = profiles.filter((p) => !p.aliasOf).map((p) => ({ id: p.runtime, state: runtimeReadiness(p) }))
  writeFileSync(runtimeStatusPath(root), `${JSON.stringify({ pid, runtimes })}\n`, { mode: 0o600 })
}
