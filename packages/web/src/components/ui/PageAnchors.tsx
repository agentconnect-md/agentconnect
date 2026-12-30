'use client'

// A long page's section map: one tick per `data-anchor` section, in the right gutter of the pane that scrolls the page.

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'

/** Fewer sections than this and the page needs no map. */
const MIN_SECTIONS = 3

const scrollerOf = (el: HTMLElement | null) => {
  for (let node = el?.parentElement; node; node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node
  }
  return null
}

// ponytail: a section's title is its key, so of two sections with one title only the first gets a tick; an id of their own if a page ever needs both.
const sectionsIn = (scroller: HTMLElement) => {
  const seen = new Set<string>()
  return [...scroller.querySelectorAll<HTMLElement>('[data-anchor]')].filter((el) => {
    const title = el.dataset.anchor
    if (!title || seen.has(title) || !(el.checkVisibility?.() ?? true)) return false
    seen.add(title)
    return true
  })
}

/** Put once at the top of a page's root; every section below it that carries `data-anchor="<its title>"` gets a tick. */
export function PageAnchors() {
  const t = useTranslations('Common')
  const ref = useRef<HTMLDivElement>(null)
  const [titles, setTitles] = useState<string[]>([])
  const [scrolls, setScrolls] = useState(false)
  const [active, setActive] = useState<string | null>(null)
  const [hover, setHover] = useState<{ key: string; top: number } | null>(null)
  // While a jump scrolls, the target stays marked rather than every section it passes.
  const jumping = useRef<string | null>(null)

  useEffect(() => {
    const scroller = scrollerOf(ref.current)
    if (!scroller) return
    let frame = 0
    let scrolled = false
    // The section in view is the one at the pane's top, where a jump lands it; scrolled to the end it is the last one, which may never reach the top.
    const measure = () => {
      frame = 0
      const spy = scrolled
      scrolled = false
      const sections = sectionsIn(scroller)
      const next = sections.map((el) => el.dataset.anchor ?? '')
      setTitles((prev) => (prev.join('\n') === next.join('\n') ? prev : next))
      setScrolls(scroller.scrollHeight - scroller.clientHeight > 40)
      if (jumping.current) return
      const line = scroller.getBoundingClientRect().top + 24
      let current = next[0] ?? null
      sections.forEach((el, i) => {
        if (el.getBoundingClientRect().top <= line) current = next[i]!
      })
      const atEnd = scroller.scrollTop > 0 && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 4
      if (atEnd && next.length) current = next.at(-1)!
      // Only a scroll moves the mark, so a section a jump could not bring to the top stays marked until the reader scrolls.
      setActive((prev) => (spy || prev === null || !next.includes(prev) ? current : prev))
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    const onScroll = () => {
      scrolled = true
      schedule()
    }
    const settle = () => {
      jumping.current = null
    }
    scrolled = true
    measure()
    // Sections come and go with the page's data, so the map follows the tree rather than a list a page would have to keep.
    const observer = new MutationObserver(schedule)
    observer.observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-anchor'] })
    scroller.addEventListener('scroll', onScroll, { passive: true })
    scroller.addEventListener('scrollend', settle)
    window.addEventListener('resize', schedule)
    return () => {
      observer.disconnect()
      scroller.removeEventListener('scroll', onScroll)
      scroller.removeEventListener('scrollend', settle)
      window.removeEventListener('resize', schedule)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [])

  const go = (key: string) => {
    const scroller = scrollerOf(ref.current)
    const sections = scroller ? sectionsIn(scroller) : []
    const el = sections.find((section) => section.dataset.anchor === key)
    setActive(key)
    if (!scroller || !el) return
    jumping.current = key
    window.setTimeout(() => {
      if (jumping.current === key) jumping.current = null
    }, 1500)
    // The first section goes to the very top, so the page's own header comes back with it.
    const top =
      el === sections[0]
        ? 0
        : el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 16
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    scroller.scrollTo({ top, behavior: still ? 'auto' : 'smooth' })
  }

  const shown = scrolls && titles.length >= MIN_SECTIONS
  return (
    // A sticky box of no height: it rides the middle of the pane without taking room in the page or covering a classic scrollbar.
    <div ref={ref} className="pointer-events-none sticky top-1/2 z-[4] hidden h-0 desktop:block">
      {shown ? (
        <nav
          data-page-anchors=""
          aria-label={t('pageAnchors')}
          className="pointer-events-auto absolute -right-[27px] flex -translate-y-1/2 flex-col items-center py-2"
          onMouseLeave={() => setHover(null)}
        >
          {titles.map((title) => {
            const on = title === active
            const pointed = title === hover?.key
            const show = (event: { currentTarget: HTMLButtonElement }) =>
              setHover({ key: title, top: event.currentTarget.offsetTop + event.currentTarget.offsetHeight / 2 })
            return (
              // A 7px row around a 3px bar, as the conversation map draws its ticks.
              <button
                key={title}
                type="button"
                aria-label={title}
                aria-current={on ? 'location' : undefined}
                onClick={() => go(title)}
                onMouseEnter={show}
                onFocus={show}
                onBlur={() => setHover(null)}
                className="flex h-[7px] w-6 cursor-pointer items-center justify-center rounded-[2px] border-0 bg-transparent p-0 focus-visible:shadow-(--focus-ring) focus-visible:outline-none"
              >
                <span
                  aria-hidden
                  className={`h-[3px] rounded-[2px] transition-colors ${
                    on
                      ? 'w-[18px] bg-(--text-primary)'
                      : pointed
                        ? 'w-3 bg-(--text-tertiary)'
                        : 'w-3 bg-(--border-strong)'
                  }`}
                />
              </button>
            )
          })}
          {hover && titles.includes(hover.key) ? (
            <div
              role="tooltip"
              style={{ top: hover.top }}
              className="pointer-events-none absolute right-full mr-2 w-max max-w-[300px] -translate-y-1/2 truncate rounded-md border border-(--border-default) bg-(--surface-card) px-[10px] py-[6px] font-sans text-[12.5px] font-normal leading-[1.45] text-(--text-primary) shadow-(--shadow-md)"
            >
              {hover.key}
            </div>
          ) : null}
        </nav>
      ) : null}
    </div>
  )
}
