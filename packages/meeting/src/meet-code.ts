// Meet codes and the one URL the browser opens; a local copy until the protocol's parseMeetCode/meetUrl ship.

const CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/

/** The lower-case code of a bare code or an `https://meet.google.com/<code>` link, or null for anything else. */
export function parseMeetCode(input: string): string | null {
  const text = input.trim()
  if (CODE.test(text.toLowerCase())) return text.toLowerCase()
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'meet.google.com') return null
  if (url.username || url.password || url.port) return null
  const path = url.pathname.replace(/\/$/, '').slice(1).toLowerCase()
  return CODE.test(path) ? path : null
}

/** The canonical link of a parsed code. */
export const meetUrl = (code: string): string => `https://meet.google.com/${code}`

/** What the meeting browser opens: rebuilt from the code, in English so the page's texts match. */
export const meetJoinUrl = (code: string): string => `${meetUrl(code)}?hl=en`
