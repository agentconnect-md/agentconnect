// Finds and launches the meeting's own headful Chrome: fresh profile, private HOME, DevTools on a dynamic port or a pipe (§2.1).
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { CdpConnection, CdpError } from './cdp.js'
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
const WINDOWS_PATHS = [
  'Google\\Chrome\\Application\\chrome.exe',
  'Chromium\\Application\\chrome.exe',
  'Microsoft\\Edge\\Application\\msedge.exe'
]
// A service's PATH often lacks /snap/bin, where Ubuntu's Chromium lives.
const SNAP_CHROMIUM = '/snap/bin/chromium'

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
  return [
    ...LINUX_NAMES.flatMap((name) =>
      (env.PATH ?? '')
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, name))
    ),
    SNAP_CHROMIUM
  ]
}

/** File reads the snap check makes; tests pass fakes. */
export interface SnapProbe {
  realpath(path: string): string
  head(path: string): string
}

const fileProbe: SnapProbe = {
  realpath: (path) => realpathSync(path),
  head: (path) => {
    const fd = openSync(path, 'r')
    try {
      const buf = Buffer.alloc(4096)
      return buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString('latin1')
    } finally {
      closeSync(fd)
    }
  }
}

/** The snap a browser path runs (`chromium` for Ubuntu's Chromium), or undefined for a plain install. */
export function snapNameOf(path: string, probe: SnapProbe = fileProbe): string | undefined {
  const direct = /^\/snap\/bin\/([a-z0-9-]+)$/.exec(path)
  if (direct) return direct[1]
  try {
    const real = probe.realpath(path)
    if (real === '/usr/bin/snap') return /([a-z0-9-]+)$/.exec(path)?.[1]
    // Ubuntu's /usr/bin/chromium-browser is a short script that runs the snap.
    const head = probe.head(real)
    return head.startsWith('#!') ? /\/snap\/bin\/([a-z0-9-]+)/.exec(head)?.[1] : undefined
  } catch {
    return undefined
  }
}

/** Where a snap browser's profile must live: a snap's /tmp is its own, so a profile there is one the launcher cannot read. */
export function snapProfileRoot(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
  probe?: SnapProbe
): string | undefined {
  const name = snapNameOf(path, probe)
  return name && env.HOME ? join(env.HOME, 'snap', name, 'common') : undefined
}

/** Google Chrome stable first, then Chromium and Edge; undefined when none is installed. */
export function findChrome(options: FindOptions = {}): string | undefined {
  const isExecutable = options.isExecutable ?? executable
  return chromeCandidates(options.platform, options.env).find((path) => isExecutable(path))
}

// Switches only the launcher sets: the endpoint, the profile, certificate exceptions, and anything that would mark or hide the browser.
const LAUNCHER_ONLY =
  /^--(remote-debugging-|user-data-dir|headless|enable-automation|disable-blink-features|ignore-certificate-errors)/

/** The caller's extra switches, without those the launcher owns. */
export const callerArgs = (args: readonly string[]): string[] =>
  args.filter((arg) => !LAUNCHER_ONLY.test(arg.replace(/^--?/, '--')))

export interface ChromeArgsOptions {
  profileDir: string
  size?: ScreenSize
  platform?: NodeJS.Platform
  extraArgs?: readonly string[]
  // On a person's desktop: muted, and never throttled behind other windows.
  desktop?: boolean
  // Muted: the call is recorded inside the page, never from an audio device.
  muted?: boolean
  // The Linux display protocol; X11 unless only a Wayland session is there.
  ozone?: 'x11' | 'wayland'
  // DevTools on a dynamic loopback port (the default), or on fds 3 and 4 where several browsers share one loopback.
  devtools?: DevtoolsChannel
  // SHA-256 SPKI hashes (base64) of certificates trusted despite their issuer, e.g. a self-signed IdP's.
  trustedSpki?: readonly string[]
}

export type DevtoolsChannel = 'port' | 'pipe'

// A base64 SHA-256 digest: 43 characters and one `=`.
const SPKI = /^[A-Za-z0-9+/]{43}=$/

/** The SPKI pins Chrome is given; refuses anything that is not a base64 SHA-256 digest, so no list can widen the exception. */
export function spkiList(pins: readonly string[]): string {
  for (const pin of pins) if (!SPKI.test(pin)) throw new Error('an SPKI pin is not a base64 SHA-256 digest')
  return pins.join(',')
}

// A covered window on a desktop keeps its timers and captions live.
const DESKTOP_ARGS = [
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling'
]

/** Chrome's switches: headful, no GPU, no automation switch, fake camera and microphone. */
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
    ...((options.platform ?? process.platform) === 'linux' ? [`--ozone-platform=${options.ozone ?? 'x11'}`] : []),
    ...(options.desktop || options.muted ? ['--mute-audio'] : []),
    ...(options.desktop ? DESKTOP_ARGS : []),
    ...callerArgs(options.extraArgs ?? []),
    ...(options.trustedSpki?.length ? [`--ignore-certificate-errors-spki-list=${spkiList(options.trustedSpki)}`] : []),
    `--user-data-dir=${options.profileDir}`,
    options.devtools === 'pipe' ? '--remote-debugging-pipe' : '--remote-debugging-port=0',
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
  // On the desktop session: the person's own HOME and display, muted, in a profile of its own.
  desktop?: boolean
  // The call is recorded inside the page: muted, and no null ALSA device, whose clock breaks in-page recording.
  pageAudio?: boolean
  // Extra environment; a PULSE_SINK or PULSE_SERVER in it sends the call's audio there instead of the null device.
  env?: NodeJS.ProcessEnv
  extraArgs?: readonly string[]
  size?: ScreenSize
  timeoutMs?: number
  devtools?: DevtoolsChannel
  trustedSpki?: readonly string[]
}

export interface ChromeProcess {
  // The DevTools socket when DevTools is on a port.
  devtoolsUrl?: string
  pid: number | undefined
  readonly exited: boolean
  onExit(listener: () => void): void
  // The browser's DevTools connection: dialled on a port, or the pipe's one connection.
  connect(): Promise<CdpConnection>
  // Stops the browser's process group and removes its profile, HOME and TMPDIR.
  close(): Promise<void>
}

// A short directory: Chrome's singleton socket lives under TMPDIR, and a long path makes Chrome exit at start.
const SHORT_TMP_ROOT = '/tmp'

/** Starts Chrome on a fresh profile (and, on Linux off the desktop, a private HOME) and waits for its DevTools endpoint. */
export async function launchChrome(options: LaunchChromeOptions): Promise<ChromeProcess> {
  const linux = process.platform === 'linux'
  // A snap keeps the real HOME, which its confinement is built around, and a profile under it.
  const snapRoot = linux ? snapProfileRoot(options.path) : undefined
  if (snapRoot) mkdirSync(snapRoot, { recursive: true })
  const profileDir = mkdtempSync(join(snapRoot ?? tmpdir(), 'ac-meeting-profile-'))
  const homeDir = linux && !options.desktop && !snapRoot ? mkdtempSync(join(tmpdir(), 'ac-meeting-home-')) : undefined
  // A snap has a /tmp of its own, where a directory made here does not exist.
  const tmpDir = linux && !snapRoot ? mkdtempSync(join(SHORT_TMP_ROOT, 'acm-')) : undefined
  const ozone = linux && options.desktop && !process.env.DISPLAY && process.env.WAYLAND_DISPLAY ? 'wayland' : 'x11'
  const cleanup = (): void => {
    rmSync(profileDir, { recursive: true, force: true })
    if (homeDir) rmSync(homeDir, { recursive: true, force: true })
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
  }
  if (homeDir && !pulseGiven(options.env) && !options.pageAudio) writeFileSync(join(homeDir, '.asoundrc'), ASOUNDRC)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(homeDir ? { HOME: homeDir } : {}),
    ...(tmpDir ? { TMPDIR: tmpDir } : {}),
    ...(options.display ? { DISPLAY: options.display } : {}),
    ...options.env
  }
  let stderr = ''
  let child: ChildProcess
  try {
    const args = chromeArgs({
      profileDir,
      size: options.size,
      extraArgs: options.extraArgs,
      desktop: options.desktop,
      muted: options.pageAudio,
      ozone,
      devtools: options.devtools,
      trustedSpki: options.trustedSpki
    })
    child = spawn(options.path, args, {
      env,
      detached: process.platform !== 'win32',
      stdio: options.devtools === 'pipe' ? ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'ignore', 'pipe']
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
  const handle = (connect: () => Promise<CdpConnection>, devtoolsUrl?: string): ChromeProcess => ({
    ...(devtoolsUrl ? { devtoolsUrl } : {}),
    pid: child.pid,
    get exited() {
      return hasExited(child)
    },
    onExit: (listener) => {
      if (hasExited(child)) listener()
      else child.once('exit', () => listener())
    },
    connect,
    close
  })
  const failStart = async (): Promise<never> => {
    // A browser that closed its pipe is exiting; its exit names the failure better than a timeout.
    if (!hasExited(child) && !spawnError)
      await Promise.race([
        once(child, 'exit').catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 1000))
      ])
    const exited = hasExited(child)
    await close()
    if (spawnError) throw spawnError
    const tail = stderr.trim().split('\n').slice(-3).join(' | ')
    throw new Error(exited ? `Chrome exited at start: ${tail}` : 'Chrome did not open DevTools in time')
  }
  const timeoutMs = options.timeoutMs ?? 30_000
  if (options.devtools === 'pipe') {
    const connection = CdpConnection.overPipe(
      child.stdio[3] as NodeJS.WritableStream,
      child.stdio[4] as NodeJS.ReadableStream
    )
    // The first answer on the pipe is the browser ready; a closed pipe or an exit first is a failed start.
    const ready = await connection.send('Browser.getVersion', {}, undefined, timeoutMs).then(
      () => true,
      () => false
    )
    if (!ready || spawnError) {
      connection.close()
      return failStart()
    }
    let taken = false
    return handle(async () => {
      if (taken) throw new CdpError('the DevTools pipe has one connection')
      taken = true
      return connection
    })
  }
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const devtoolsUrl = readDevtoolsUrl(profileDir)
    if (devtoolsUrl) return handle(() => CdpConnection.connect(devtoolsUrl), devtoolsUrl)
    if (spawnError || hasExited(child) || Date.now() > deadline) return failStart()
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}
