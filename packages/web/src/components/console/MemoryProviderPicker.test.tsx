import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MemoryProviderPicker } from './MemoryProviderPicker'

describe('MemoryProviderPicker', () => {
  it('renders Managed and Native together with Off separated last', () => {
    const html = renderToStaticMarkup(<MemoryProviderPicker value="native" onChange={() => undefined} />)

    expect(html.indexOf('Managed')).toBeLessThan(html.indexOf('Native'))
    expect(html.indexOf('Native')).toBeLessThan(html.indexOf('Off'))
    expect(html).not.toContain('>None<')
    expect(html.match(/class="pillbar"/g)).toHaveLength(2)
    expect(html).toContain('data-memory-provider="native" class="pill on')
  })

  it('disables every choice outside the allowed ones', () => {
    const html = renderToStaticMarkup(
      <MemoryProviderPicker value="managed" onChange={() => undefined} allowed={['managed']} />
    )
    const buttons = html.match(/<button[^>]*>/g) ?? []
    expect(buttons.map((button) => button.includes(' disabled='))).toEqual([false, true, true])
    expect(buttons[0]).toContain('data-memory-provider="managed"')
  })
})
