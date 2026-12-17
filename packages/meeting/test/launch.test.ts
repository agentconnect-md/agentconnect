import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  callerArgs,
  chromeArgs,
  chromeCandidates,
  findChrome,
  launchChrome,
  readDevtoolsUrl,
  snapNameOf,
  snapProfileRoot,
  spkiList,
  type SnapProbe
} from '../src/chrome.js'
import { chromeLauncher, desktopSession, meetingDisplay } from '../src/join.js'
import { findXvfb, startXvfb, xvfbArgs } from '../src/xvfb.js'

const posix = process.platform !== 'win32'
const scratch = mkdtempSync(join(tmpdir(), 'ac-meeting-test-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const alive = (pid: number | undefined): boolean => {
  try {
    process.kill(pid!, 0)
    return true
  } catch {
    return false
  }
}

describe('chromeArgs', () => {
  it('launches headful with the flags that joined, a fresh profile and a dynamic DevTools port', () => {
    const args = chromeArgs({ profileDir: '/tmp/p', platform: 'linux' })
    expect(args).toEqual(
      expect.arrayContaining([
        '--disable-gpu',
        '--disable-blink-features=AutomationControlled',
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
        '--window-size=1920,1080',
        '--lang=en-US',
        '--no-first-run',
        '--ozone-platform=x11',
        '--user-data-dir=/tmp/p',
        '--remote-debugging-port=0'
      ])
    )
    expect(args.at(-1)).toBe('about:blank')
    expect(args.some((arg) => /headless|enable-automation|use-angle|swiftshader/.test(arg))).toBe(false)
    expect(chromeArgs({ profileDir: '/tmp/p', platform: 'darwin' })).not.toContain('--ozone-platform=x11')
  })

  it('mutes a browser whose call is recorded in the page, and keeps a desktop window unthrottled', () => {
    const plain = chromeArgs({ profileDir: '/tmp/p', platform: 'linux' })
    expect(plain).not.toContain('--mute-audio')
    const muted = chromeArgs({ profileDir: '/tmp/p', platform: 'linux', muted: true })
    expect(muted).toContain('--mute-audio')
    expect(muted).not.toContain('--disable-backgrounding-occluded-windows')
    const desktop = chromeArgs({ profileDir: '/tmp/p', platform: 'linux', desktop: true, ozone: 'wayland' })
    expect(desktop).toEqual(
      expect.arrayContaining([
        '--mute-audio',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        '--ozone-platform=wayland'
      ])
    )
  })

  it("keeps a caller's switches but never the launcher's own", () => {
    const extra = [
      '--no-sandbox',
      '--proxy-server=http://127.0.0.1:3128',
      '--headless=new',
      '--enable-automation',
      '-remote-debugging-port=9222',
      '--user-data-dir=/home/x',
      '--disable-blink-features=Foo',
      '--ignore-certificate-errors',
      '--ignore-certificate-errors-spki-list=AAAA',
      '--remote-debugging-pipe'
    ]
    expect(callerArgs(extra)).toEqual(['--no-sandbox', '--proxy-server=http://127.0.0.1:3128'])
    const args = chromeArgs({ profileDir: '/tmp/p', extraArgs: extra })
    expect(args).toContain('--no-sandbox')
    expect(args.filter((arg) => arg.startsWith('--user-data-dir'))).toEqual(['--user-data-dir=/tmp/p'])
  })
})

describe('chromeArgs for a runner', () => {
  const pin = (fill: string) => `${fill.repeat(43)}=`

  it('talks DevTools over the pipe instead of a port', () => {
    const args = chromeArgs({ profileDir: '/tmp/p', platform: 'linux', devtools: 'pipe' })
    expect(args).toContain('--remote-debugging-pipe')
    expect(args.some((arg) => arg.startsWith('--remote-debugging-port'))).toBe(false)
  })

  it('trusts only the pinned IdP certificates, joined by commas', () => {
    const args = chromeArgs({ profileDir: '/tmp/p', platform: 'linux', trustedSpki: [pin('A'), pin('b')] })
    expect(args).toContain(`--ignore-certificate-errors-spki-list=${pin('A')},${pin('b')}`)
    expect(chromeArgs({ profileDir: '/tmp/p', trustedSpki: [] }).some((arg) => arg.includes('spki'))).toBe(false)
  })

  it('refuses a pin that is not a base64 SHA-256 digest', () => {
    expect(spkiList([pin('Z')])).toBe(pin('Z'))
    for (const bad of ['', 'abc=', `${pin('A')},${pin('B')}`, `${'A'.repeat(43)} `])
      expect(() => spkiList([bad])).toThrow(/SPKI/)
  })
})

describe('findChrome', () => {
  it('prefers Google Chrome stable, then Chromium and Edge, on PATH', () => {
    const installed = new Set(['/usr/bin/chromium', '/opt/bin/google-chrome-stable', '/usr/bin/microsoft-edge'])
    const env = { PATH: '/usr/bin:/opt/bin' }
    expect(findChrome({ platform: 'linux', env, isExecutable: (path) => installed.has(path) })).toBe(
      '/opt/bin/google-chrome-stable'
    )
    installed.delete('/opt/bin/google-chrome-stable')
    expect(findChrome({ platform: 'linux', env, isExecutable: (path) => installed.has(path) })).toBe(
      '/usr/bin/chromium'
    )
    expect(findChrome({ platform: 'linux', env, isExecutable: () => false })).toBeUndefined()
  })

  it('looks in the usual install places on macOS and Windows', () => {
    expect(chromeCandidates('darwin', { HOME: '/Users/a' })[0]).toBe(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    )
    const windows = chromeCandidates('win32', { ProgramFiles: 'C:\\Program Files' })
    expect(windows[0]).toBe('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
    expect(windows).toContain('C:\\Program Files\\Chromium\\Application\\chrome.exe')
  })

  it("finds Ubuntu's snap Chromium even when a service's PATH lacks /snap/bin", () => {
    expect(chromeCandidates('linux', { PATH: '/usr/bin' }).at(-1)).toBe('/snap/bin/chromium')
    expect(
      findChrome({ platform: 'linux', env: { PATH: '/usr/bin' }, isExecutable: (p) => p === '/snap/bin/chromium' })
    ).toBe('/snap/bin/chromium')
  })
})

describe('snap Chromium', () => {
  const probe = (files: Record<string, { real?: string; head?: string }>): SnapProbe => ({
    realpath: (path) => {
      if (!(path in files)) throw new Error('ENOENT')
      return files[path]!.real ?? path
    },
    head: (path) => Object.values(files).find((file) => (file.real ?? '') === path)?.head ?? files[path]?.head ?? ''
  })

  it('names the snap behind /snap/bin, a link to the snap launcher, or the wrapper script Ubuntu ships', () => {
    expect(snapNameOf('/snap/bin/chromium', probe({}))).toBe('chromium')
    expect(snapNameOf('/usr/local/bin/chromium', probe({ '/usr/local/bin/chromium': { real: '/usr/bin/snap' } }))).toBe(
      'chromium'
    )
    const wrapper = '#!/bin/sh\n# transitional package\nexec /snap/bin/chromium "$@"\n'
    expect(snapNameOf('/usr/bin/chromium-browser', probe({ '/usr/bin/chromium-browser': { head: wrapper } }))).toBe(
      'chromium'
    )
  })

  it('takes a plain install, or a path it cannot read, for no snap', () => {
    const elf = '\u007fELF\u0002\u0001'
    expect(snapNameOf('/usr/bin/google-chrome-stable', probe({ '/usr/bin/google-chrome-stable': { head: elf } }))).toBe(
      undefined
    )
    expect(snapNameOf('/usr/bin/chromium', probe({}))).toBeUndefined()
  })

  it.skipIf(process.platform === 'win32')('reads only the head of a real file on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ac-snap-'))
    try {
      writeFileSync(join(dir, 'chromium-browser'), `#!/bin/sh\nexec /snap/bin/chromium "$@"\n${'#'.repeat(10_000)}`)
      writeFileSync(join(dir, 'chrome'), Buffer.concat([Buffer.alloc(8192), Buffer.from('/snap/bin/chromium')]))
      expect(snapNameOf(join(dir, 'chromium-browser'))).toBe('chromium')
      expect(snapNameOf(join(dir, 'chrome'))).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps a snap's profile under the snap's own directory in the real HOME", () => {
    expect(snapProfileRoot('/snap/bin/chromium', { HOME: '/home/agent' }, probe({}))).toBe(
      '/home/agent/snap/chromium/common'
    )
    expect(snapProfileRoot('/snap/bin/chromium', {}, probe({}))).toBeUndefined()
    expect(snapProfileRoot('/opt/chrome/chrome', { HOME: '/home/agent' }, probe({}))).toBeUndefined()
  })
})

describe('meetingDisplay', () => {
  const bin = mkdtempSync(join(scratch, 'bin-'))
  if (posix) {
    writeFileSync(join(bin, 'Xvfb'), '#!/bin/sh\n')
    chmodSync(join(bin, 'Xvfb'), 0o755)
  }

  it('uses a given display, else a private Xvfb when installed, else the desktop session', () => {
    expect(meetingDisplay({ display: ':5', platform: 'linux', env: {} })).toBe('given')
    if (posix) expect(meetingDisplay({ platform: 'linux', env: { PATH: bin, DISPLAY: ':0' } })).toBe('xvfb')
    expect(meetingDisplay({ platform: 'linux', env: { PATH: '/nowhere', DISPLAY: ':0' } })).toBe('desktop')
    expect(meetingDisplay({ platform: 'linux', env: { PATH: '/nowhere', WAYLAND_DISPLAY: 'wayland-0' } })).toBe(
      'desktop'
    )
    expect(meetingDisplay({ platform: 'darwin', env: {} })).toBe('desktop')
    expect(meetingDisplay({ platform: 'win32', env: {} })).toBe('desktop')
  })

  it('has nowhere to show on Linux with neither Xvfb nor a desktop session', () => {
    expect(meetingDisplay({ platform: 'linux', env: { PATH: '/nowhere' } })).toBeUndefined()
    expect(desktopSession('linux', {})).toBe(false)
    expect(desktopSession('freebsd', { DISPLAY: ':0' })).toBe(false)
  })
})

describe('readDevtoolsUrl', () => {
  it('reads DevToolsActivePort once Chrome has written it', () => {
    const dir = mkdtempSync(join(scratch, 'port-'))
    expect(readDevtoolsUrl(dir)).toBeUndefined()
    writeFileSync(join(dir, 'DevToolsActivePort'), '41234\n/devtools/browser/0b1d\n')
    expect(readDevtoolsUrl(dir)).toBe('ws://127.0.0.1:41234/devtools/browser/0b1d')
    writeFileSync(join(dir, 'DevToolsActivePort'), 'x\n/elsewhere\n')
    expect(readDevtoolsUrl(dir)).toBeUndefined()
  })
})

describe.skipIf(!posix)('launchChrome', () => {
  // A stand-in browser: records how it was started, writes DevToolsActivePort and stays up until signalled.
  const fake = join(scratch, 'fake-chrome')
  writeFileSync(
    fake,
    `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
const profile = args.find((arg) => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length)
fs.writeFileSync(process.env.FAKE_CHROME_LOG, JSON.stringify({ args, home: process.env.HOME, display: process.env.DISPLAY, sink: process.env.PULSE_SINK, server: process.env.PULSE_SERVER, asound: fs.existsSync(process.env.HOME + '/.asoundrc') }))
if (process.env.FAKE_CHROME_EXIT) { console.error('cannot open display'); process.exit(1) }
fs.writeFileSync(profile + '/DevToolsActivePort', '9222\\n/devtools/browser/fake\\n')
setInterval(() => {}, 1000)
`
  )
  chmodSync(fake, 0o755)

  it('starts on a fresh profile and private HOME, passes the display and env, and cleans up on close', async () => {
    const logs = [join(scratch, 'one.json'), join(scratch, 'two.json')]
    const pulse = { PULSE_SINK: 'meeting_0000aaaa', PULSE_SERVER: 'unix:/tmp/pulse/native' }
    const started = []
    for (const [i, log] of logs.entries())
      started.push(
        await launchChrome({
          path: fake,
          display: ':77',
          env: { FAKE_CHROME_LOG: log, ...(i === 0 ? pulse : {}) },
          extraArgs: ['--no-sandbox']
        })
      )
    const [one, two] = logs.map((log) => JSON.parse(readFileSync(log, 'utf8')))
    expect(started[0]!.devtoolsUrl).toBe('ws://127.0.0.1:9222/devtools/browser/fake')
    expect(one.display).toBe(':77')
    expect([one.sink, one.server]).toEqual([pulse.PULSE_SINK, pulse.PULSE_SERVER])
    expect(one.args).toContain('--no-sandbox')
    const profile = (record: { args: string[] }) =>
      record.args.find((arg) => arg.startsWith('--user-data-dir='))!.slice(16)
    expect(profile(one)).not.toBe(profile(two))
    expect(existsSync(profile(one))).toBe(true)
    if (process.platform === 'linux') {
      expect(one.home).not.toBe(process.env.HOME)
      // A PulseAudio sink takes the call's audio; without one, ALSA's null device does.
      expect(one.asound).toBe(false)
      expect(two.asound).toBe(true)
    }
    for (const chrome of started) {
      expect(alive(chrome.pid)).toBe(true)
      await chrome.close()
      expect(chrome.exited).toBe(true)
      expect(alive(chrome.pid)).toBe(false)
    }
    expect(existsSync(profile(one))).toBe(false)
    if (process.platform === 'linux') expect(existsSync(one.home)).toBe(false)
  })

  it('records in the page without a null ALSA device, and on a desktop keeps the HOME and display it was given', async () => {
    const page = join(scratch, 'page.json')
    const one = await launchChrome({ path: fake, display: ':77', pageAudio: true, env: { FAKE_CHROME_LOG: page } })
    const record = JSON.parse(readFileSync(page, 'utf8'))
    await one.close()
    expect(record.args).toContain('--mute-audio')
    if (process.platform === 'linux') {
      expect(record.home).not.toBe(process.env.HOME)
      expect(record.asound).toBe(false)
    }
    const desk = join(scratch, 'desktop.json')
    const two = await launchChrome({ path: fake, desktop: true, pageAudio: true, env: { FAKE_CHROME_LOG: desk } })
    const onDesktop = JSON.parse(readFileSync(desk, 'utf8'))
    await two.close()
    expect(onDesktop.home).toBe(process.env.HOME)
    expect(onDesktop.display).toBe(process.env.DISPLAY)
    expect(onDesktop.args).toEqual(expect.arrayContaining(['--mute-audio', '--disable-renderer-backgrounding']))
  })

  it('tells the caller each display and browser it starts', async () => {
    const children: { kind: string; pid: number }[] = []
    const display = process.platform === 'linux' && !!findXvfb()
    const launcher = chromeLauncher({
      chrome: fake,
      ...(display ? {} : { display: ':77' }),
      env: { FAKE_CHROME_LOG: join(scratch, 'child.json') },
      onChild: (child) => children.push(child)
    })
    // The stand-in speaks no DevTools, so the attempt fails after both started.
    await expect(launcher.open(1)).rejects.toThrow()
    await launcher.dispose()
    expect(children.map((child) => child.kind)).toEqual(display ? ['display', 'browser'] : ['browser'])
    for (const child of children) expect(alive(child.pid)).toBe(false)
  })

  // The same stand-in on the pipe: answers each NUL-ended command on fd 4 and exits when fd 3 closes.
  const piped = join(scratch, 'fake-chrome-pipe')
  writeFileSync(
    piped,
    `#!${process.execPath}
const fs = require('node:fs')
fs.writeFileSync(process.env.FAKE_CHROME_LOG, JSON.stringify({ args: process.argv.slice(2), tmp: process.env.TMPDIR, tmpExists: fs.existsSync(process.env.TMPDIR || '/nonexistent') }))
if (process.env.FAKE_CHROME_EXIT) { console.error('cannot open display'); process.exit(1) }
const out = fs.createWriteStream(null, { fd: 4 })
let buffered = ''
fs.createReadStream(null, { fd: 3 }).on('data', (chunk) => {
  buffered += chunk.toString()
  let end
  while ((end = buffered.indexOf('\\0')) >= 0) {
    const { id, method } = JSON.parse(buffered.slice(0, end))
    buffered = buffered.slice(end + 1)
    out.write(JSON.stringify({ id, result: method === 'Browser.getVersion' ? { product: 'Fake/1' } : {} }) + '\\0')
  }
}).on('end', () => process.exit(0))
setInterval(() => {}, 1000)
`
  )
  chmodSync(piped, 0o755)

  it('talks DevTools over fds 3 and 4, with a short TMPDIR of its own that close removes', async () => {
    const log = join(scratch, 'pipe.json')
    const chrome = await launchChrome({ path: piped, display: ':77', devtools: 'pipe', env: { FAKE_CHROME_LOG: log } })
    const record = JSON.parse(readFileSync(log, 'utf8'))
    expect(record.args).toContain('--remote-debugging-pipe')
    expect(chrome.devtoolsUrl).toBeUndefined()
    const connection = await chrome.connect()
    expect(await connection.send('Browser.getVersion')).toEqual({ product: 'Fake/1' })
    await expect(chrome.connect()).rejects.toThrow(/one connection/)
    if (process.platform === 'linux') {
      expect(record.tmp).toMatch(/^\/tmp\/acm-[A-Za-z0-9]{6}$/)
      expect(record.tmpExists).toBe(true)
    }
    await chrome.close()
    expect(connection.closed).toBe(true)
    if (process.platform === 'linux') expect(existsSync(record.tmp)).toBe(false)
  })

  it('reports a piped browser that exits at start', async () => {
    await expect(
      launchChrome({
        path: piped,
        devtools: 'pipe',
        env: { FAKE_CHROME_LOG: join(scratch, 'pipe-exit.json'), FAKE_CHROME_EXIT: '1' }
      })
    ).rejects.toThrow(/Chrome exited at start: cannot open display/)
  })

  it('reports a browser that exits at start', async () => {
    await expect(
      launchChrome({ path: fake, env: { FAKE_CHROME_LOG: join(scratch, 'exit.json'), FAKE_CHROME_EXIT: '1' } })
    ).rejects.toThrow(/Chrome exited at start: cannot open display/)
  })
})

describe('Xvfb', () => {
  it('asks Xvfb for a free display over -displayfd', () => {
    expect(xvfbArgs({ width: 1280, height: 720 })).toEqual([
      '-displayfd',
      '3',
      '-screen',
      '0',
      '1280x720x24',
      '-nolisten',
      'tcp',
      '-nolisten',
      'local',
      '-noreset',
      '-dpi',
      '96'
    ])
  })

  it.skipIf(!posix || !findXvfb())('starts on a display of its own and stops', async () => {
    const xvfb = await startXvfb({ size: { width: 640, height: 480 } })
    try {
      expect(xvfb.display).toMatch(/^:\d+$/)
      expect(alive(xvfb.pid)).toBe(true)
    } finally {
      await xvfb.stop()
    }
    expect(xvfb.exited).toBe(true)
  })

  it('fails as not installed without Xvfb', async () => {
    await expect(startXvfb({ command: join(scratch, 'no-such-xvfb') })).rejects.toThrow()
  })
})
