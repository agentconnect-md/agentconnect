// Child process groups: started detached on POSIX so one signal reaches a browser and all its helpers.
import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join, win32 } from 'node:path'

export const hasExited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null

/** Signals a detached child's whole group (POSIX) or tree (`taskkill /T` on Windows). */
export function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid === undefined || hasExited(child)) return
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
    const killer = spawn(win32.join(root, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true
    })
    killer.once('error', () => child.kill(signal))
    return
  }
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // Already gone.
    }
  }
}

/** Sweeps a detached child's group the moment its leader exits, while the group id cannot yet be reused. */
export function sweepGroupOnExit(child: ChildProcess): void {
  child.once('exit', () => {
    if (child.pid === undefined || process.platform === 'win32') return
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      // The group is empty.
    }
  })
}

/** SIGTERM to the tree, SIGKILL after `graceMs`; resolves once the child has exited. */
export async function stopTree(child: ChildProcess, graceMs = 5000): Promise<void> {
  if (child.pid === undefined || hasExited(child)) return
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
  })
  signalTree(child, 'SIGTERM')
  let timer: NodeJS.Timeout | undefined
  const killed = await Promise.race([
    exited.then(() => false),
    new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), graceMs)))
  ])
  clearTimeout(timer)
  if (!killed) return
  signalTree(child, 'SIGKILL')
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))])
}

export const executable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** The first `name` on PATH that is an executable file. */
export function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  isExecutable: (path: string) => boolean = executable
): string | undefined {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir && isExecutable(join(dir, name))) return join(dir, name)
  }
  return undefined
}
