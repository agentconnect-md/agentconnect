import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { meetingLaunch } from './support.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// A PATH holding stand-ins for the named executables.
function path(...names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'meeting-support-'))
  dirs.push(dir)
  for (const name of names) {
    writeFileSync(join(dir, name), '#!/bin/sh\n')
    chmodSync(join(dir, name), 0o755)
  }
  return dir
}

const AUDIO = ['pulseaudio', 'pactl', 'parec', 'opusenc']

describe.skipIf(process.platform === 'win32')('meeting support (meeting-notetaker.md §4.1)', () => {
  it('joins on Linux with Chrome, Xvfb, PulseAudio and opusenc, and nowhere else', () => {
    const PATH = path('google-chrome-stable', 'Xvfb', ...AUDIO)
    const launch = meetingLaunch({ skip: () => [], platform: 'linux', env: { PATH } })
    expect(launch).toEqual({ options: { chrome: join(PATH, 'google-chrome-stable'), chromeArgs: [] } })
    expect(meetingLaunch({ skip: () => [], platform: 'darwin', env: { PATH } }).unsupported).toMatch(/Linux only/)
    expect(meetingLaunch({ skip: () => [], platform: 'win32', env: { PATH } }).unsupported).toMatch(/Linux only/)
  })

  it('says what is missing', () => {
    expect(meetingLaunch({ skip: () => [], platform: 'linux', env: { PATH: path('Xvfb') } }).unsupported).toMatch(
      /no Chrome/
    )
    expect(meetingLaunch({ skip: () => [], platform: 'linux', env: { PATH: path('chromium') } }).unsupported).toMatch(
      /Xvfb/
    )
    // The heartbeat's `meeting` needs the audio server and the encoder too.
    expect(
      meetingLaunch({ skip: () => [], platform: 'linux', env: { PATH: path('chromium', 'Xvfb', 'pactl', 'parec') } })
        .unsupported
    ).toBe('pulseaudio, opusenc are not installed on this Computer (packages pulseaudio, pulseaudio-utils, opus-tools)')
  })

  it("skips the launcher's wrappers and passes the image's sandbox and egress flags", () => {
    const wrappers = path('google-chrome-stable')
    const real = path('chromium', 'Xvfb', ...AUDIO)
    const env = { PATH: `${wrappers}:${real}`, AGENTCONNECT_COMPUTER_IMAGE: '1', AGENTCONNECT_EGRESS_PORT: '7690' }
    const launch = meetingLaunch({ skip: () => [wrappers], platform: 'linux', env })
    if (launch.unsupported !== undefined) throw new Error(launch.unsupported)
    expect(launch.options.chrome).toBe(join(real, 'chromium'))
    expect(launch.options.chromeArgs).toEqual(
      expect.arrayContaining(['--no-sandbox', '--proxy-server=http://127.0.0.1:7690'])
    )
  })
})
