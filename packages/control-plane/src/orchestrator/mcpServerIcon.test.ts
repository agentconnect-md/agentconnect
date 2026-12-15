import { describe, it, expect, vi } from 'vitest'
import sharp from 'sharp'
import type { McpServerIcon } from '@agentconnect.md/protocol'
import { OrgId } from '../domain/ids.js'
import type { IconStore } from '../icons/icon-store.js'
import type { GuardedResult } from '../net/guarded-fetch.js'
import type { McpToolCatalogRecord } from '../persistence/ports.js'
import { pickServerIcon, syncMcpServerIcon, type IconDial } from './mcpServerIcon.js'

const ORG = OrgId('org-1')
const PROVIDER = '77777777-7777-4777-8777-777777777777'
const NOW = Date.UTC(2026, 11, 15)
const SRC = 'https://cdn.example.test/icon.png'

const png = (px: number) =>
  sharp({ create: { width: px, height: px, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } } })
    .png()
    .toBuffer()

const ok = (bytes: Buffer, status = 200): GuardedResult => ({
  ok: true,
  response: { status, headers: {}, text: '', bytes, json: undefined }
})

function harness(dialResult: GuardedResult, row: Partial<McpToolCatalogRecord> | null = null) {
  const store = { put: vi.fn(async () => undefined), delete: vi.fn(async () => undefined) } as unknown as IconStore & {
    put: ReturnType<typeof vi.fn>
    delete: ReturnType<typeof vi.fn>
  }
  const catalogs = {
    get: vi.fn(async () =>
      row
        ? ({ mcpProviderId: PROVIDER, tools: [], fetchedAt: null, failure: null, ...row } as McpToolCatalogRecord)
        : null
    ),
    setIcon: vi.fn(async () => undefined)
  }
  const dial = vi.fn<IconDial>(async () => dialResult)
  const warn = vi.fn()
  const deps = { store, catalogs, dial, clock: { now: () => NOW }, log: { warn } }
  return { deps, store, catalogs, dial, warn }
}

describe('pickServerIcon', () => {
  it('prefers the smallest raster icon of at least 64px, light or untagged before dark', () => {
    const icons: McpServerIcon[] = [
      { src: 'https://a.test/512.png', sizes: ['512x512'] },
      { src: 'https://a.test/128.png', sizes: ['128x128'] },
      { src: 'https://a.test/96-dark.png', sizes: ['96x96'], theme: 'dark' },
      { src: 'https://a.test/32.png', sizes: ['32x32'] }
    ]
    expect(pickServerIcon(icons)?.src).toBe('https://a.test/128.png')
  })

  it('falls back to the largest small icon, then one with no declared size', () => {
    expect(
      pickServerIcon([
        { src: 'https://a.test/16.png', sizes: ['16x16'] },
        { src: 'https://a.test/48.png', sizes: ['48x48'] },
        { src: 'https://a.test/unsized.png' }
      ])?.src
    ).toBe('https://a.test/48.png')
    expect(pickServerIcon([{ src: 'https://a.test/unsized.png' }])?.src).toBe('https://a.test/unsized.png')
  })

  it('never picks an SVG or a non-https source', () => {
    expect(
      pickServerIcon([
        { src: 'https://a.test/i.svg', mimeType: 'image/svg+xml', sizes: ['any'] },
        { src: 'http://a.test/i.png' }
      ])
    ).toBeNull()
  })
})

describe('syncMcpServerIcon', () => {
  it('fetches, validates and stores the picked icon from any https origin', async () => {
    const bytes = await png(128)
    const { deps, store, catalogs, dial } = harness(ok(bytes))
    await syncMcpServerIcon(deps, ORG, PROVIDER, [{ src: SRC, mimeType: 'image/png', sizes: ['128x128'] }])
    expect(dial).toHaveBeenCalledWith(SRC, expect.objectContaining({ method: 'GET' }))
    // No credential of any kind rides the icon request.
    expect(dial.mock.calls[0]?.[1]?.headers).toEqual({ accept: 'image/png,image/jpeg,image/webp' })
    expect(store.put).toHaveBeenCalledWith(`icon/mcp-providers/${PROVIDER}`, bytes, 'image/png')
    expect(catalogs.setIcon).toHaveBeenCalledWith(ORG, PROVIDER, { src: SRC, updatedAt: new Date(NOW) })
  })

  it('skips the fetch when the same source is already stored', async () => {
    const { deps, dial, store } = harness(ok(Buffer.alloc(0)), { iconSrc: SRC, iconUpdatedAt: new Date(NOW - 1) })
    await syncMcpServerIcon(deps, ORG, PROVIDER, [{ src: SRC }])
    expect(dial).not.toHaveBeenCalled()
    expect(store.put).not.toHaveBeenCalled()
  })

  it('removes a stored icon the server no longer advertises', async () => {
    const { deps, store, catalogs, dial } = harness(ok(Buffer.alloc(0)), { iconSrc: SRC, iconUpdatedAt: new Date() })
    await syncMcpServerIcon(deps, ORG, PROVIDER, [])
    expect(dial).not.toHaveBeenCalled()
    expect(store.delete).toHaveBeenCalledWith(`icon/mcp-providers/${PROVIDER}`)
    expect(catalogs.setIcon).toHaveBeenCalledWith(ORG, PROVIDER, null)
  })

  it('stores nothing for a redirect, a failed dial, or bytes that are not a supported image', async () => {
    const cases: GuardedResult[] = [
      ok(await png(64), 302),
      { ok: false, failure: 'address_blocked' },
      ok(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')),
      ok(await png(1024))
    ]
    for (const result of cases) {
      const { deps, store, catalogs, warn } = harness(result)
      await syncMcpServerIcon(deps, ORG, PROVIDER, [{ src: SRC }])
      expect(store.put).not.toHaveBeenCalled()
      expect(catalogs.setIcon).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: PROVIDER }),
        'mcp server icon: not stored'
      )
    }
  })
})
