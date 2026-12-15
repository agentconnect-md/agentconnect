// Finds and launches the meeting's own headful Chrome: fresh profile, private HOME, DevTools on a dynamic port (§2.1).
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { executable, hasExited, stopTree, sweepGroupOnExit } from './process.js'
import { DEFAULT_SCREEN, type ScreenSize } from './xvfb.js'

// Google Chrome stable first (what joined in testing), then compatible Chromium builds.
const LINUX_NAMES = [
  'google-chrome-stable',
  'google-chrome',
  'chromium',
  'chromium-browser',
  'microsoft-edge-stable',
  'microsoft-edge'
]
const MAC_APPS = [
  'Google Chrome.app/Contents/MacOS/Google Chrome',
  'Chromium.app/Contents/MacOS/Chromium',
  'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
]
const WINDOWS_PATHS = ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe']

export interface FindOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  // Test seam: whether a path is an executable file.
  isExecutable?: (path: string) => boolean
}

/** The candidates findChrome tries, in order. */
export function chromeCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (platform === 'darwin') {
    const roots = ['/Applications', ...(env.HOME ? [join(env.HOME, 'Applications')] : [])]
    return MAC_APPS.flatMap((app) => roots.map((root) => `${root}/${app}`))
  }
  if (platform === 'win32') {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(
      (root): root is string => !!root
    )
    return WINDOWS_PATHS.flatMap((path) => roots.map((root) => `${root}\\${path}`))
  }
  return LINUX_NAMES.flatMap((name) =>
    (env.PATH ?? '')
      .split(delimiter)
      .filter(Boolean)
      .map((dir) => join(dir, name))
  )
}

/** Google Chrome stable first, then Chromium and Edge; undefined when none is installed. */
export function findChrome(options: FindOptions = {}): string | undefined {
  const isExecutable = options.isExecutable ?? executable
  return chromeCandidates(options.platform, options.env).find((path) => isExecutable(path))
}

// Switches only the launcher sets: the endpoint, the profile, and anything that would mark or hide the browser.
const LAUNCHER_ONLY = /^--(remote-debugging-|user-data-dir|headless|enable-automation|disable-blink-features)/

/** The caller's extra switches, without those the launcher owns. */
export const callerArgs = (args: readonly string[]): string[] =>
  args.filter((arg) => !LAUNCHER_ONLY.test(arg.replace(/^--?/, '--')))

export interface ChromeArgsOptions {
  profileDir: string
  size?: ScreenSize
  platform?: NodeJS.Platform
  extraArgs?: readonly string[]
}

/** Chrome's switches as Attendee launches it: headful, no GPU, no automation switch, fake camera and microphone. */
export function chromeArgs(options: ChromeArgsOptions): string[] {
  const size = options.size ?? DEFAULT_SCREEN
  return [
    '--autoplay-policy=no-user-gesture-required',
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    `--window-size=${size.width},${size.height}`,
    '--window-position=0,0',
    '--disable-extensions',
    '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled',
    // Meet refused SwiftShader's software WebGL at load; no GPU process means no WebGL at all, which joins.
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--password-store=basic',
    '--lang=en-US',
    ...((options.platform ?? process.platform) === 'linux' ? ['--ozone-platform=x11'] : []),
    ...callerArgs(options.extraArgs ?? []),
    `--user-data-dir=${options.profileDir}`,
    '--remote-debugging-port=0',
    'about:blank'
  ]
}

/** The DevTools socket from a profile's `DevToolsActivePort` (`<port>\n<path>`), or undefined until Chrome writes it. */
export function readDevtoolsUrl(profileDir: string): string | undefined {
  let text: string
  try {
    text = readFileSync(join(profileDir, 'DevToolsActivePort'), 'utf8')
  } catch {
    return undefined
  }
  const [port, path] = text.split('\n').map((line) => line.trim())
  if (!port || !/^\d+$/.test(port) || !path?.startsWith('/devtools/browser/')) return undefined
  return `ws://127.0.0.1:${port}${path}`
}

// No sound card on a cloud machine: without a PulseAudio sink, ALSA's default PCM becomes the null plugin so Chrome's audio opens.
const ASOUNDRC = 'pcm.!default { type null }\nctl.!default { type hw card 0 }\n'

/** Whether the caller routes the browser's audio to a PulseAudio sink or server of its own. */
export const pulseGiven = (env: NodeJS.ProcessEnv | undefined): boolean => !!(env?.PULSE_SINK || env?.PULSE_SERVER)

export interface LaunchChromeOptions {
  path: string
  // X display for Linux, e.g. ':99'.
  display?: string
  // Extra environment; a PULSE_SINK or PULSE_SERVER in it sends the call's audio there instead of the null device.
  env?: NodeJS.ProcessEnv
  extraArgs?: readonly string[]
  size?: ScreenSize
  timeoutMs?: number
}

export interface ChromeProcess {
  devtoolsUrl: string
  pid: number | undefined
  readonly exited: boolean
  onExit(listener: () => void): void
  // Stops the browser's process group and removes its profile and HOME.
  close(): Promise<void>
}

/** Starts Chrome on a fresh profile (and, on Linux, a private HOME) and waits for its DevTools endpoint. */
export async function launchChrome(options: LaunchChromeOptions): Promise<ChromeProcess> {
  const linux = process.platform === 'linux'
  const profileDir = mkdtempSync(join(tmpdir(), 'ac-meeting-profile-'))
  const homeDir = linux ? mkdtempSync(join(tmpdir(), 'ac-meeting-home-')) : undefined
  const cleanup = (): void => {
    rmSync(profileDir, { recursive: true, force: true })
    if (homeDir) rmSync(homeDir, { recursive: true, force: true })
  }
  if (homeDir && !pulseGiven(options.env)) writeFileSync(join(homeDir, '.asoundrc'), ASOUNDRC)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(homeDir ? { HOME: homeDir } : {}),
    ...(options.display ? { DISPLAY: options.display } : {}),
    ...options.env
  }
  let stderr = ''
  let child: ChildProcess
  try {
    child = spawn(options.path, chromeArgs({ profileDir, size: options.size, extraArgs: options.extraArgs }), {
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe']
    })
  } catch (error) {
    cleanup()
    throw error
  }
  sweepGroupOnExit(child)
  child.stderr?.on('data', (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000)))
  let spawnError: Error | undefined
  child.once('error', (error) => (spawnError = error))
  const close = async (): Promise<void> => {
    await stopTree(child)
    cleanup()
  }
  const deadline = Date.now() + (options.timeoutMs ?? 30_000)
  for (;;) {
    const devtoolsUrl = readDevtoolsUrl(profileDir)
    if (devtoolsUrl)
      return {
        devtoolsUrl,
        pid: child.pid,
        get exited() {
          return hasExited(child)
        },
        onExit: (listener) => {
          if (hasExited(child)) listener()
          else child.once('exit', () => listener())
        },
        close
      }
    if (spawnError || hasExited(child) || Date.now() > deadline) {
      await close()
      if (spawnError) throw spawnError
      const tail = stderr.trim().split('\n').slice(-3).join(' | ')
      throw new Error(hasExited(child) ? `Chrome exited at start: ${tail}` : 'Chrome did not open DevTools in time')
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}
