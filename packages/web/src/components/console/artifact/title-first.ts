// Keeps a header's title whole: what stands beside it is left out, in order, before the title is shortened.
import { useLayoutEffect, useRef } from 'react'

/** What a bar leaves out, the least needed first; its `data-leaves-out` names them for the styles. */
const STEPS = ['', 'aside', 'aside crumbs']

/** Leaves out as little as lets the bar's `h1` show whole. */
export function fitTitle(bar: HTMLElement): void {
  for (const step of STEPS) {
    bar.dataset.leavesOut = step
    const title = bar.querySelector('h1')
    if (!title || title.scrollWidth <= title.clientWidth) return
  }
}

/** Refs for the bar and for the group that holds its title; both are measured again whenever they change. */
export function useTitleFirst(on: boolean) {
  const bar = useRef<HTMLDivElement>(null)
  const group = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (on && bar.current) fitTitle(bar.current)
  })
  useLayoutEffect(() => {
    if (!on || !bar.current || !group.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => bar.current && fitTitle(bar.current))
    observer.observe(bar.current)
    observer.observe(group.current)
    return () => observer.disconnect()
  }, [on])
  return { bar, group }
}
