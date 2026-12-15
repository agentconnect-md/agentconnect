import { describe, expect, it } from 'vitest'
import { isImeKey } from './ime'

describe('isImeKey', () => {
  it('leaves a plain Enter alone, on a DOM event and on a React one', () => {
    expect(isImeKey({ isComposing: false, keyCode: 13 })).toBe(false)
    expect(isImeKey({ keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false)
  })

  it('claims a key pressed while composing', () => {
    expect(isImeKey({ isComposing: true, keyCode: 229 })).toBe(true)
    expect(isImeKey({ nativeEvent: { isComposing: true } })).toBe(true)
  })

  it('claims the confirming Enter Safari reports after the composition has ended', () => {
    expect(isImeKey({ isComposing: false, keyCode: 229 })).toBe(true)
    expect(isImeKey({ keyCode: 229, nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true)
  })
})
