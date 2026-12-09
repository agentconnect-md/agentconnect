// @vitest-environment node

// A direct visit or a refresh renders the page on the server, where there is no `window`: it renders the loading state and reads its place after mount.
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }))

import { SharedFolderPage } from './SharedFolderPage'

describe('a public folder’s page on the server', () => {
  it('renders the loading state without touching window', () => {
    expect(typeof window).toBe('undefined')
    const html = renderToString(<SharedFolderPage token="tok" />)
    expect(html).toContain('aria-busy="true"')
  })
})
