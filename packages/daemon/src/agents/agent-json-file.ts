import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs'

const PRIVATE_DIR_MODE = 0o700

function chmodIfNeeded(path: string, target: number | ((current: number) => number)): void {
  try {
    const current = statSync(path).mode & 0o777
    const mode = typeof target === 'function' ? target(current) : target
    if (current !== mode) chmodSync(path, mode)
  } catch (err) {
    if (process.platform !== 'win32') throw err
  }
}

export function ensurePrivateAgentDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: PRIVATE_DIR_MODE })
  chmodIfNeeded(path, PRIVATE_DIR_MODE)
}

/** Tighten a hand-authored or legacy agent.json before reading its secrets. */
export function protectAgentJson(file: string): void {
  if (!existsSync(file)) return
  chmodIfNeeded(file, (current) => current & 0o700)
}
