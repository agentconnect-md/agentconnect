import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { CompactToggleField } from './CompactToggleField'

describe('CompactToggleField', () => {
  it('keeps its detail keyboard reachable and accessibly described', () => {
    const html = renderToStaticMarkup(
      <CompactToggleField
        label="Show footer"
        checked
        onChange={() => undefined}
        detail="Replies include agent and session links."
      />
    )

    expect(html).toContain('aria-label="About Show footer"')
    // The button is always described by a visually hidden copy of the hint; the card itself mounts only while it is up.
    const described = /aria-describedby="([^"]+)"/.exec(html)?.[1]
    expect(html).toContain(`id="${described}" class="sr-only">`)
    expect(html).toContain('class="sr-only">Replies include agent and session links.</span>')
    expect(html).not.toContain('role="tooltip"')
    expect(html).toContain('aria-label="Show footer: On"')
  })
})
