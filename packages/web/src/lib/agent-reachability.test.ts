import { describe, expect, it } from 'vitest'
import {
  buildAgentReachabilityGraph,
  connectedAgentIds,
  isTraceEdge,
  reachabilityLinks,
  reachabilityNeighborhood,
  reachabilityTrace,
  type ReachabilityAgentPolicy
} from './agent-reachability'

const selected = (id: string, overrides: Partial<ReachabilityAgentPolicy> = {}): ReachabilityAgentPolicy => ({
  id,
  callPolicy: 'selected',
  allowedCallerAgentIds: [],
  outboundPolicy: 'selected',
  allowedTargetAgentIds: [],
  ...overrides
})

describe('agent reachability graph', () => {
  it('requires both source outbound and target inbound admission', () => {
    const graph = buildAgentReachabilityGraph([
      selected('a', { allowedTargetAgentIds: ['b', 'c'] }),
      selected('b', { allowedCallerAgentIds: ['a'] }),
      selected('c')
    ])

    expect(graph.edges).toEqual([{ fromAgentId: 'a', toAgentId: 'b' }])
  })

  it('treats all/all defaults as a complete directed graph', () => {
    const all = (id: string): ReachabilityAgentPolicy => ({
      id,
      callPolicy: 'all',
      allowedCallerAgentIds: [],
      outboundPolicy: 'all',
      allowedTargetAgentIds: []
    })
    const graph = buildAgentReachabilityGraph([all('a'), all('b'), all('c')])

    expect(graph.edges).toHaveLength(6)
    expect(graph.components).toEqual([{ id: 0, agentIds: ['a', 'b', 'c'], cyclic: true, layer: 0 }])
  })

  it('layers the condensed graph from callers to targets', () => {
    const graph = buildAgentReachabilityGraph([
      selected('a', { allowedTargetAgentIds: ['b'] }),
      selected('b', { allowedCallerAgentIds: ['a'], allowedTargetAgentIds: ['c'] }),
      selected('c', { allowedCallerAgentIds: ['b'] })
    ])

    expect(graph.edges).toEqual([
      { fromAgentId: 'a', toAgentId: 'b' },
      { fromAgentId: 'b', toAgentId: 'c' }
    ])
    expect(graph.components.map(({ agentIds, cyclic, layer }) => ({ agentIds, cyclic, layer }))).toEqual([
      { agentIds: ['a'], cyclic: false, layer: 0 },
      { agentIds: ['b'], cyclic: false, layer: 1 },
      { agentIds: ['c'], cyclic: false, layer: 2 }
    ])
  })

  it('condenses a cycle before layering its downstream agents', () => {
    const graph = buildAgentReachabilityGraph([
      selected('a', { allowedCallerAgentIds: ['b'], allowedTargetAgentIds: ['b'] }),
      selected('b', { allowedCallerAgentIds: ['a'], allowedTargetAgentIds: ['a', 'c'] }),
      selected('c', { allowedCallerAgentIds: ['b'] })
    ])

    expect(graph.components.map(({ agentIds, cyclic, layer }) => ({ agentIds, cyclic, layer }))).toEqual([
      { agentIds: ['a', 'b'], cyclic: true, layer: 0 },
      { agentIds: ['c'], cyclic: false, layer: 1 }
    ])
  })

  it('finds transitive upstream and downstream reachability for a focus agent', () => {
    const graph = buildAgentReachabilityGraph([
      selected('a', { allowedTargetAgentIds: ['b'] }),
      selected('b', { allowedCallerAgentIds: ['a'], allowedTargetAgentIds: ['c'] }),
      selected('c', { allowedCallerAgentIds: ['b'], allowedTargetAgentIds: ['d'] }),
      selected('d', { allowedCallerAgentIds: ['c'] })
    ])

    const neighborhood = reachabilityNeighborhood(graph, 'c')
    expect([...neighborhood.upstreamAgentIds]).toEqual(expect.arrayContaining(['a', 'b']))
    expect([...neighborhood.downstreamAgentIds]).toEqual(['d'])
  })

  it('does not include the focused agent in either side of a cycle neighborhood', () => {
    const graph = buildAgentReachabilityGraph([
      selected('a', { allowedCallerAgentIds: ['b'], allowedTargetAgentIds: ['b'] }),
      selected('b', { allowedCallerAgentIds: ['a'], allowedTargetAgentIds: ['a'] })
    ])

    const neighborhood = reachabilityNeighborhood(graph, 'a')
    expect([...neighborhood.upstreamAgentIds]).toEqual(['b'])
    expect([...neighborhood.downstreamAgentIds]).toEqual(['b'])
  })

  it('collapses a mutual pair into one link and keeps one-way paths directed', () => {
    const graph = buildAgentReachabilityGraph([
      selected('a', { allowedCallerAgentIds: ['b'], allowedTargetAgentIds: ['b', 'c'] }),
      selected('b', { allowedCallerAgentIds: ['a'], allowedTargetAgentIds: ['a'] }),
      selected('c', { allowedCallerAgentIds: ['a'] })
    ])

    expect(graph.edges).toHaveLength(3)
    expect(reachabilityLinks(graph)).toEqual([
      { fromAgentId: 'a', toAgentId: 'b', mutual: true },
      { fromAgentId: 'a', toAgentId: 'c', mutual: false }
    ])
  })

  it('separates connected agents from those with no call paths', () => {
    const graph = buildAgentReachabilityGraph([
      selected('a', { allowedTargetAgentIds: ['b'] }),
      selected('b', { allowedCallerAgentIds: ['a'] }),
      selected('lonely')
    ])

    expect([...connectedAgentIds(graph)].sort()).toEqual(['a', 'b'])
  })

  it('traces only edges on a path through the focus agent', () => {
    // a → b → focus → d, plus a → d which bypasses the focus.
    const graph = buildAgentReachabilityGraph([
      selected('a', { allowedTargetAgentIds: ['b', 'd'] }),
      selected('b', { allowedCallerAgentIds: ['a'], allowedTargetAgentIds: ['focus'] }),
      selected('focus', { allowedCallerAgentIds: ['b'], allowedTargetAgentIds: ['d'] }),
      selected('d', { allowedCallerAgentIds: ['focus', 'a'] })
    ])

    const all = reachabilityTrace(graph, 'focus', 'all')
    expect([...all.agentIds].sort()).toEqual(['a', 'b', 'd', 'focus'])
    expect(isTraceEdge(all, 'a', 'b')).toBe(true)
    expect(isTraceEdge(all, 'b', 'focus')).toBe(true)
    expect(isTraceEdge(all, 'focus', 'd')).toBe(true)
    expect(isTraceEdge(all, 'a', 'd')).toBe(false)

    const direct = reachabilityTrace(graph, 'focus', 'direct')
    expect([...direct.agentIds].sort()).toEqual(['b', 'd', 'focus'])
    expect(isTraceEdge(direct, 'a', 'b')).toBe(false)
    expect(isTraceEdge(direct, 'b', 'focus')).toBe(true)
    expect(isTraceEdge(direct, 'focus', 'd')).toBe(true)
  })
})
