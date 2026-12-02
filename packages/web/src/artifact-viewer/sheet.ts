// The table viewer (artifact-file-preview.md §4.3): a workbook parsed by SheetJS, or a delimited file split into fields, drawn as a read-only table the page owns.
import { read, type WorkBook, type WorkSheet } from 'xlsx'
import { parseDelimited, sniffSeparator } from './delimited'
import { columnName, SHEET_MAX_ROWS, sheetModel, type SheetModel } from './sheet-model'
import { measureZip, type ZipLimits } from './zip-guard'

export type SheetKind = 'workbook' | 'csv' | 'tsv'

/** What a workbook's container may inflate to: ten times the size the console previews. */
export const WORKBOOK_ZIP_LIMITS: ZipLimits = { maxEntries: 20_000, maxBytes: 200 * 1024 * 1024 }
/** Rows drawn at first, and with each step as the reader nears the last one drawn. */
const FIRST_ROWS = 100
const MORE_ROWS = 200

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]
const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
const startsWith = (bytes: Uint8Array, magic: number[]): boolean => magic.every((byte, at) => bytes[at] === byte)

/** The lines the table viewer writes itself; a console language not listed here reads the English ones. */
export const SHEET_TEXT = {
  en: {
    rows: (shown: string, total: string) => `Showing the first ${shown} of ${total} rows.`,
    rowsOnly: (shown: string) => `Showing the first ${shown} rows.`,
    cols: (shown: string, total: string) => `Showing the first ${shown} of ${total} columns.`,
    more: 'Download the file for the rest.',
    empty: 'This sheet is empty.'
  },
  'zh-CN': {
    rows: (shown: string, total: string) => `仅显示前 ${shown} 行，共 ${total} 行。`,
    rowsOnly: (shown: string) => `仅显示前 ${shown} 行。`,
    cols: (shown: string, total: string) => `仅显示前 ${shown} 列，共 ${total} 列。`,
    more: '下载文件可查看全部内容。',
    empty: '此工作表为空。'
  }
} as const
type Lang = keyof typeof SHEET_TEXT

/** Parse the bytes as the kind says: a workbook by its container, a delimited file as fields of text. */
export async function readSheets(bytes: Uint8Array, kind: SheetKind): Promise<WorkBook> {
  if (kind !== 'workbook') {
    // The viewer splits a delimited file itself: the library guesses a format from how a text begins, and would read `<table>` or `ID` as another one.
    const text = new TextDecoder().decode(bytes)
    const rows = parseDelimited(text, kind === 'tsv' ? '\t' : sniffSeparator(text), SHEET_MAX_ROWS + 1)
    const data = rows.map((row) => row.map((value) => ({ t: 's' as const, v: value, w: value })))
    return { SheetNames: ['Sheet1'], Sheets: { Sheet1: { '!data': data } as WorkSheet } }
  }
  // Only the two workbook containers are read; the parser would otherwise guess at HTML and a dozen text formats.
  if (!startsWith(bytes, ZIP_MAGIC) && !startsWith(bytes, CFB_MAGIC)) throw new Error('the file is not a workbook')
  // A ZIP is given to the parser as it was measured, not as it came.
  const book = startsWith(bytes, ZIP_MAGIC) ? (await measureZip(bytes, WORKBOOK_ZIP_LIMITS)).container : bytes
  // One row past the limit is read, so a sheet that holds more is known to.
  return read(book, {
    type: 'array',
    dense: true,
    sheetRows: SHEET_MAX_ROWS + 1,
    cellFormula: true,
    cellHTML: false,
    cellStyles: true,
    bookVBA: false
  })
}

/** The sheets a reader would see: hidden ones are left out unless every sheet is hidden. */
export function visibleSheets(book: WorkBook): string[] {
  const shown = book.SheetNames.filter((_, index) => !book.Workbook?.Sheets?.[index]?.Hidden)
  return shown.length > 0 ? shown : book.SheetNames
}

function notice(model: SheetModel, lang: Lang): string | null {
  const text = SHEET_TEXT[lang]
  const count = (value: number): string => value.toLocaleString(lang)
  const parts: string[] = []
  if (model.totalRows === null) parts.push(text.rowsOnly(count(model.rows)))
  else if (model.totalRows > model.rows) parts.push(text.rows(count(model.rows), count(model.totalRows)))
  if (model.totalCols > model.cols) parts.push(text.cols(count(model.cols), count(model.totalCols)))
  return parts.length > 0 ? [...parts, text.more].join(lang === 'zh-CN' ? '' : ' ') : null
}

/** One sheet as a table; rows past the first few are added as the reader scrolls toward them. */
function drawSheet(scroller: HTMLElement, model: SheetModel, lang: Lang): void {
  scroller.replaceChildren()
  scroller.scrollTop = 0
  scroller.scrollLeft = 0
  const truncated = notice(model, lang)
  if (truncated) {
    const bar = document.createElement('p')
    bar.className = 'sheet-notice'
    bar.textContent = truncated
    scroller.append(bar)
  }
  if (model.rows === 0 || model.cols === 0) {
    const empty = document.createElement('p')
    empty.className = 'sheet-empty'
    empty.textContent = SHEET_TEXT[lang].empty
    scroller.append(empty)
    return
  }
  const table = document.createElement('table')
  table.className = 'sheet-table'
  const columns = document.createElement('colgroup')
  columns.append(document.createElement('col'))
  for (const width of model.widths) {
    const col = document.createElement('col')
    if (width !== undefined) col.style.width = `${width}px`
    columns.append(col)
  }
  const head = document.createElement('thead').appendChild(document.createElement('tr'))
  head.append(document.createElement('th'))
  for (let col = 0; col < model.cols; col += 1) {
    const th = document.createElement('th')
    th.scope = 'col'
    th.textContent = columnName(col)
    head.append(th)
  }
  const body = document.createElement('tbody')
  table.append(columns, head.parentElement!, body)
  scroller.append(table)

  let drawn = 0
  const draw = (count: number): void => {
    const last = Math.min(model.rows, drawn + count)
    for (let row = drawn; row < last; row += 1) {
      const tr = document.createElement('tr')
      const th = document.createElement('th')
      th.scope = 'row'
      th.textContent = String(row + 1)
      tr.append(th)
      for (let col = 0; col < model.cols; col += 1) {
        const cell = model.cell(row, col)
        if (!cell) continue
        const td = document.createElement('td')
        // Text only, so nothing a cell holds is ever read as markup.
        td.textContent = cell.text
        if (cell.formula) td.className = 'sheet-formula'
        if (cell.align !== 'left') td.style.textAlign = cell.align
        if (cell.fill) {
          td.style.background = cell.fill.background
          td.style.color = cell.fill.color
        }
        if (cell.rowSpan > 1) td.rowSpan = cell.rowSpan
        if (cell.colSpan > 1) td.colSpan = cell.colSpan
        tr.append(td)
      }
      body.append(tr)
    }
    drawn = last
  }
  draw(FIRST_ROWS)
  if (drawn >= model.rows) return
  const sentinel = document.createElement('div')
  sentinel.className = 'sheet-more'
  scroller.append(sentinel)
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      draw(MORE_ROWS)
      if (drawn < model.rows) return
      observer.disconnect()
      sentinel.remove()
    },
    { root: scroller, rootMargin: '100% 0px' }
  )
  observer.observe(sentinel)
}

/** Draw `file`, a path of this origin, into `root`; resolves once the first sheet is in the page and rejects for a file it cannot read. */
export async function showSheet(
  root: HTMLElement,
  file: string,
  kind: SheetKind,
  language: string | null
): Promise<void> {
  const lang: Lang = language === 'zh-CN' ? 'zh-CN' : 'en'
  const response = await fetch(file)
  if (!response.ok) throw new Error(`the file could not be read (${response.status})`)
  const book = await readSheets(new Uint8Array(await response.arrayBuffer()), kind)
  const names = visibleSheets(book)
  if (names.length === 0) throw new Error('the workbook has no sheets')

  const view = document.createElement('div')
  view.className = 'sheet-view'
  const scroller = document.createElement('div')
  scroller.className = 'sheet-scroll'
  /** A sheet's model is built when it is first shown and kept. */
  const models = new Map<string, SheetModel>()
  const show = (name: string): void => {
    let model = models.get(name)
    if (!model) {
      model = sheetModel(name, book.Sheets[name]!)
      models.set(name, model)
    }
    drawSheet(scroller, model, lang)
  }
  if (names.length > 1) {
    const tabs = document.createElement('div')
    tabs.className = 'sheet-tabs'
    tabs.setAttribute('role', 'tablist')
    for (const name of names) {
      const tab = document.createElement('button')
      tab.type = 'button'
      tab.setAttribute('role', 'tab')
      tab.textContent = name
      tab.setAttribute('aria-selected', String(name === names[0]))
      tab.addEventListener('click', () => {
        for (const other of tabs.children) other.setAttribute('aria-selected', String(other === tab))
        show(name)
      })
      tabs.append(tab)
    }
    view.append(tabs)
  }
  view.append(scroller)
  root.append(view)
  show(names[0]!)
}
