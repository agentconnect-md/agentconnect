// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENTS, type Agent } from '@/lib/data'
import { buildAgentReachabilityGraph, reachabilityLinks } from '@/lib/agent-reachability'

vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ orgPath: (path: string) => path })
}))

vi.mock('@/components/marks', () => ({
  AgentIconView: () => <span data-testid="agent-icon" />,
  LoadingState: () => <span>Loading</span>
}))

import { AgentReachabilityOverview } from './AgentReachabilityOverview'

let root: Root | undefined
let container: HTMLDivElement | undefined

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

async function render(agents: Agent[]) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(<AgentReachabilityOverview agents={agents} daemons={[]} loading={false} />)
  })
  return container
}

const nodes = (scope: HTMLElement) => Array.from(scope.querySelectorAll<HTMLButtonElement>('button[data-agent-id]'))
const activeLinks = (scope: HTMLElement) =>
  Array.from(scope.querySelectorAll('g[data-active="true"]')).map((link) => link.getAttribute('data-link'))

// a → b → c, with `lonely` configured to reach nobody.
const chain = (): Agent[] => {
  const policy = (id: string, targets: string[], callers: string[]): Agent => ({
    ...AGENTS[0]!,
    id,
    name: id,
    displayName: undefined,
    callPolicy: 'selected',
    allowedCallerAgentIds: callers,
    outboundPolicy: 'selected',
    allowedTargetAgentIds: targets
  })
  return [policy('a', ['b'], []), policy('b', ['c'], ['a']), policy('c', [], ['b']), policy('lonely', [], [])]
}

describe('AgentReachabilityOverview', () => {
  it('draws one link per agent pair', async () => {
    const view = await render(AGENTS)
    const links = reachabilityLinks(buildAgentReachabilityGraph(AGENTS))
    expect(view.querySelectorAll('g[data-link]')).toHaveLength(links.length)
  })

  it('keeps agents without call paths off the canvas and lists them as links', async () => {
    const view = await render(chain())

    expect(
      nodes(view)
        .map((node) => node.dataset.agentId)
        .sort()
    ).toEqual(['a', 'b', 'c'])
    const unconnected = view.querySelector<HTMLAnchorElement>('a[data-unconnected-agent="lonely"]')
    expect(unconnected?.getAttribute('href')).toBe('/agents/lonely')
  })

  it('selecting an agent traces every hop and opens its details', async () => {
    const view = await render(chain())
    const node = (id: string) => view.querySelector<HTMLButtonElement>(`button[data-agent-id="${id}"]`)!

    expect(view.querySelector('[data-testid="reachability-inspector"]')).toBeNull()
    expect(activeLinks(view)).toEqual([])
    await act(async () => node('c').click())

    const inspector = view.querySelector<HTMLElement>('[data-testid="reachability-inspector"]')!
    expect(node('c').getAttribute('aria-pressed')).toBe('true')
    expect(inspector.querySelector('a[href="/agents/c"]')).not.toBeNull()
    expect(activeLinks(view).sort()).toEqual(['a:b', 'b:c'])
    expect(nodes(view).every((candidate) => candidate.classList.contains('opacity-100'))).toBe(true)
  })

  it('dims agents that are on no path through the selection', async () => {
    const agents = chain()
    agents[0] = { ...agents[0]!, allowedTargetAgentIds: ['b', 'side'] }
    agents.push({ ...agents[0]!, id: 'side', name: 'side', allowedTargetAgentIds: [], allowedCallerAgentIds: ['a'] })
    const view = await render(agents)
    const node = (id: string) => view.querySelector<HTMLButtonElement>(`button[data-agent-id="${id}"]`)!

    await act(async () => node('c').click())

    expect(node('side').classList.contains('opacity-30')).toBe(true)
    expect(activeLinks(view).sort()).toEqual(['a:b', 'b:c'])
  })

  it('moves the selection to a neighbour picked in the details panel', async () => {
    const view = await render(chain())
    const node = (id: string) => view.querySelector<HTMLButtonElement>(`button[data-agent-id="${id}"]`)!
    await act(async () => node('a').click())

    const inspector = view.querySelector<HTMLElement>('[data-testid="reachability-inspector"]')!
    const neighbour = inspector.querySelector<HTMLButtonElement>('li button')!
    await act(async () => neighbour.click())

    expect(node('b').getAttribute('aria-pressed')).toBe('true')
    expect(node('a').getAttribute('aria-pressed')).toBe('false')
  })

  it('clears the selection from the canvas background', async () => {
    const view = await render(chain())
    await act(async () => view.querySelector<HTMLButtonElement>('button[data-agent-id="b"]')!.click())
    expect(view.querySelector('[data-testid="reachability-inspector"]')).not.toBeNull()

    await act(async () => view.querySelector<HTMLElement>('[data-testid="reachability-canvas"]')!.click())
    expect(view.querySelector('[data-testid="reachability-inspector"]')).toBeNull()
  })

  it('swallows the click that ends a drag but not a later one', async () => {
    const view = await render(chain())
    const canvas = view.querySelector<HTMLElement>('[data-testid="reachability-canvas"]')!
    const node = (id: string) => view.querySelector<HTMLButtonElement>(`button[data-agent-id="${id}"]`)!
    canvas.setPointerCapture = () => {}
    const at = (event: Event, timeStamp: number) => {
      Object.defineProperty(event, 'timeStamp', { value: timeStamp })
      return event
    }
    const drag = (start: number) => {
      const pointer = (type: string, clientX: number, timeStamp: number) =>
        at(new PointerEvent(type, { pointerId: 1, pointerType: 'mouse', button: 0, clientX, bubbles: true }), timeStamp)
      canvas.dispatchEvent(pointer('pointerdown', 10, start))
      canvas.dispatchEvent(pointer('pointermove', 60, start + 10))
      canvas.dispatchEvent(pointer('pointerup', 60, start + 20))
    }

    // A touch drag produces no click of its own, so the next tap must still land.
    await act(async () => {
      drag(1000)
      node('b').dispatchEvent(at(new MouseEvent('click', { bubbles: true }), 5000))
    })
    expect(node('b').getAttribute('aria-pressed')).toBe('true')

    await act(async () => {
      drag(6000)
      node('a').dispatchEvent(at(new MouseEvent('click', { bubbles: true }), 6021))
    })
    expect(node('a').getAttribute('aria-pressed')).toBe('false')
    expect(node('b').getAttribute('aria-pressed')).toBe('true')
  })

  it('toggles full screen without remounting the canvas', async () => {
    const view = await render(chain())
    const canvas = view.querySelector<HTMLElement>('[data-testid="reachability-canvas"]')!
    const toggle = () =>
      view.querySelector<HTMLButtonElement>('button[aria-label="Full screen"],button[aria-label="Exit full screen"]')!

    expect(canvas.classList.contains('h-full')).toBe(false)
    await act(async () => toggle().click())

    expect(view.querySelector('[data-testid="reachability-canvas"]')).toBe(canvas)
    expect(canvas.classList.contains('h-full')).toBe(true)
    expect(toggle().getAttribute('aria-label')).toBe('Exit full screen')

    await act(async () => toggle().click())
    expect(canvas.classList.contains('h-full')).toBe(false)
  })

  it('uses a bottom sheet and page-friendly touch scrolling on a phone', async () => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(<AgentReachabilityOverview agents={chain()} daemons={[]} loading={false} compact />)
    })
    const canvas = container.querySelector<HTMLElement>('[data-testid="reachability-canvas"]')!
    expect(canvas.classList.contains('touch-pan-y')).toBe(true)

    await act(async () => container!.querySelector<HTMLButtonElement>('button[data-agent-id="b"]')!.click())
    const sheet = container.querySelector<HTMLElement>('[data-testid="reachability-inspector"]')!
    expect(sheet.classList.contains('bottom-0')).toBe(true)

    await act(async () => container!.querySelector<HTMLButtonElement>('button[aria-label="Full screen"]')!.click())
    expect(canvas.classList.contains('touch-none')).toBe(true)
  })

  it('explains an organization that has no call paths yet', async () => {
    const view = await render(chain().filter((agent) => agent.id === 'lonely'))

    expect(view.querySelector('[data-testid="reachability-canvas"]')).toBeNull()
    expect(view.textContent).toContain('No call paths yet')
    expect(view.querySelector('a[data-unconnected-agent="lonely"]')).not.toBeNull()
  })
})
