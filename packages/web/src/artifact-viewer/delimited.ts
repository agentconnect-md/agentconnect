// A delimited file read as nothing but fields of text (artifact-file-preview.md §4.3); no format is guessed and no value is interpreted.

const CANDIDATES = [',', ';', '\t', '|']
/** How much of the file is looked at to choose a separator. */
const SNIFF_CHARS = 64 * 1024

/** The separator a CSV uses: the candidate that splits its first line most often outside quotes, a comma when none does. */
export function sniffSeparator(text: string): string {
  const counts = new Map(CANDIDATES.map((candidate) => [candidate, 0]))
  let quoted = false
  for (let at = 0; at < Math.min(text.length, SNIFF_CHARS); at += 1) {
    const char = text[at]!
    if (char === '"') quoted = !quoted
    else if (!quoted && (char === '\n' || char === '\r')) break
    else if (!quoted && counts.has(char)) counts.set(char, counts.get(char)! + 1)
  }
  let best = ','
  for (const candidate of CANDIDATES) if (counts.get(candidate)! > counts.get(best)!) best = candidate
  return best
}

/** The rows of a delimited text, each field as written: quotes are removed and doubled quotes joined, nothing else changes. Stops after `maxRows`. */
export function parseDelimited(text: string, separator: string, maxRows: number): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let at = 0
  const endRow = (): void => {
    row.push(field)
    // A file's last line break ends its last row; it does not start an empty one.
    if (row.length > 1 || row[0] !== '' || at < text.length) rows.push(row)
    row = []
    field = ''
  }
  while (at < text.length && rows.length < maxRows) {
    const char = text[at]!
    if (char === '"' && field === '') {
      // A quoted field runs to its closing quote, taking separators and line breaks as text.
      at += 1
      for (;;) {
        const close = text.indexOf('"', at)
        if (close === -1) {
          field += text.slice(at)
          at = text.length
          break
        }
        field += text.slice(at, close)
        at = close + 1
        if (text[at] !== '"') break
        field += '"'
        at += 1
      }
    } else if (char === separator) {
      row.push(field)
      field = ''
      at += 1
    } else if (char === '\n' || char === '\r') {
      at += char === '\r' && text[at + 1] === '\n' ? 2 : 1
      endRow()
    } else {
      field += char
      at += 1
    }
  }
  if (rows.length < maxRows && (field !== '' || row.length > 0)) endRow()
  return rows
}
