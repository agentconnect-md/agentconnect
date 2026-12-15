// Whether this Computer can join a meeting (meeting-notetaker.md §4.1): Linux with Chrome, Xvfb, PulseAudio and opusenc.
import { findXvfb } from '@agentconnect.md/meeting'
import { chosenBrowser, imageFlags } from '../browser/launcher.js'
import { which } from '../linux/desktops-support.js'
import { AUDIO_COMMANDS } from './audio.js'
import type { MeetingLaunch } from './manager.js'

/** The browser a meeting starts, as the launcher picks one, with the image's sandbox and egress flags; or why there is none. */
export function meetingLaunch(options: {
  // The directories of the launcher's own wrappers, which are not browsers.
  skip: () => string[]
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}): MeetingLaunch {
  const env = options.env ?? process.env
  if ((options.platform ?? process.platform) !== 'linux')
    return { unsupported: 'this Computer joins meetings on Linux only' }
  const chrome = chosenBrowser(env, options.skip())
  if (!chrome) return { unsupported: 'no Chrome or Chromium is installed on this Computer' }
  if (!findXvfb(env)) return { unsupported: 'Xvfb is not installed on this Computer' }
  const missing = AUDIO_COMMANDS.filter((command) => !which(command, env.PATH ?? ''))
  if (missing.length)
    return {
      unsupported: `${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not installed on this Computer (packages pulseaudio, pulseaudio-utils, opus-tools)`
    }
  return { options: { chrome, chromeArgs: imageFlags(env) } }
}
