import { describe, expect, it } from 'vitest'
import { shownArguments, visibleText } from './meeting-approvals'

describe('what a member reads before approving', () => {
  it('lists the arguments in their order, whole, with nested ones as JSON', () => {
    expect(shownArguments({ title: 'Login fails', labels: ['bug'], draft: false, body: '' })).toEqual([
      { name: 'title', value: 'Login fails' },
      { name: 'labels', value: '["bug"]' },
      { name: 'draft', value: 'false' },
      { name: 'body', value: '' }
    ])
    expect(shownArguments({ list: ['x'.repeat(90)] })[0]!.value).toBe(`[\n  "${'x'.repeat(90)}"\n]`)
    expect(shownArguments({ body: 'x'.repeat(19_000) })[0]!.value).toHaveLength(19_000)
  })

  it('takes arguments that are no object, or none', () => {
    expect(shownArguments('main')).toEqual([{ name: '', value: 'main' }])
    expect(shownArguments(['a'])).toEqual([{ name: '', value: '["a"]' }])
    expect([shownArguments(undefined), shownArguments(null), shownArguments({})]).toEqual([[], [], []])
  })

  it('writes out characters that hide or reorder text, and leaves the rest', () => {
    expect(visibleText('to: a\u202emoc.b\u200b')).toBe('to: a\\u202emoc.b\\u200b')
    expect(visibleText('一行\n二行\t👩‍💻')).toBe('一行\n二行\t👩‍💻')
  })
})
