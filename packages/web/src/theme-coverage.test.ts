import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const APP = fileURLToPath(new URL('./app', import.meta.url))

/** Routes that paint no themed page of their own: a redirect, and the host that takes its theme from the mobile app. */
const EXEMPT = new Set(['home', 'artifact-host'])

/** Pages under `dir` with no `layout.tsx` between them and the root layout, which applies no theme. */
function unthemedPages(dir: string, route: string): string[] {
  if (existsSync(join(dir, 'layout.tsx'))) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return unthemedPages(join(dir, entry.name), `${route}/${entry.name}`)
    return entry.name === 'page.tsx' ? [route] : []
  })
}

it('puts every page under a layout that applies the theme', () => {
  const routes = readdirSync(APP, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && !EXEMPT.has(entry.name)
  )
  expect(routes.map((entry) => entry.name)).toContain('login')
  expect(routes.flatMap((entry) => unthemedPages(join(APP, entry.name), entry.name))).toEqual([])
})
