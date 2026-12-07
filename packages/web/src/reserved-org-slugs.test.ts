import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { RESERVED_ORG_SLUGS } from '@agentconnect.md/protocol/org-slug'
import { describe, expect, it } from 'vitest'
import { CONSOLE_ROOTS } from './proxy'

// The org-slug shape (control-plane `OrgSlug`): a name outside it can never collide with a slug.
const SLUG_SHAPED = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/

const firstSegments = (dir: string): string[] =>
  readdirSync(fileURLToPath(new URL(dir, import.meta.url)), { withFileTypes: true })
    // Route groups `(x)`, private `_x` and dynamic `[x]` folders, and metadata files (`icon.svg`, `robots.txt`), are never slug-shaped.
    .map((entry) => entry.name)
    .filter((name) => SLUG_SHAPED.test(name))

describe('reserved org slugs (#4636)', () => {
  it('covers every top-level page and route under src/app', () => {
    expect(firstSegments('./app/').filter((name) => !RESERVED_ORG_SLUGS.has(name))).toEqual([])
  })

  it('covers every top-level file and folder under public/', () => {
    expect(firstSegments('../public/').filter((name) => !RESERVED_ORG_SLUGS.has(name))).toEqual([])
  })

  it('covers every console root the proxy sends to the default organization', () => {
    expect(CONSOLE_ROOTS.filter((root) => !RESERVED_ORG_SLUGS.has(root))).toEqual([])
  })
})
