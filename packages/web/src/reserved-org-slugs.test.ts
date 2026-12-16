import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GATEWAY_OWNED_PREFIXES, RESERVED_ORG_SLUGS } from '@agentconnect.md/protocol/org-slug'
import { describe, expect, it } from 'vitest'
import { CONSOLE_ROOTS } from './proxy'

// The org-slug shape (control-plane `OrgSlug`): a name outside it can never collide with a slug.
const SLUG_SHAPED = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
const pathOf = (relative: string) => fileURLToPath(new URL(relative, import.meta.url))

/** First URL segments under an app directory: a route group `(x)` adds none, so its children are read in its place. */
function firstSegments(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() && /^\(.+\)$/.test(entry.name)
      ? firstSegments(join(dir, entry.name))
      : // Private `_x` and dynamic `[x]` folders, and metadata files (`icon.svg`, `robots.txt`), are never slug-shaped.
        SLUG_SHAPED.test(entry.name)
        ? [entry.name]
        : []
  )
}

const unreserved = (names: Iterable<string>) => [...new Set(names)].filter((name) => !RESERVED_ORG_SLUGS.has(name))

describe('reserved org slugs (#4636)', () => {
  it('covers every top-level page and route under src/app', () => {
    expect(unreserved(firstSegments(pathOf('./app/')))).toEqual([])
  })

  it('covers every top-level file and folder under public/', () => {
    expect(unreserved(firstSegments(pathOf('../public/')))).toEqual([])
  })

  it('covers every console root the proxy sends to the default organization', () => {
    expect(unreserved(CONSOLE_ROOTS)).toEqual([])
  })

  it('sends every console section to the default organization, so a link without an org segment opens it', () => {
    const missing = firstSegments(pathOf('./app/(app)/[slug]/')).filter((name) => !CONSOLE_ROOTS.includes(name))
    expect(missing).toEqual([])
  })

  it('covers every path the shipped chart and Compose overlay route on a shared host', () => {
    const routed = [
      '../../../charts/agentconnect/templates/httproute.yaml',
      '../../../compose.logto.https.yaml'
    ].flatMap((file) =>
      [
        ...readFileSync(pathOf(file), 'utf8').matchAll(/(?:value: |printf |default |handle_path )"?\/([a-z0-9-]+)/g)
      ].map((match) => match[1]!)
    )
    expect(routed.length).toBeGreaterThan(10)
    expect(unreserved(routed)).toEqual([])
  })

  it('places no console page under a gateway-owned prefix but the QR sign-in fallback', () => {
    const app = pathOf('./app/')
    const pages = GATEWAY_OWNED_PREFIXES.flatMap((prefix) =>
      firstSegments(app).includes(prefix) ? readdirSync(join(app, prefix)).map((child) => `${prefix}/${child}`) : []
    )
    expect(pages).toEqual(['mobile/link'])
  })
})
