import { describe, expect, it } from 'vitest'
import { formatArtifactMarker, parseArtifactMarker as protocolParseArtifactMarker } from '@agentconnect.md/protocol'
import {
  ARTIFACT_KIND_COLOR,
  ARTIFACT_KIND_ICON,
  artifactKind,
  artifactKindInk,
  artifactKindTint,
  artifactMarkerKey,
  artifactPath,
  artifactZipName,
  officeFormat,
  markdownImageRefs,
  parseArtifactMarker,
  resolveArtifactRef
} from './artifact'

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'

describe('artifact kind colors', () => {
  it('colors every kind that has an icon, and tints a color into the card surface', () => {
    expect(Object.keys(ARTIFACT_KIND_COLOR).sort()).toEqual(Object.keys(ARTIFACT_KIND_ICON).sort())
    expect(artifactKindTint('#2f6fed')).toBe('color-mix(in srgb, #2f6fed 13%, var(--surface-card))')
    expect(artifactKindInk('#2f6fed')).toBe('light-dark(#2f6fed, color-mix(in srgb, #2f6fed 70%, white))')
  })
})

describe('parseArtifactMarker', () => {
  it('reads the marker exactly as the protocol does', () => {
    const marker = formatArtifactMarker({ artifactId: ID, revision: 3, title: 'Q3 "report" [draft]\nfinal' })
    const texts = [
      `Here it is.\n${marker}`,
      marker,
      `${marker}\nmore`,
      `[artifact: ${ID} r0 "x"]`,
      `[artifact: ${ID.toUpperCase()} r1 "x"]`,
      `[artifact: ${ID} r1 "unterminated]`,
      `[artifact: ${ID} r1 "bad \\q escape"]`,
      `caption [artifact: ${ID} r1 "inline"]`,
      'no marker at all'
    ]
    for (const text of texts) expect(parseArtifactMarker(text), text).toEqual(protocolParseArtifactMarker(text))
    expect(parseArtifactMarker(`Here it is.\n${marker}`)).toEqual({
      caption: 'Here it is.',
      artifact: { artifactId: ID, revision: 3, title: 'Q3 "report" [draft]\nfinal' }
    })
  })
})

describe('artifactMarkerKey', () => {
  it('names every card in the transcript, so a new card or revision changes it', () => {
    const one = `Done.\n${formatArtifactMarker({ artifactId: ID, revision: 1, title: 'Report' })}`
    const two = formatArtifactMarker({ artifactId: ID, revision: 2, title: 'Report' })
    expect(artifactMarkerKey(['hello', 'no marker'])).toBe('')
    expect(artifactMarkerKey(['hello', one])).toBe(`${ID}:1`)
    expect(artifactMarkerKey(['hello', one, two])).toBe(`${ID}:1,${ID}:2`)
    // A streaming card and its saved row are one card, in whatever order they arrive.
    expect(artifactMarkerKey([two, one, one])).toBe(`${ID}:1,${ID}:2`)
    expect(artifactMarkerKey([`caption [artifact: ${ID} r1 "inline"] more`])).toBe('')
  })
})

describe('artifactKind', () => {
  it('picks how an entry opens from its media type, with Markdown also known by its extension', () => {
    expect(artifactKind('text/html', 'index.html')).toBe('page')
    expect(artifactKind('text/markdown', 'README')).toBe('document')
    expect(artifactKind('text/plain', 'notes.md')).toBe('document')
    expect(artifactKind('image/svg+xml', 'chart.svg')).toBe('image')
    expect(artifactKind('application/pdf', 'report.pdf')).toBe('pdf')
    expect(artifactKind('application/json', 'data.json')).toBe('code')
    expect(artifactKind('text/x-python', 'job.py')).toBe('code')
    expect(artifactKind('application/vnd.api+json', 'x')).toBe('code')
    expect(artifactKind('application/vnd.ms-powerpoint', 'deck.ppt')).toBe('other')
  })

  it('opens a Word document as a document and a deck as slides, by media type or name', () => {
    const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    const pptx = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    expect(artifactKind(docx, 'report')).toBe('document')
    expect(artifactKind('application/octet-stream', 'Report.DOCX')).toBe('document')
    expect(artifactKind(pptx, 'deck')).toBe('slides')
    expect(artifactKind('application/zip', 'deck.pptx')).toBe('slides')
    expect(officeFormat(`${docx}; charset=binary`, 'report')).toBe('docx')
    expect(officeFormat('application/zip', 'report.docx')).toBe('docx')
    expect(officeFormat(pptx, 'deck.bin')).toBe('pptx')
    expect(officeFormat('text/html', 'page.docx')).toBeNull()
    expect(artifactKind('text/html', 'page.docx')).toBe('page')
    expect(artifactKind('text/plain', 'notes.pptx')).toBe('code')
    expect(officeFormat('application/msword', 'report.doc')).toBeNull()
    expect(officeFormat('application/vnd.ms-powerpoint', 'deck.ppt')).toBeNull()
    expect(officeFormat('text/markdown', 'notes.md')).toBeNull()
  })

  it.each([
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'book', 'xlsx'],
    ['application/octet-stream', 'Book.XLSX', 'xlsx'],
    ['application/vnd.ms-excel', 'book.xls', 'xls'],
    ['application/octet-stream', 'book.ods', 'ods'],
    ['text/csv; charset=utf-8', 'data', 'csv'],
    ['application/octet-stream', 'data.csv', 'csv'],
    ['text/tab-separated-values', 'data.tsv', 'tsv']
  ])('opens %s at %s as a spreadsheet', (mediaType, path, format) => {
    expect(officeFormat(mediaType, path)).toBe(format)
    expect(artifactKind(mediaType, path)).toBe('spreadsheet')
  })

  it('leaves a delimited name under a text type as source', () => {
    expect(artifactKind('text/plain', 'data.csv')).toBe('code')
    expect(officeFormat('application/json', 'data.csv')).toBeNull()
  })
})

describe('resolveArtifactRef', () => {
  it('resolves a local reference beside the entry', () => {
    expect(resolveArtifactRef('README.md', 'img/chart.png')).toBe('img/chart.png')
    expect(resolveArtifactRef('docs/report.md', './chart.png?x=1#top')).toBe('docs/chart.png')
    expect(resolveArtifactRef('docs/report.md', '../assets/a%20b.png')).toBe('assets/a b.png')
  })

  it('refuses absolute, external and escaping references', () => {
    expect(resolveArtifactRef('README.md', '/etc/passwd')).toBeNull()
    expect(resolveArtifactRef('README.md', 'https://example.test/a.png')).toBeNull()
    expect(resolveArtifactRef('README.md', 'data:image/png;base64,AAAA')).toBeNull()
    expect(resolveArtifactRef('README.md', '../outside.png')).toBeNull()
    expect(resolveArtifactRef('README.md', '%E0%A4%A')).toBeNull()
  })
})

describe('markdownImageRefs', () => {
  it('collects inline image sources and reference definitions', () => {
    const md = [
      '![chart](img/chart.png "Chart")',
      '![spaced](<img/a b.png>)',
      '![ref][logo]',
      '[logo]: ./logo.svg',
      '[a link](notes.txt)'
    ].join('\n')
    expect(markdownImageRefs(md)).toEqual(['img/chart.png', 'img/a b.png', './logo.svg'])
  })
})

describe('artifact names and links', () => {
  it('names a zip after the title with unsafe characters replaced', () => {
    expect(artifactZipName('Q3 report: draft/final')).toBe('Q3 report- draft-final.zip')
    expect(artifactZipName('  ')).toBe('artifact.zip')
    expect(artifactZipName('..hidden')).toBe('hidden.zip')
  })

  it('pins a console link to its revision', () => {
    expect(artifactPath(ID, 2)).toBe(`/artifacts/${ID}?revision=2`)
    expect(artifactPath(ID)).toBe(`/artifacts/${ID}`)
  })
})
