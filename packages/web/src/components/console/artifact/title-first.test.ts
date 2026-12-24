// @vitest-environment happy-dom

import { describe, expect, it } from 'vitest'
import { fitTitle } from './title-first'

/** A bar with `room` px for a 100 px title, 50 px of crumbs and an 80 px aside. */
function barWith(room: number) {
  const bar = document.createElement('div')
  const title = bar.appendChild(document.createElement('h1'))
  const left = () => {
    const out = bar.dataset.leavesOut!.split(' ')
    return room - (out.includes('aside') ? 0 : 80) - (out.includes('crumbs') ? 0 : 50)
  }
  Object.defineProperty(title, 'scrollWidth', { get: () => 100 })
  Object.defineProperty(title, 'clientWidth', { get: () => Math.min(100, left()) })
  fitTitle(bar)
  return bar.dataset.leavesOut
}

describe('a title that comes first', () => {
  it('leaves out nothing, the aside, then the crumbs too, as the room gets less', () => {
    expect([230, 229, 150, 149, 60].map(barWith)).toEqual(['', 'aside', 'aside', 'aside crumbs', 'aside crumbs'])
  })
})
