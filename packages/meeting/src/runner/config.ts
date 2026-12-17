// The runner's environment as the chart renders it for each browser container (google-meeting-service.md §5.1, §9.4).
import { readFileSync } from 'node:fs'

export interface RunnerConfig {
  slot: number
  slots: number
  // The ws(s) URL of meeting-api's /v1/runner/ws.
  url: string
  // The projected ServiceAccount token; it rotates, so it is read again at every dial and upload.
  tokenFile: string
  podName: string
  podIp: string
  nodeName: string
  healthPort: number
  heartbeatMs: number
}

export class ConfigError extends Error {
  override name = 'ConfigError'
}

const integer = (env: NodeJS.ProcessEnv, name: string, fallback?: number): number => {
  const raw = env[name]?.trim()
  if (!raw) {
    if (fallback !== undefined) return fallback
    throw new ConfigError(`${name} is required`)
  }
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} must be a whole number`)
  return Number(raw)
}

const text = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name]?.trim()
  if (!value) throw new ConfigError(`${name} is required`)
  return value
}

export function loadRunnerConfig(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const slot = integer(env, 'MEETING_SLOT')
  const slots = integer(env, 'MEETING_SLOTS')
  if (slots < 1 || slots > 64) throw new ConfigError('MEETING_SLOTS must be between 1 and 64')
  if (slot >= slots) throw new ConfigError('MEETING_SLOT must be below MEETING_SLOTS')
  const url = text(env, 'MEETING_RUNNER_URL')
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new ConfigError('MEETING_RUNNER_URL is not a URL')
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:')
    throw new ConfigError('MEETING_RUNNER_URL must be ws or wss')
  const healthPort = integer(env, 'MEETING_HEALTH_PORT', 8100 + slot)
  if (healthPort < 1 || healthPort > 65_535) throw new ConfigError('MEETING_HEALTH_PORT is not a port')
  const heartbeatSec = integer(env, 'MEETING_RUNNER_HEARTBEAT_SEC', 10)
  if (heartbeatSec < 1) throw new ConfigError('MEETING_RUNNER_HEARTBEAT_SEC must be at least 1')
  return {
    slot,
    slots,
    url,
    tokenFile: text(env, 'MEETING_RUNNER_TOKEN_FILE'),
    podName: text(env, 'POD_NAME'),
    podIp: text(env, 'POD_IP'),
    nodeName: env.NODE_NAME?.trim() ?? '',
    healthPort,
    heartbeatMs: heartbeatSec * 1000
  }
}

/** The HTTP origin of the runner URL, where uploads go: ws becomes http and wss https. */
export function uploadOrigin(url: string): string {
  const parsed = new URL(url)
  parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
  return parsed.origin
}

/** Reads the token file afresh; a missing or empty file throws. */
export function tokenReader(file: string): () => string {
  return () => {
    const token = readFileSync(file, 'utf8').trim()
    if (!token) throw new Error('the runner token file is empty')
    return token
  }
}
