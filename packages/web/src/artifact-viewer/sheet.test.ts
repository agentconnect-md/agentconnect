// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DecompressionStream as NodeDecompressionStream } from 'node:stream/web'
import { utils, write } from 'xlsx'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SHEET_MAX_ROWS } from './sheet-model'
import { readSheets, SHEET_TEXT, showSheet, visibleSheets } from './sheet'

function workbook(
  sheets: Record<string, unknown[][]>,
  hidden: string[] = [],
  bookType: 'xlsx' | 'xls' = 'xlsx'
): Uint8Array {
  const book = utils.book_new()
  for (const [name, rows] of Object.entries(sheets)) utils.book_append_sheet(book, utils.aoa_to_sheet(rows), name)
  book.Workbook = { Sheets: Object.keys(sheets).map((name) => ({ Hidden: hidden.includes(name) ? 1 : 0 })) }
  return new Uint8Array(write(book, { type: 'array', bookType }) as ArrayBuffer)
}

let seen: ((entries: { isIntersecting: boolean }[]) => void) | undefined

beforeEach(() => {
  // The DOM environment has no inflate stream of its own.
  vi.stubGlobal('DecompressionStream', NodeDecompressionStream)
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        seen = callback
      }
      observe(): void {}
      disconnect(): void {}
    }
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
  seen = undefined
})

describe('readSheets', () => {
  it('keeps every field of a delimited file as the text it is', async () => {
    const csv = 'name,qty,note\n"Smith, J",007,=1+1\n@cmd,1e3,2024-01-02\n'
    const book = await readSheets(new TextEncoder().encode(`﻿${csv}`), 'csv')
    const rows = book.Sheets[book.SheetNames[0]!]!['!data'] as { t: string; v: string; f?: string }[][]
    expect(rows.map((row) => row.map((cell) => cell.v))).toEqual([
      ['name', 'qty', 'note'],
      ['Smith, J', '007', '=1+1'],
      ['@cmd', '1e3', '2024-01-02']
    ])
    expect(rows.flat().every((cell) => cell.t === 's' && cell.f === undefined)).toBe(true)
  })

  it('reads a delimited file that begins like another format as the fields it is', async () => {
    const values = async (text: string): Promise<string[][]> => {
      const book = await readSheets(new TextEncoder().encode(text), 'csv')
      return (book.Sheets[book.SheetNames[0]!]!['!data'] as { v: string }[][]).map((row) => row.map((cell) => cell.v))
    }
    expect(await values('<table><tr><td>hello</td></tr></table>,literal')).toEqual([
      ['<table><tr><td>hello</td></tr></table>', 'literal']
    ])
    expect(await values('ID;name\n1;alpha')).toEqual([
      ['ID', 'name'],
      ['1', 'alpha']
    ])
  })

  it('splits a TSV on tabs alone', async () => {
    const book = await readSheets(new TextEncoder().encode('a,b\tc\n1\t2\n'), 'tsv')
    const rows = book.Sheets[book.SheetNames[0]!]!['!data'] as { v: string }[][]
    expect(rows[0]!.map((cell) => cell.v)).toEqual(['a,b', 'c'])
  })

  it('reads XLSX and XLS containers and refuses anything else called a workbook', async () => {
    expect((await readSheets(workbook({ One: [['a']] }), 'workbook')).SheetNames).toEqual(['One'])
    expect((await readSheets(workbook({ One: [['a']] }, [], 'xls'), 'workbook')).SheetNames).toEqual(['One'])
    const html = new TextEncoder().encode('<table><tr><td>not a workbook</td></tr></table>')
    await expect(readSheets(html, 'workbook')).rejects.toThrow('not a workbook')
  })

  it('reads one row past the limit, so a longer sheet is known to be cut', async () => {
    const rows = Array.from({ length: SHEET_MAX_ROWS + 300 }, (_, index) => [index])
    const book = await readSheets(workbook({ Big: rows }), 'workbook')
    expect((book.Sheets.Big!['!data'] as unknown[]).length).toBe(SHEET_MAX_ROWS + 1)
  })
})

describe('the lines the viewer writes itself', () => {
  it('has every line in each language the viewer speaks', () => {
    const [english, ...others] = Object.values(SHEET_TEXT).map((lines) => Object.keys(lines).sort())
    expect(others.length).toBeGreaterThan(0)
    for (const keys of others) expect(keys).toEqual(english)
  })
})

describe('visibleSheets', () => {
  it('leaves hidden sheets out, unless every sheet is hidden', async () => {
    const some = await readSheets(workbook({ Shown: [['a']], Hidden: [['b']] }, ['Hidden']), 'workbook')
    expect(visibleSheets(some)).toEqual(['Shown'])
    const all = await readSheets(workbook({ A: [['a']], B: [['b']] }, ['A', 'B']), 'workbook')
    expect(visibleSheets(all)).toEqual(['A', 'B'])
  })
})

describe('showSheet', () => {
  const serve = (bytes: Uint8Array, status = 200): void => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(status === 200 ? (bytes as BodyInit) : null, { status }))
    )
  }
  const root = (): HTMLElement => document.body.appendChild(document.createElement('div'))
  const texts = (row: Element): string[] => [...row.children].map((cell) => cell.textContent ?? '')

  it('draws a sheet as a table of text with lettered columns and numbered rows', async () => {
    serve(
      workbook({
        Data: [
          ['<img src=x onerror=alert(1)>', 'b'],
          [1, 2]
        ]
      })
    )
    const page = root()
    await showSheet(page, '/book.xlsx', 'workbook', 'en')
    const rows = [...page.querySelectorAll('.sheet-table tr')]
    expect(rows.map(texts)).toEqual([
      ['', 'A', 'B'],
      ['1', '<img src=x onerror=alert(1)>', 'b'],
      ['2', '1', '2']
    ])
    expect(page.querySelector('.sheet-table img')).toBeNull()
    expect(page.querySelector('.sheet-tabs')).toBeNull()
    expect(page.querySelector('.sheet-notice')).toBeNull()
  })

  it('draws a formula saved without its result as its text, set apart from values', async () => {
    serve(new Uint8Array(readFileSync(join(import.meta.dirname, 'fixtures/openpyxl-formulas.xlsx'))))
    const page = root()
    await showSheet(page, '/book.xlsx', 'workbook', 'en')
    const rows = [...page.querySelectorAll('.sheet-table tbody tr')]
    expect(rows.map(texts)).toEqual([
      ['1', 'Item', 'Qty', 'Price', 'Label'],
      ['2', 'a', '1', '2.5', '=A2&"-x"'],
      ['3', 'b', '2', '3', '="<b>"&A3&"</b>"'],
      ['4', 'c', '3', '4', ''],
      ['5', 'Total', '=SUM(B2:B4)', '=SUMPRODUCT(B2:B4,C2:C4)', '']
    ])
    expect([...page.querySelectorAll('.sheet-formula')].map((cell) => cell.textContent)).toEqual([
      '=A2&"-x"',
      '="<b>"&A3&"</b>"',
      '=SUM(B2:B4)',
      '=SUMPRODUCT(B2:B4,C2:C4)'
    ])
    expect(page.querySelector('.sheet-table b')).toBeNull()
  })

  it('offers a tab for each sheet and draws the one chosen', async () => {
    serve(workbook({ First: [['one']], Second: [['two']], Empty: [] }))
    const page = root()
    await showSheet(page, '/book.xlsx', 'workbook', 'en')
    const tabs = [...page.querySelectorAll<HTMLButtonElement>('.sheet-tabs [role="tab"]')]
    expect(tabs.map((tab) => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([
      ['First', 'true'],
      ['Second', 'false'],
      ['Empty', 'false']
    ])
    tabs[1]!.click()
    expect(page.querySelector('.sheet-table td')!.textContent).toBe('two')
    expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false'])
    tabs[2]!.click()
    expect(page.querySelector('.sheet-table')).toBeNull()
    expect(page.querySelector('.sheet-empty')!.textContent).toBe('This sheet is empty.')
  })

  it('adds rows as the reader nears the last one, and says when a sheet holds more than it shows', async () => {
    const rows = Array.from({ length: SHEET_MAX_ROWS + 1000 }, (_, index) => [index + 1])
    serve(workbook({ Big: rows }))
    const page = root()
    await showSheet(page, '/book.xlsx', 'workbook', 'zh-CN')
    const drawn = (): number => page.querySelectorAll('.sheet-table tbody tr').length
    expect(drawn()).toBe(100)
    seen?.([{ isIntersecting: true }])
    expect(drawn()).toBe(300)
    expect(page.querySelector('.sheet-notice')!.textContent).toBe(
      '仅显示前 5,000 行，共 6,000 行。下载文件可查看全部内容。'
    )
  })

  it('says only that there is more for a delimited file cut at the limit', async () => {
    serve(new TextEncoder().encode(Array.from({ length: SHEET_MAX_ROWS + 10 }, (_, index) => `r${index},x`).join('\n')))
    const page = root()
    await showSheet(page, '/data.csv', 'csv', null)
    expect(page.querySelector('.sheet-notice')!.textContent).toBe(
      'Showing the first 5,000 rows. Download the file for the rest.'
    )
  })

  it('rejects a file it cannot fetch', async () => {
    serve(new Uint8Array(), 404)
    await expect(showSheet(root(), '/book.xlsx', 'workbook', 'en')).rejects.toThrow('404')
  })
})
