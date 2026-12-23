// How a file's name gives its media type, shared by the daemon's publish and the Control Plane's upload (artifacts.md §5.3, §9).

/** The type a document is labelled with, by extension; HTML, SVG and scripts stay out, so a shared file is for saving and never for a browser to run. */
export const DOCUMENT_MIME_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  opus: 'audio/opus'
}

// The types the console opens by (artifacts.md §9); anything else is an opaque download.
const WEB_MEDIA_TYPES: Record<string, string> = {
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  map: 'application/json',
  markdown: 'text/markdown',
  tsv: 'text/tab-separated-values',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  webm: 'video/webm',
  ogg: 'audio/ogg',
  log: 'text/plain'
}

// Source the console highlights; served as plain text so a browser never runs it outside the sandboxed page.
const SOURCE_EXTENSIONS = new Set(
  'ts tsx jsx py rb go rs java kt swift c h cc cpp hpp cs php sh bash zsh sql toml ini cfg conf lua r scala dart vue svelte'.split(
    ' '
  )
)

/** A manifest file's media type, by extension through a small allowlist, for an agent's publish and a person's upload alike; `application/octet-stream` otherwise. */
export function artifactMediaType(path: string): string {
  const ext = /\.([A-Za-z0-9]{1,10})$/.exec(path)?.[1]?.toLowerCase()
  if (!ext) return 'application/octet-stream'
  if (SOURCE_EXTENSIONS.has(ext)) return 'text/plain'
  return WEB_MEDIA_TYPES[ext] ?? DOCUMENT_MIME_TYPES[ext] ?? 'application/octet-stream'
}
