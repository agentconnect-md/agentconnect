// A private Xvfb display for the meeting browser: never a desktop a person or the viewer sees (meeting-notetaker.md §4.1).
import { spawn, type ChildProcess } from 'node:child_process'
import { findExecutable, hasExited, stopTree, sweepGroupOnExit } from './process.js'

export interface ScreenSize {
  width: number
  height: number
}

export const DEFAULT_SCREEN: ScreenSize = { width: 1920, height: 1080 }

/** Xvfb's arguments: a free display it picks and writes to fd 3, reachable only through its socket file, never TCP or an abstract socket. */
export function xvfbArgs(size: ScreenSize = DEFAULT_SCREEN): string[] {
  return [
    '-displayfd',
    '3',
    '-screen',
    '0',
    `${size.width}x${size.height}x24`,
    // Containers of one pod share a network namespace, which is also where abstract sockets live.
    '-nolisten',
    'tcp',
    '-nolisten',
    'local',
    '-noreset',
    '-dpi',
    '96'
  ]
}

export interface XvfbHandle {
  // e.g. ':99'.
  display: string
  pid: number | undefined
  readonly exited: boolean
  stop(): Promise<void>
}

export interface XvfbOptions {
  size?: ScreenSize
  // The Xvfb binary; found on PATH when absent.
  command?: string
  timeoutMs?: number
}

/** Xvfb on PATH, if installed. */
export const findXvfb = (env: NodeJS.ProcessEnv = process.env): string | undefined => findExecutable('Xvfb', env)

/** Starts Xvfb in its own process group; the caller stops the returned handle. */
export function startXvfb(options: XvfbOptions = {}): Promise<XvfbHandle> {
  const command = options.command ?? findXvfb()
  if (!command) return Promise.reject(Object.assign(new Error('Xvfb is not installed'), { code: 'ENOENT' }))
  const xvfb: ChildProcess = spawn(command, xvfbArgs(options.size), {
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe', 'pipe']
  })
  sweepGroupOnExit(xvfb)
  let stderr = ''
  xvfb.stderr?.on('data', (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-400)))
  return new Promise((resolve, reject) => {
    let number = ''
    const fail = (error: Error): void => {
      clearTimeout(timer)
      void stopTree(xvfb)
      reject(error)
    }
    const timer = setTimeout(() => fail(new Error('Xvfb did not start in time')), options.timeoutMs ?? 10_000)
    ;(xvfb.stdio[3] as NodeJS.ReadableStream).on('data', (chunk: Buffer) => {
      number += chunk.toString()
      if (!number.includes('\n')) return
      clearTimeout(timer)
      resolve({
        display: `:${number.trim()}`,
        pid: xvfb.pid,
        get exited() {
          return hasExited(xvfb)
        },
        stop: () => stopTree(xvfb)
      })
    })
    xvfb.once('error', fail)
    xvfb.once('exit', (code) => fail(new Error(`Xvfb exited (${code}): ${stderr.trim().split('\n').pop() ?? ''}`)))
  })
}
