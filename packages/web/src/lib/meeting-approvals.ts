// What a member reads before they approve something in a meeting (google-meeting-service.md §8.5): all of it, as it is.

// Characters that reorder or hide the text around them; a visitor's words may have brought them in.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g

/** Text with the characters that hide or reorder it written out as `\uXXXX`. */
export const visibleText = (text: string): string =>
  text.replace(HIDDEN, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

/** A tool's arguments, one entry per argument in the order given; anything but an object is one entry without a name. */
export function shownArguments(args: unknown): { name: string; value: string }[] {
  if (args === undefined || args === null) return []
  if (typeof args !== 'object' || Array.isArray(args)) return [{ name: '', value: shownValue(args) }]
  return Object.entries(args).map(([name, value]) => ({ name: visibleText(name), value: shownValue(value) }))
}

/** JSON up to this long stays on one line. */
const ONE_LINE = 80

function shownValue(value: unknown): string {
  if (typeof value === 'string') return visibleText(value)
  const line = JSON.stringify(value) ?? String(value)
  return visibleText(line.length <= ONE_LINE ? line : JSON.stringify(value, null, 2))
}
