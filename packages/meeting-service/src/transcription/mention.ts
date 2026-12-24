// The `mentioned` event (google-meeting-service.md §8.5): the agent's name in the live text, at most once per interval where no question can be answered.

import { SCREEN_COMMANDS } from '@agentconnect.md/protocol'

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

/** The switch for shared screens as `text` uses it by a name directly followed by a command (§7.6): the last one said, and the text without them. */
export function spokenCommand(text: string, agentName: string): { on: boolean | undefined; rest: string } {
  const folded = (value: string): string =>
    spaced(value).replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim()
  const names = [agentName, ...NOTETAKER_NAMES].map(folded).filter(Boolean)
  const commands = [...SCREEN_COMMANDS.on, ...SCREEN_COMMANDS.off]
  const any = (words: readonly string[]): string => words.map(escape).join('|')
  // Only spaces and punctuation stand between the two, and the command ends its sentence.
  const said = new RegExp(
    `(?<!(?!${UNSPACED.source})[\\p{L}\\p{N}])(?:${any(names)})(?:[\\s\\p{P}]+|(?<=${UNSPACED.source})|(?=${UNSPACED.source}))(${any(commands)})\\s*(?:[.!?。！？…]+|$)`,
    'gu'
  )
  let on: boolean | undefined
  const rest = folded(text).replace(said, (_, command: string) => {
    on = (SCREEN_COMMANDS.on as readonly string[]).includes(command)
    return ' '
  })
  return { on, rest: on === undefined ? text : rest.trim() }
}

/** Whether a chat message is, as a whole, one of the switch's typed commands, which the runner carries out (§7.6). */
export function isTypedCommand(text: string): boolean {
  const said = text
    .normalize('NFKC')
    .trim()
    .replace(/[.!。]$/, '')
    .trimEnd()
    .replace(/\s+/g, ' ')
    .toLowerCase()
  return [...SCREEN_COMMANDS.on, ...SCREEN_COMMANDS.off].some((command) => command === said)
}

/** Whether a mention may be sent now, given when the last one was. */
export function mentionDue(last: Date | null, now: Date, minIntervalSec: number): boolean {
  return !last || now.getTime() - last.getTime() >= minIntervalSec * 1000
}
