// What the table viewer shows of one parsed sheet (artifact-file-preview.md §4.3), kept free of the DOM so it can be tested.
import { utils, type CellObject, type WorkSheet } from 'xlsx'

/** A sheet shows at most this many rows and columns, and says so when it holds more (§5.2). */
export const SHEET_MAX_ROWS = 5000
export const SHEET_MAX_COLS = 200
/** Merged ranges read from one sheet; a file may declare any number of them. */
const MAX_MERGES = 20_000

export interface SheetCell {
  text: string
  /** The text is a formula the file saved without its result, written as `=SUM(A1:A3)`. */
  formula: boolean
  align: 'left' | 'right' | 'center'
  /** A solid fill as `#rrggbb`, with the text color that reads on it. */
  fill?: { background: string; color: string }
  rowSpan: number
  colSpan: number
}

export interface SheetModel {
  name: string
  /** Rows and columns shown. */
  rows: number
  cols: number
  /** Rows and columns the sheet holds; null where the parse stopped before counting them. */
  totalRows: number | null
  totalCols: number
  /** Column widths in pixels, where the file sets them. */
  widths: (number | undefined)[]
  /** The cell at a position, or null for one a merged cell covers. */
  cell: (row: number, col: number) => SheetCell | null
}

/** A column's letters: 0 is A, 26 is AA. */
export function columnName(index: number): string {
  let name = ''
  for (let n = index; n >= 0; n = Math.floor(n / 26) - 1) name = String.fromCharCode(65 + (n % 26)) + name
  return name
}

/** Black or white, whichever reads on a fill; the file's own text color is not read (§4.3). */
export function readableOn(rgb: string): string {
  const [r, g, b] = [0, 2, 4].map((at) => Number.parseInt(rgb.slice(at, at + 2), 16) / 255)
  const luminance = 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
  return luminance > 0.55 ? '#111827' : '#ffffff'
}

/** A formula with no cached result, as openpyxl writes one; a cell with a cached result shows that. */
function uncachedFormula(cell: CellObject | undefined): string | undefined {
  return cell?.t === 'z' && typeof cell.f === 'string' && cell.f !== '' ? `=${cell.f}` : undefined
}

function cellText(cell: CellObject | undefined): string {
  if (!cell || cell.t === 'z') return ''
  if (typeof cell.w === 'string') return cell.w
  if (cell.v === undefined || cell.v === null) return ''
  if (cell.v instanceof Date) return cell.v.toISOString().slice(0, 10)
  return typeof cell.v === 'boolean' ? (cell.v ? 'TRUE' : 'FALSE') : String(cell.v)
}

function cellFill(cell: CellObject | undefined): SheetCell['fill'] {
  const style = cell?.s as { patternType?: string; fgColor?: { rgb?: string } } | undefined
  const rgb = style?.patternType === 'solid' ? style.fgColor?.rgb : undefined
  if (typeof rgb !== 'string' || !/^[0-9a-f]{6}$/i.test(rgb)) return undefined
  return { background: `#${rgb.toLowerCase()}`, color: readableOn(rgb) }
}

/** The part of a sheet the viewer draws; the sheet must have been read with `dense` rows. */
export function sheetModel(name: string, sheet: WorkSheet): SheetModel {
  const data = (sheet['!data'] ?? []) as (CellObject | undefined)[][]
  const full = sheet['!fullref'] ?? sheet['!ref']
  const declared = typeof full === 'string' ? utils.decode_range(full) : null
  let widest = 0
  for (const row of data.slice(0, SHEET_MAX_ROWS)) widest = Math.max(widest, row?.length ?? 0)
  const rows = Math.min(data.length, SHEET_MAX_ROWS)
  const cols = Math.min(widest, SHEET_MAX_COLS)
  // A parse cut at the row limit reports the full range only for some formats; the others say just that there is more.
  const totalRows = data.length > SHEET_MAX_ROWS ? (sheet['!fullref'] && declared ? declared.e.r + 1 : null) : rows
  const totalCols = Math.max(widest, cols)

  /** Merged ranges by their top-left cell, and every other cell they cover. */
  const spans = new Map<number, { rowSpan: number; colSpan: number }>()
  const covered = new Set<number>()
  const key = (row: number, col: number): number => row * (SHEET_MAX_COLS + 1) + col
  for (const merge of (sheet['!merges'] ?? []).slice(0, MAX_MERGES)) {
    if (merge.s.r >= rows || merge.s.c >= cols) continue
    const lastRow = Math.min(merge.e.r, rows - 1)
    const lastCol = Math.min(merge.e.c, cols - 1)
    // A range that overlaps one already placed would break the table's grid, so it is drawn unmerged.
    let free = !spans.has(key(merge.s.r, merge.s.c))
    for (let r = merge.s.r; free && r <= lastRow; r += 1)
      for (let c = merge.s.c; free && c <= lastCol; c += 1)
        free = !covered.has(key(r, c)) && (!spans.has(key(r, c)) || (r === merge.s.r && c === merge.s.c))
    if (!free) continue
    spans.set(key(merge.s.r, merge.s.c), { rowSpan: lastRow - merge.s.r + 1, colSpan: lastCol - merge.s.c + 1 })
    for (let r = merge.s.r; r <= lastRow; r += 1)
      for (let c = merge.s.c; c <= lastCol; c += 1) if (r !== merge.s.r || c !== merge.s.c) covered.add(key(r, c))
  }

  const widths = Array.from({ length: cols }, (_, col) => {
    const width = sheet['!cols']?.[col]?.wpx
    return typeof width === 'number' && width > 0 ? Math.min(Math.max(width, 24), 600) : undefined
  })

  return {
    name,
    rows,
    cols,
    totalRows,
    totalCols,
    widths,
    cell: (row, col) => {
      if (covered.has(key(row, col))) return null
      const cell = data[row]?.[col]
      const span = spans.get(key(row, col))
      const align =
        cell?.t === 'n' || cell?.t === 'd' ? 'right' : cell?.t === 'b' || cell?.t === 'e' ? 'center' : 'left'
      const formula = uncachedFormula(cell)
      return {
        text: formula ?? cellText(cell),
        formula: formula !== undefined,
        align,
        fill: cellFill(cell),
        rowSpan: span?.rowSpan ?? 1,
        colSpan: span?.colSpan ?? 1
      }
    }
  }
}
