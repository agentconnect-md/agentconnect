import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { read, utils, write, type WorkSheet } from 'xlsx'
import { describe, expect, it } from 'vitest'
import { readSheets } from './sheet'
import { columnName, readableOn, SHEET_MAX_COLS, SHEET_MAX_ROWS, sheetModel } from './sheet-model'

/** A sheet as the viewer reads one: written to a workbook and read back with dense rows. */
function roundTrip(sheet: WorkSheet, options: { sheetRows?: number } = {}): WorkSheet {
  const book = utils.book_new()
  utils.book_append_sheet(book, sheet, 'Sheet1')
  const bytes = write(book, { type: 'array', bookType: 'xlsx', cellStyles: true }) as ArrayBuffer
  return read(bytes, { type: 'array', dense: true, cellStyles: true, ...options }).Sheets.Sheet1!
}

describe('columnName', () => {
  it.each([
    [0, 'A'],
    [25, 'Z'],
    [26, 'AA'],
    [701, 'ZZ'],
    [702, 'AAA']
  ])('names column %i %s', (index, name) => expect(columnName(index)).toBe(name))
})

describe('readableOn', () => {
  it('picks dark text on a light fill and white on a dark one', () => {
    expect(readableOn('FFFF00')).toBe('#111827')
    expect(readableOn('1F2A44')).toBe('#ffffff')
  })
})

describe('sheetModel', () => {
  it('shows each value as the file formats it, numbers to the right', () => {
    const sheet = utils.aoa_to_sheet([
      ['Segment', 'Revenue', 'Growth', 'Open'],
      ['Enterprise', 4200000, 0.3095, true]
    ])
    sheet.B2!.z = '"$"#,##0'
    sheet.C2!.z = '0.0%'
    const model = sheetModel('Sheet1', roundTrip(sheet))
    expect([model.rows, model.cols, model.totalRows, model.totalCols]).toEqual([2, 4, 2, 4])
    expect(model.cell(0, 0)).toMatchObject({ text: 'Segment', align: 'left', rowSpan: 1, colSpan: 1 })
    expect(model.cell(1, 1)).toMatchObject({ text: '$4,200,000', align: 'right' })
    expect(model.cell(1, 2)).toMatchObject({ text: '31.0%', align: 'right' })
    expect(model.cell(1, 3)).toMatchObject({ text: 'TRUE', align: 'center' })
    expect(model.cell(5, 5)).toMatchObject({ text: '' })
  })

  it('writes a formula saved without its result as the formula, and one with a result as the result', async () => {
    const bytes = new Uint8Array(readFileSync(join(import.meta.dirname, 'fixtures/openpyxl-formulas.xlsx')))
    const model = sheetModel('Totals', (await readSheets(bytes, 'workbook')).Sheets.Totals!)
    expect(model.cell(4, 1)).toMatchObject({ text: '=SUM(B2:B4)', formula: true, align: 'left' })
    expect(model.cell(4, 2)).toMatchObject({ text: '=SUMPRODUCT(B2:B4,C2:C4)', formula: true })
    expect(model.cell(2, 3)).toMatchObject({ text: '="<b>"&A3&"</b>"', formula: true })
    expect(model.cell(1, 1)).toMatchObject({ text: '1', formula: false })
    expect(model.cell(3, 3)).toMatchObject({ text: '', formula: false })
    const cached = utils.aoa_to_sheet([[1, 2, { t: 'n', v: 3, f: 'SUM(A1:B1)' }]])
    expect(sheetModel('Sheet1', roundTrip(cached)).cell(0, 2)).toMatchObject({
      text: '3',
      formula: false,
      align: 'right'
    })
  })

  it('spans a merged range from its first cell and covers the rest', () => {
    const sheet = utils.aoa_to_sheet([
      ['Title', '', ''],
      ['a', 'b', 'c']
    ])
    sheet['!merges'] = [utils.decode_range('A1:C1')]
    const model = sheetModel('Sheet1', roundTrip(sheet))
    expect(model.cell(0, 0)).toMatchObject({ text: 'Title', colSpan: 3, rowSpan: 1 })
    expect(model.cell(0, 1)).toBeNull()
    expect(model.cell(0, 2)).toBeNull()
    expect(model.cell(1, 1)).toMatchObject({ text: 'b' })
  })

  it('clips a merge to what is shown and draws an overlapping one unmerged', () => {
    const sheet = utils.aoa_to_sheet([
      ['a', 'b'],
      ['c', 'd']
    ])
    sheet['!merges'] = [utils.decode_range('A1:A1048576'), utils.decode_range('A2:B2')]
    // `aoa_to_sheet` is sparse; the viewer only reads dense sheets, which this builds by hand.
    const dense = {
      ...sheet,
      '!data': [
        [sheet.A1, sheet.B1],
        [sheet.A2, sheet.B2]
      ]
    } as WorkSheet
    const read = sheetModel('Sheet1', dense)
    expect(read.cell(0, 0)).toMatchObject({ rowSpan: 2, colSpan: 1 })
    expect(read.cell(1, 0)).toBeNull()
    expect(read.cell(1, 1)).toMatchObject({ text: 'd', rowSpan: 1, colSpan: 1 })
  })

  it('reads a solid fill and the column widths the file sets', () => {
    const sheet = utils.aoa_to_sheet([['Header', 'x']])
    sheet['!cols'] = [{ wpx: 180 }, { wpx: 2 }]
    const dense = {
      ...sheet,
      '!data': [[{ ...sheet.A1!, s: { patternType: 'solid', fgColor: { rgb: '1F2A44' } } }, sheet.B1]]
    }
    const model = sheetModel('Sheet1', dense as WorkSheet)
    expect(model.cell(0, 0)!.fill).toEqual({ background: '#1f2a44', color: '#ffffff' })
    expect(model.cell(0, 1)!.fill).toBeUndefined()
    expect(model.widths).toEqual([180, 24])
  })

  it('shows the first rows of a longer sheet and says how many it holds', () => {
    const rows = Array.from({ length: SHEET_MAX_ROWS + 500 }, (_, index) => [index + 1])
    const model = sheetModel('Big', roundTrip(utils.aoa_to_sheet(rows), { sheetRows: SHEET_MAX_ROWS + 1 }))
    expect(model.rows).toBe(SHEET_MAX_ROWS)
    expect(model.totalRows).toBe(SHEET_MAX_ROWS + 500)
    expect(model.cell(SHEET_MAX_ROWS - 1, 0)).toMatchObject({ text: String(SHEET_MAX_ROWS) })
  })

  it('shows the first columns of a wider sheet, and knows only that a cut delimited file holds more', () => {
    const wide = [Array.from({ length: SHEET_MAX_COLS + 20 }, (_, index) => index)]
    const model = sheetModel('Wide', roundTrip(utils.aoa_to_sheet(wide)))
    expect([model.cols, model.totalCols]).toEqual([SHEET_MAX_COLS, SHEET_MAX_COLS + 20])
    // A delimited file comes as rows with no declared range, so a cut one is only known to hold more.
    const rows = Array.from({ length: SHEET_MAX_ROWS + 1 }, (_, index) => [
      { t: 's' as const, v: `r${index}`, w: `r${index}` }
    ])
    const delimited = sheetModel('Sheet1', { '!data': rows } as WorkSheet)
    expect([delimited.rows, delimited.totalRows]).toEqual([SHEET_MAX_ROWS, null])
  })

  it('draws an empty sheet as nothing', () => {
    expect(sheetModel('Empty', { '!data': [] } as WorkSheet)).toMatchObject({ rows: 0, cols: 0, totalRows: 0 })
  })
})
