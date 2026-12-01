import { describe, expect, it } from 'vitest'
import { artifactKind } from './kind.js'

describe('artifactKind', () => {
  it.each([
    ['text/html', 'index.html', 'page'],
    ['application/xhtml+xml', 'index.xhtml', 'page'],
    ['text/html; charset=utf-8', 'index.html', 'page'],
    ['text/markdown', 'README', 'document'],
    ['text/plain', 'notes.md', 'document'],
    ['application/octet-stream', 'NOTES.MARKDOWN', 'document'],
    ['image/png', 'chart.png', 'image'],
    ['image/svg+xml', 'logo.svg', 'image'],
    ['application/pdf', 'report.pdf', 'pdf'],
    ['text/plain', 'log.txt', 'code'],
    ['text/csv', 'data.csv', 'spreadsheet'],
    ['text/csv; charset=utf-8', 'export', 'spreadsheet'],
    ['text/tab-separated-values', 'data.tsv', 'spreadsheet'],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'book', 'spreadsheet'],
    ['application/octet-stream', 'Book.XLSX', 'spreadsheet'],
    ['application/vnd.ms-excel', 'book.xls', 'spreadsheet'],
    ['application/octet-stream', 'book.ods', 'spreadsheet'],
    ['text/plain', 'data.csv', 'code'],
    ['application/json', 'data.json', 'code'],
    ['application/vnd.api+json', 'data.json', 'code'],
    ['application/atom+xml', 'feed.xml', 'code'],
    ['APPLICATION/X-YAML', 'config.yaml', 'code'],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'report', 'document'],
    ['application/octet-stream', 'Report.DOCX', 'document'],
    ['application/zip', 'report.docx', 'document'],
    ['text/plain', 'notes.docx', 'code'],
    ['application/msword', 'report.doc', 'other'],
    ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'deck', 'slides'],
    ['application/octet-stream', 'Deck.PPTX', 'slides'],
    ['application/vnd.ms-powerpoint', 'deck.ppt', 'other'],
    ['application/zip', 'bundle.zip', 'other'],
    ['', 'blob', 'other']
  ])('%s at %s opens as %s', (mediaType, path, kind) => {
    expect(artifactKind(mediaType, path)).toBe(kind)
  })
})
