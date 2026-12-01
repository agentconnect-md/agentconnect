// Which manifest file a viewer page was opened for.

/** The `file` parameter as a path of this origin outside `/__ac/`, or null. */
export function entryFile(search: string, origin: string): string | null {
  const file = new URLSearchParams(search).get('file')
  if (!file || !file.startsWith('/') || file.startsWith('//')) return null
  let url: URL
  try {
    url = new URL(file, origin)
  } catch {
    return null
  }
  return url.origin === origin && !url.pathname.startsWith('/__ac/') ? url.pathname : null
}
