// Builds the artifact viewers (docs/designs/artifact-file-preview.md §8) as static files under public/artifact-viewer/<build>/, with the list the console's port server reads.
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const web = fileURLToPath(new URL('..', import.meta.url))
const out = join(web, 'public', 'artifact-viewer')
const require = createRequire(import.meta.url)

const MEDIA_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain'
}
const mediaType = (path) => MEDIA_TYPES[extname(path)] ?? 'application/octet-stream'

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]
  )

const stage = mkdtempSync(join(tmpdir(), 'artifact-viewer-'))
try {
  const result = await build({
    entryPoints: { main: join(web, 'src/artifact-viewer/main.ts') },
    absWorkingDir: web,
    bundle: true,
    splitting: true,
    format: 'esm',
    minify: true,
    target: 'es2022',
    outdir: stage,
    entryNames: '[name]-[hash]',
    chunkNames: 'chunk-[hash]',
    metafile: true,
    // The notices the bundled packages carry stay with their code, at the end of each chunk.
    legalComments: 'eof',
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'warning'
  })
  const outputs = Object.keys(result.metafile.outputs).map((path) => relative(stage, path))
  const script = outputs.find((path) => /^main-[A-Z0-9]+\.js$/.test(path))
  const style = outputs.find((path) => /^main-[A-Z0-9]+\.css$/.test(path))
  if (!script || !style) throw new Error('the viewer build produced no entry script or style')

  // Every package the bundle draws on ships its license beside it, as licenses/<package>.txt.
  const bundled = new Map()
  for (const input of Object.keys(result.metafile.inputs)) {
    const found = /^(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(input)
    if (found) bundled.set(found[2], resolve(web, found[1]))
  }
  mkdirSync(join(stage, 'licenses'))
  for (const [name, dir] of bundled) {
    const license = readdirSync(dir).find((file) => /^licen[cs]e/i.test(file))
    if (!license) throw new Error(`${name} is bundled into the viewer but ships no license file`)
    cpSync(join(dir, license), join(stage, 'licenses', `${name.replace(/^@/, '').replace('/', '-')}.txt`))
  }

  // pdf.js loads its worker and decoding data by URL, so they ship as files beside the bundle, licenses included.
  const pdfjs = dirname(require.resolve('pdfjs-dist/package.json'))
  mkdirSync(join(stage, 'pdfjs'))
  cpSync(join(pdfjs, 'build/pdf.worker.min.mjs'), join(stage, 'pdfjs/pdf.worker.min.mjs'))
  cpSync(join(pdfjs, 'LICENSE'), join(stage, 'pdfjs/LICENSE.txt'))
  for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
    cpSync(join(pdfjs, dir), join(stage, 'pdfjs', dir), { recursive: true })
  }

  writeFileSync(
    join(stage, 'index.html'),
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      `<link rel="stylesheet" href="./${style}"></head>` +
      `<body><div id="root"></div><script type="module" src="./${script}"></script></body></html>\n`
  )

  const files = walk(stage)
    .map((path) => relative(stage, path).split('\\').join('/'))
    .sort()
  const hash = createHash('sha256')
  for (const path of files)
    hash
      .update(path)
      .update('\0')
      .update(readFileSync(join(stage, path)))
      .update('\0')
  const buildId = hash.digest('hex').slice(0, 16)

  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  try {
    renameSync(stage, join(out, buildId))
  } catch {
    // A temporary directory on another filesystem cannot be renamed into place.
    cpSync(stage, join(out, buildId), { recursive: true })
  }
  const manifest = { build: buildId, files: Object.fromEntries(files.map((path) => [path, mediaType(path)])) }
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest)}\n`)
  console.log(`artifact viewer ${buildId}: ${files.length} files`)
} finally {
  rmSync(stage, { recursive: true, force: true })
}
