// Line search over Handbook facts (organization-handbook.md §5.3): any term matches, lines are ranked, and a literal substring still finds a line where text has no word boundaries.

/** Words that carry no meaning in a question; kept when a query holds nothing else. */
const STOP_WORDS = new Set(
  (
    'a an the is are was were be been do does did of to in on at for and or with by from as it its this that these those ' +
    'we our us you your i my me they their them he she his her what when where which who whom whose how why can could ' +
    'should would will shall may might must not no if then than so there here have has had about into'
  ).split(' ')
)
/** Endings two word forms may differ by and still be one word. */
const SUFFIXES = ['s', 'es', 'ed', 'd', 'ing', 'ly']
/** The share of a query's terms a line must hold, unless it holds the whole query. */
const TERM_FLOOR = 0.3

const isCjk = (char: string) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(char)
const isWord = (char: string) => /[\p{L}\p{N}_]/u.test(char)

/** A text's word tokens and its runs of text without word boundaries, lowercased. */
export function tokenize(text: string): { words: string[]; runs: string[] } {
  const words: string[] = []
  const runs: string[] = []
  let word = ''
  let run = ''
  const flush = () => {
    if (word) words.push(word)
    if (run) runs.push(run)
    word = ''
    run = ''
  }
  for (const char of text.toLowerCase()) {
    if (isCjk(char)) {
      if (word) flush()
      run += char
    } else if (isWord(char)) {
      if (run) flush()
      word += char
    } else flush()
  }
  flush()
  return { words, runs }
}

export interface SearchTerms {
  /** The whole query, lowercased with its spacing collapsed. */
  phrase: string
  words: string[]
  /** Runs of text without word boundaries, as written. */
  runs: string[]
  /** Each run's two-character pieces, or the run itself when it is one character. */
  pieces: string[]
}

/** A query's terms: its words without stop words, and each boundary-less run cut into two-character pieces. */
export function searchTerms(query: string): SearchTerms {
  const phrase = query.toLowerCase().replace(/\s+/g, ' ').trim()
  const { words, runs } = tokenize(phrase)
  const unique = [...new Set(words)]
  const meaningful = unique.filter((word) => !STOP_WORDS.has(word))
  const pieces = new Set<string>()
  for (const run of runs) {
    const chars = [...run]
    if (chars.length === 1) pieces.add(run)
    for (let i = 0; i + 1 < chars.length; i++) pieces.add(chars[i]! + chars[i + 1]!)
  }
  return { phrase, words: meaningful.length > 0 ? meaningful : unique, runs: [...new Set(runs)], pieces: [...pieces] }
}

/** Two forms of one word: equal, or one is the other plus a common ending. */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  return short.length >= 3 && long.startsWith(short) && SUFFIXES.includes(long.slice(short.length))
}

const escapeLike = (text: string) => text.replace(/[\\%_]/g, (char) => `\\${char}`)

/** `ILIKE` patterns that between them hold every line {@link rankFactLines} can match, so the database narrows before the ranking runs. */
export function searchLikePatterns(terms: SearchTerms): string[] {
  const literals = new Set<string>()
  if (terms.phrase) literals.add(terms.phrase)
  for (const word of terms.words) {
    literals.add(word)
    for (const suffix of SUFFIXES)
      if (word.endsWith(suffix) && word.length - suffix.length >= 3) literals.add(word.slice(0, -suffix.length))
  }
  for (const piece of terms.pieces) literals.add(piece)
  return [...literals].map((literal) => `%${escapeLike(literal)}%`)
}

/** How well a line answers the terms, or 0 when it holds too few of them. */
export function scoreFactLine(terms: SearchTerms, text: string): number {
  const lower = text.toLowerCase().replace(/\s+/g, ' ')
  const tokens = new Set(tokenize(lower).words)
  const whole = terms.phrase !== '' && lower.includes(terms.phrase)
  let matched = 0
  let score = 0
  for (const word of terms.words) {
    // A word matches whole, in another form, or, from three characters, as a literal substring.
    const points = tokens.has(word)
      ? 2
      : [...tokens].some((token) => sameWord(token, word))
        ? 1.5
        : word.length >= 3 && lower.includes(word)
          ? 1
          : 0
    if (points > 0) matched++
    score += points
  }
  for (const piece of terms.pieces) {
    if (!lower.includes(piece)) continue
    matched++
    score += [...piece].length > 1 ? 1 : 0.5
  }
  const total = terms.words.length + terms.pieces.length
  if (!whole && (total === 0 || matched < Math.max(1, Math.ceil(total * TERM_FLOOR)))) return 0
  // A run found whole says more than its pieces found apart, and the whole query more than its terms.
  for (const run of terms.runs) if ([...run].length > 1 && lower.includes(run)) score += [...run].length
  return score + (whole ? 3 : 0)
}

/** The lines that answer a query, best first; ties go to the newer line. */
export function rankFactLines<T extends { text: string; date: string }>(
  query: string,
  lines: readonly T[],
  limit: number
): (T & { score: number })[] {
  const terms = searchTerms(query)
  return lines
    .map((line) => ({ ...line, score: scoreFactLine(terms, line.text) }))
    .filter((line) => line.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) ||
        (a.text < b.text ? -1 : a.text > b.text ? 1 : 0)
    )
    .slice(0, limit)
}
