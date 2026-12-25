// The `mentioned` event (google-meeting-service.md §8.5): the agent's name in the live text, at most once per interval where no question can be answered.

import { RECORDING_COMMANDS, type RecordingCommand } from '@agentconnect.md/protocol'

/** Scripts written without spaces between words, where a name is matched anywhere in the text. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Whether `text` says `name`: as a whole word, case and accents aside, or anywhere for a name in an unspaced script. */
export const mentions = (text: string, name: string): boolean => says(text, name, '[\\p{L}\\p{N}]')

/** What every agent answers to beside its own name (§8.5). */
export const NOTETAKER_NAMES = ['notetaker', 'note taker', '会议纪要员', '纪要员']

/** Whether `text` calls the agent (§8.5), `name` null where no question can be answered: as `mentions`, but hyphens and underscores are spaces, and a neighbour in an unspaced script does not make a name part of a longer word. */
export const callsAgent = (text: string, name: string | null): boolean =>
  name !== null &&
  [name, ...NOTETAKER_NAMES].some((n) => says(spaced(text), spaced(n), `(?!${UNSPACED.source})[\\p{L}\\p{N}]`))

const spaced = (value: string): string => value.normalize('NFKD').replace(/[\p{Pd}_]/gu, ' ')

function says(text: string, name: string, wordChar: string): boolean {
  const fold = (value: string): string => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  const wanted = fold(name).trim().replace(/\s+/g, ' ')
  if (!wanted) return false
  const said = fold(text).replace(/\s+/g, ' ')
  if (UNSPACED.test(wanted)) return said.includes(wanted)
  return new RegExp(`(?<!${wordChar})${escape(wanted)}(?!${wordChar})`, 'u').test(said)
}

/** The commands a meeting listens to: those for shared screens only where they may be recorded (§7.6). */
export const commandsOf = (screens: boolean): RecordingCommand[] =>
  (Object.keys(RECORDING_COMMANDS) as RecordingCommand[]).filter((command) => screens || !command.endsWith('_video'))

const commandOf = (said: string, screens: boolean): RecordingCommand | undefined =>
  commandsOf(screens).find((command) => (RECORDING_COMMANDS[command] as readonly string[]).includes(said))

/** What a text asks of the two switches, by the last command for each; `both` when one command stopped both. */
export interface SpokenTurn {
  audio?: boolean
  screen?: boolean
  both?: true
}

/** The switches as `text` uses them by a name directly followed by a command (§7.6), and the text without the commands. */
export function spokenCommand(text: string, agentName: string, screens: boolean): { turn: SpokenTurn; rest: string } {
  const folded = (value: string): string =>
    spaced(value).replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim()
  const names = [agentName, ...NOTETAKER_NAMES].map(folded).filter(Boolean)
  const commands = commandsOf(screens).flatMap((command) => [...RECORDING_COMMANDS[command]])
  const any = (words: readonly string[]): string => words.map(escape).join('|')
  // Only spaces and punctuation stand between the two, and the command ends its sentence.
  const said = new RegExp(
    `(?<!(?!${UNSPACED.source})[\\p{L}\\p{N}])(?:${any(names)})(?:[\\s\\p{P}]+|(?<=${UNSPACED.source})|(?=${UNSPACED.source}))(${any(commands)})\\s*(?:[.!?。！？…]+|$)`,
    'gu'
  )
  let turn: SpokenTurn = {}
  const rest = folded(text).replace(said, (_, words: string) => {
    const command = commandOf(words, screens)!
    const on = command.startsWith('start')
    if (command === 'stop_all') turn = { audio: false, screen: false, both: true }
    else {
      const { both: _both, ...now } = turn
      turn = { ...now, [command.endsWith('audio') ? 'audio' : 'screen']: on }
    }
    return ' '
  })
  return { turn, rest: turn.audio === undefined && turn.screen === undefined ? text : rest.trim() }
}

/** Whether a chat message is, as a whole, one of the typed commands, which the runner carries out (§7.6). */
export function isTypedCommand(text: string, screens: boolean): boolean {
  const said = text
    .normalize('NFKC')
    .trim()
    .replace(/[.!。]$/, '')
    .trimEnd()
    .replace(/\s+/g, ' ')
    .toLowerCase()
  return commandOf(said, screens) !== undefined
}

/** Whether a mention may be sent now, given when the last one was. */
export function mentionDue(last: Date | null, now: Date, minIntervalSec: number): boolean {
  return !last || now.getTime() - last.getTime() >= minIntervalSec * 1000
}
