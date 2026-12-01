// The viewer page's entry (artifact-file-preview.md §7.2): runs on a revision's own origin, reads one manifest file, and tells its shim how it went.
import './viewer.css'
import { entryFile } from './entry-file'

const signal = (state: 'ready' | 'failed'): void => window.parent.postMessage({ t: 'viewer', state }, location.origin)

async function show(root: HTMLElement, kind: string | null, file: string): Promise<void> {
  if (kind === 'pdf') return (await import('./pdf')).showPdf(root, file)
  if (kind === 'docx') return (await import('./docx')).showDocx(root, file)
  if (kind === 'pptx') return (await import('./pptx')).showPptx(root, file)
  throw new Error(`no viewer for ${kind}`)
}

function main(): void {
  const root = document.getElementById('root')
  const file = entryFile(location.search, location.origin)
  if (!root || !file) return signal('failed')
  show(root, new URLSearchParams(location.search).get('kind'), file).then(
    () => signal('ready'),
    (error: unknown) => {
      // The reason as text too, since each browser's console shows an error object its own way.
      console.error(`The preview failed: ${String(error)}`, error)
      signal('failed')
    }
  )
}

main()
