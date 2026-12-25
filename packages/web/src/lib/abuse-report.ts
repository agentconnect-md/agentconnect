// Where a reader of a share page reports abuse to whoever runs the deployment (artifacts.md §8.5); null leaves the link out.
export function abuseReportUrl(pageUrl: string): string | null {
  const src = typeof window === 'undefined' ? process.env : (window.__AC_ENV ?? {})
  const configured = src.ABUSE_REPORT_URL || process.env.NEXT_PUBLIC_ABUSE_REPORT_URL
  if (!configured) return null
  let url: URL
  try {
    url = new URL(configured)
  } catch {
    return null
  }
  if (url.protocol === 'https:' || url.protocol === 'http:') return url.href
  if (url.protocol !== 'mailto:') return null
  // The address is what the operator needs to find the share; a web form gets none, so it does not land in another site's logs.
  if (/[?&]body=/i.test(url.search)) return url.href
  return `${url.href}${url.search ? '&' : '?'}body=${encodeURIComponent(pageUrl)}`
}
