// How an artifact's entry opens (artifacts.md §9); mirrors the console's `artifactKind` so the list filter matches its icons.

export const ARTIFACT_KINDS = ['page', 'document', 'slides', 'spreadsheet', 'image', 'pdf', 'code', 'other'] as const
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

const TEXT_TYPES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/javascript',
  'application/ecmascript',
  'application/typescript',
  'application/x-sh',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/sql',
  'application/x-ndjson'
])
const MARKDOWN_RE = /\.(md|markdown)$/i
/** The formats a console viewer opens, by media type and by the extension that decides under a generic type. */
const VIEWER_FORMATS: ReadonlyArray<[ArtifactKind, string, RegExp]> = [
  ['document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', /\.docx$/i],
  ['slides', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', /\.pptx$/i],
  ['spreadsheet', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', /\.xlsx$/i],
  ['spreadsheet', 'application/vnd.ms-excel', /\.xls$/i],
  ['spreadsheet', 'application/vnd.oasis.opendocument.spreadsheet', /\.ods$/i],
  ['spreadsheet', 'text/csv', /\.csv$/i],
  ['spreadsheet', 'text/tab-separated-values', /\.tsv$/i]
]
// The types a publisher gives a file it does not know, where the name decides.
const GENERIC_TYPES = new Set(['', 'application/octet-stream', 'application/zip'])

/** Whether a file opens as a Markdown document: by its type, else by its name unless the type says HTML. */
export function isMarkdown(mediaType: string, path: string): boolean {
  const type = (mediaType.toLowerCase().split(';')[0] ?? '').trim()
  if (type === 'text/html' || type === 'application/xhtml+xml') return false
  return type === 'text/markdown' || type === 'text/x-markdown' || MARKDOWN_RE.test(path)
}

/** HTML is a page, Markdown and DOCX a document, PPTX slides, a workbook or delimited file a spreadsheet, then image, PDF, text or code, and the rest. */
export function artifactKind(mediaType: string, path: string): ArtifactKind {
  const type = (mediaType.toLowerCase().split(';')[0] ?? '').trim()
  if (type === 'text/html' || type === 'application/xhtml+xml') return 'page'
  if (type === 'text/markdown' || type === 'text/x-markdown' || MARKDOWN_RE.test(path)) return 'document'
  const generic = GENERIC_TYPES.has(type)
  for (const [kind, formatType, extension] of VIEWER_FORMATS)
    if (type === formatType || (generic && extension.test(path))) return kind
  if (type.startsWith('image/')) return 'image'
  if (type === 'application/pdf') return 'pdf'
  if (type.startsWith('text/') || TEXT_TYPES.has(type) || type.endsWith('+json') || type.endsWith('+xml')) return 'code'
  return 'other'
}
