// The `mentioned` event (google-meeting-service.md §8.5): the agent's spoken name in the live text or, without one, its display name at most once per interval.

/** Scripts written without spaces between words, where a name is matched anywhere in the text. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Whether `text` says `name`: as a whole word, case and accents aside, or anywhere for a name in an unspaced script. */
export const mentions = (text: string, name: string): boolean => says(text, name, '[\\p{L}\\p{N}]')

/** Whether `text` says the spoken name (§8.5): as `mentions`, but a neighbour in an unspaced script does not make it part of a longer word. */
export const saysSpokenName = (text: string, name: string): boolean =>
  says(text, name, `(?!${UNSPACED.source})[\\p{L}\\p{N}]`)

function says(text: string, name: string, wordChar: string): boolean {
  const fold = (value: string): string => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  const wanted = fold(name).trim().replace(/\s+/g, ' ')
  if (!wanted) return false
  const said = fold(text).replace(/\s+/g, ' ')
  if (UNSPACED.test(wanted)) return said.includes(wanted)
  return new RegExp(`(?<!${wordChar})${escape(wanted)}(?!${wordChar})`, 'u').test(said)
}

/** Whether a mention may be sent now, given when the last one was. */
export function mentionDue(last: Date | null, now: Date, minIntervalSec: number): boolean {
  return !last || now.getTime() - last.getTime() >= minIntervalSec * 1000
}
