// @vitest-environment happy-dom

// Which cards count as arrived, and how an arrival moves the open viewer to its new revision (artifacts.md §11.4).
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Turn } from '@/components/console/session-turns'
import type { FmtStep } from '@/components/console/transcript-steps'
import type { ArtifactViewerState } from '@/lib/artifact-viewer-url'
import { consoleKeys } from '@/lib/swr-keys'
import { artifactArrivals, useArtifactFollow } from './artifact-arrivals'

const mutate = vi.fn()
vi.mock('swr', () => ({ useSWRConfig: () => ({ mutate }) }))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const A = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const B = '7c2e9f10-3a4b-4c5d-8e6f-1a2b3c4d5e6f'

const user = (key: string): Turn => ({ kind: 'user', key, text: key }) as unknown as Turn
const bot = (key: string, ...cards: [string, number][]): Turn =>
  ({
    kind: 'bot',
    key,
    steps: [
      { text: 'work' } as FmtStep,
      ...cards.map(
        ([artifactId, revision]) => ({ text: '', artifact: { artifactId, revision, title: 'T' } }) as FmtStep
      )
    ]
  }) as unknown as Turn
const ids = (markers: { artifactId: string; revision: number }[]) => markers.map((m) => `${m.artifactId}:${m.revision}`)

describe('artifactArrivals', () => {
  it('arrives nothing on the first pass, which is the history', () => {
    const { arrived } = artifactArrivals(null, [user('u1'), bot('b1', [A, 1])])
    expect(arrived).toEqual([])
  })

  it('arrives a card in a turn appended after the last pass', () => {
    const first = artifactArrivals(null, [user('u1'), bot('b1', [A, 1])])
    const { arrived } = artifactArrivals(first.next, [user('u1'), bot('b1', [A, 1]), user('u2'), bot('b2', [A, 2])])
    expect(ids(arrived)).toEqual([`${A}:2`])
  })

  it('arrives a card the last turn grew', () => {
    const first = artifactArrivals(null, [user('u1'), bot('b1')])
    const { arrived } = artifactArrivals(first.next, [user('u1'), bot('b1', [B, 1])])
    expect(ids(arrived)).toEqual([`${B}:1`])
  })

  it('arrives nothing from an earlier page prepended before the turns it knew', () => {
    const first = artifactArrivals(null, [user('u5'), bot('b5')])
    const { arrived } = artifactArrivals(first.next, [user('u1'), bot('b1', [A, 1]), user('u5'), bot('b5')])
    expect(arrived).toEqual([])
  })

  it('arrives a card once, even when its live turn is replaced by its saved row', () => {
    const first = artifactArrivals(null, [user('u1')])
    const live = artifactArrivals(first.next, [user('u1'), bot('b:live:t1', [A, 3])])
    expect(ids(live.arrived)).toEqual([`${A}:3`])
    const saved = artifactArrivals(live.next, [user('u1'), bot('b:s#4', [A, 3])])
    expect(saved.arrived).toEqual([])
  })

  it('arrives every card after an empty first page', () => {
    const first = artifactArrivals(null, [])
    const { arrived } = artifactArrivals(first.next, [user('u1'), bot('b1', [A, 1])])
    expect(ids(arrived)).toEqual([`${A}:1`])
  })

  it('arrives nothing when none of the turns it knew survive, as after a reset', () => {
    const first = artifactArrivals(null, [user('u1')])
    const { arrived } = artifactArrivals(first.next, [user('x1'), bot('x2', [A, 1])])
    expect(arrived).toEqual([])
  })
})

describe('useArtifactFollow', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>
  let follow: ReturnType<typeof useArtifactFollow>
  const marker = (artifactId: string, revision: number) => ({ artifactId, revision, title: 'T' })

  function Harness({ viewer }: { viewer: ArtifactViewerState | null }) {
    follow = useArtifactFollow({ orgId: 'org-1', viewer })
    return null
  }
  async function render(viewer: ArtifactViewerState | null) {
    await act(async () => root.render(<Harness viewer={viewer} />))
  }

  beforeEach(() => {
    mutate.mockReset()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('rereads the artifact the viewer shows when a card for it arrives', async () => {
    await render({ artifactId: A, revision: 2, path: null, placement: 'dock' })
    follow([marker(B, 1), marker(A, 3)])
    expect(mutate).toHaveBeenCalledExactlyOnceWith(consoleKeys.artifact('org-1', A))
  })

  it('leaves the page alone when no viewer is open or the card is for another artifact', async () => {
    await render(null)
    follow([marker(A, 1)])
    await render({ artifactId: B, revision: 1, path: null, placement: 'pane' })
    follow([marker(A, 2)])
    expect(mutate).not.toHaveBeenCalled()
  })
})
