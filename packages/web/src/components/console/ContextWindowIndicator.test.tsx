import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ContextWindowIndicator } from './ContextWindowIndicator'

describe('ContextWindowIndicator', () => {
  it('shows compact context usage with hover and focus detail', () => {
    const html = renderToStaticMarkup(<ContextWindowIndicator used={69_000} size={258_000} />)

    expect(html).toContain('aria-label="Context window"')
    // The button is always described by a visually hidden copy of the hint; the card itself mounts only while it is up.
    const described = /aria-describedby="([^"]+)"/.exec(html)?.[1]
    expect(html).toContain(`id="${described}" class="sr-only">`)
    expect(html).toContain('27% used (73% left)')
    expect(html).toContain('69K / 258K tokens used')
    expect(html).not.toContain('role="tooltip"')
  })
})
