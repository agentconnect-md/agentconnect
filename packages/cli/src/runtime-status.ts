import { readFileSync } from 'node:fs'
import { liveDaemonPid } from './daemon-live.js'
import { runtimeStatusPath } from './paths.js'

interface RuntimeStatus {
  id: string
  state: string
}

/** The live daemon's own report, or null when it has written none (an older daemon, or one still starting). */
function readRuntimeStatus(root: string, pid: number): RuntimeStatus[] | null {
  try {
    const parsed = JSON.parse(readFileSync(runtimeStatusPath(root), 'utf8')) as { pid?: unknown; runtimes?: unknown }
    if (parsed.pid !== pid || !Array.isArray(parsed.runtimes)) return null
    return parsed.runtimes.filter((r): r is RuntimeStatus => typeof r?.id === 'string' && typeof r?.state === 'string')
  } catch {
    return null
  }
}

/** The runtime half of `agentconnect status`; empty when no daemon is running from this root. */
export function runtimeStatusLines(root: string, selector: string): string[] {
  const pid = liveDaemonPid(root)
  if (pid === null) return []
  const runtimes = readRuntimeStatus(root, pid)
  if (runtimes === null) return ['runtimes: unknown (the running daemon has not reported them)']
  const detail = (r: RuntimeStatus): string => {
    if (r.state === 'ready') return 'ready'
    if (r.state === 'login-required') return `login required. Run \`${selector} auth --runtime ${r.id}\``
    if (r.state === 'not-installed') return 'not installed on this host'
    return 'not confirmed (its check is still running or failed; see the logs)'
  }
  const verdict = runtimes.some((r) => r.state === 'ready')
    ? 'yes'
    : runtimes.some((r) => r.state !== 'login-required' && r.state !== 'not-installed')
      ? 'not yet (no runtime is confirmed working)'
      : 'NO (no usable runtime, so agents on this daemon cannot answer)'
  if (runtimes.length === 0) return [`ready:    ${verdict}`, 'runtimes: none found on this host']
  return [`ready:    ${verdict}`, 'runtimes:', ...runtimes.map((r) => `  ${r.id}: ${detail(r)}`)]
}
