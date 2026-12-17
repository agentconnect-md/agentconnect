// The `mentioned` event (google-meeting-service.md §8.3): the agent's name in the live text, at most once per interval per meeting.

/** Scripts written without spaces between words, where a name is matched anywhere in the text. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Whether `text` says `name`: as a whole word, case and accents aside, or anywhere for a name in an unspaced script. */
export function mentions(text: string, name: string): boolean {
  const fold = (value: string): string => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  const wanted = fold(name).trim().replace(/\s+/g, ' ')
  if (!wanted) return false
  const said = fold(text).replace(/\s+/g, ' ')
  if (UNSPACED.test(wanted)) return said.includes(wanted)
  return new RegExp(`(?<![\\p{L}\\p{N}])${escape(wanted)}(?![\\p{L}\\p{N}])`, 'u').test(said)
}

/** Whether a mention may be sent now, given when the last one was. */
export function mentionDue(last: Date | null, now: Date, minIntervalSec: number): boolean {
  return !last || now.getTime() - last.getTime() >= minIntervalSec * 1000
}
