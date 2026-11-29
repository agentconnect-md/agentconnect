import { describe, expect, it } from 'vitest'
import { buildAgentReachabilityGraph, type ReachabilityAgentPolicy } from '@/lib/agent-reachability'
import { layoutGraph, NODE_HEIGHT, NODE_WIDTH } from './layout'

const agent = (id: string, targets: string[] = [], callers: string[] = []): ReachabilityAgentPolicy => ({
  id,
  callPolicy: 'selected',
  allowedCallerAgentIds: callers,
  outboundPolicy: 'selected',
  allowedTargetAgentIds: targets
})

const fanOut = (count: number) => {
  const targets = Array.from({ length: count }, (_, index) => `target-${index}`)
  return [agent('root', targets), ...targets.map((id) => agent(id, [], ['root']))]
}

describe('layoutGraph', () => {
  it('leaves agents without call paths out of the graph', () => {
    const layout = layoutGraph(
      buildAgentReachabilityGraph([agent('a', ['b']), agent('b', [], ['a']), agent('lonely'), agent('idle')])
    )
    expect([...layout.nodes.keys()].sort()).toEqual(['a', 'b'])
    expect(layout.links).toHaveLength(1)
  })

  it('lays callers out to the left of the agents they call', () => {
    const layout = layoutGraph(
      buildAgentReachabilityGraph([agent('a', ['b']), agent('b', ['c'], ['a']), agent('c', [], ['b'])])
    )
    expect(layout.nodes.get('a')!.x).toBeLessThan(layout.nodes.get('b')!.x)
    expect(layout.nodes.get('b')!.x).toBeLessThan(layout.nodes.get('c')!.x)
  })

  it('keeps a moderate layer as a single column', () => {
    const layout = layoutGraph(buildAgentReachabilityGraph(fanOut(8)))
    const targetColumns = new Set(
      [...layout.nodes.values()].filter((node) => node.agentId !== 'root').map((node) => node.x)
    )
    expect(targetColumns.size).toBe(1)
  })

  it('wraps a crowded layer into sub-columns instead of one tall stack', () => {
    const layout = layoutGraph(buildAgentReachabilityGraph(fanOut(24)))
    const targetColumns = new Set(
      [...layout.nodes.values()].filter((node) => node.agentId !== 'root').map((node) => node.x)
    )
    expect(targetColumns.size).toBe(3)
    expect(layout.height).toBeLessThan(24 * NODE_HEIGHT)
  })

  it('draws a mutual pair as one double-headed link inside a labelled group', () => {
    const layout = layoutGraph(buildAgentReachabilityGraph([agent('a', ['b'], ['b']), agent('b', ['a'], ['a'])]))
    expect(layout.links).toHaveLength(1)
    expect(layout.links[0]!.mutual).toBe(true)
    expect(layout.groups).toHaveLength(1)
    const group = layout.groups[0]!
    expect(group.labelled).toBe(true)
    for (const node of layout.nodes.values()) {
      expect(node.x).toBeGreaterThan(group.x)
      expect(node.x + NODE_WIDTH).toBeLessThan(group.x + group.width)
      expect(node.y).toBeGreaterThan(group.y)
      expect(node.y + NODE_HEIGHT).toBeLessThan(group.y + group.height)
    }
  })

  it('keeps every node and arc inside the reported bounds', () => {
    const layout = layoutGraph(
      buildAgentReachabilityGraph([agent('a', ['b'], ['c']), agent('b', ['c'], ['a']), agent('c', ['a'], ['b'])])
    )
    for (const node of layout.nodes.values()) {
      expect(node.x).toBeGreaterThanOrEqual(0)
      expect(node.x + NODE_WIDTH).toBeLessThanOrEqual(layout.width)
      expect(node.y + NODE_HEIGHT).toBeLessThanOrEqual(layout.height)
    }
    for (const link of layout.links) {
      const xs = link.path
        .match(/-?[\d.]+/g)!
        .map(Number)
        .filter((_, index) => index % 2 === 0)
      expect(Math.min(...xs)).toBeGreaterThanOrEqual(0)
      expect(Math.max(...xs)).toBeLessThanOrEqual(layout.width)
    }
  })

  it('orders a layer so links to the previous layer do not cross', () => {
    const layout = layoutGraph(
      buildAgentReachabilityGraph([
        agent('top', ['x']),
        agent('bottom', ['y']),
        agent('y', [], ['bottom']),
        agent('x', [], ['top'])
      ])
    )
    const above = (first: string, second: string) => layout.nodes.get(first)!.y < layout.nodes.get(second)!.y
    expect(above('top', 'bottom')).toBe(above('x', 'y'))
  })
})
