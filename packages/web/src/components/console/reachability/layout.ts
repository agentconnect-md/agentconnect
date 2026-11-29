import {
  connectedAgentIds,
  reachabilityLinks,
  type AgentReachabilityGraph,
  type ReachabilityLink
} from '@/lib/agent-reachability'

export const NODE_WIDTH = 196
export const NODE_HEIGHT = 66
const NODE_GAP = 18
const COMPONENT_GAP = 42
const LAYER_GAP = 132
const COLUMN_GAP = 72
const GRAPH_PADDING = 40
const GROUP_PADDING = 8
const MAX_ROWS = 10
const PORT_SPAN = NODE_HEIGHT - 30
const PORT_STEP = 9

export interface PositionedNode {
  agentId: string
  x: number
  y: number
}

export interface PositionedLink extends ReachabilityLink {
  key: string
  path: string
  midX: number
  midY: number
}

export interface PositionedGroup {
  componentId: number
  x: number
  y: number
  width: number
  height: number
  labelled: boolean
}

export interface ReachabilityLayout {
  width: number
  height: number
  nodes: Map<string, PositionedNode>
  links: PositionedLink[]
  groups: PositionedGroup[]
}

interface OrderedComponent {
  id: number
  agentIds: string[]
}

type Side = 'left' | 'right'
type Curve = [number, number, number, number, number, number, number, number]

const mean = (values: number[]) => values.reduce((total, value) => total + value, 0) / values.length

/** Barycenter sweeps: each agent drifts toward its neighbours in adjacent layers, mutual groups staying contiguous. */
function orderLayers(graph: AgentReachabilityGraph, layers: OrderedComponent[][]): OrderedComponent[][] {
  const layerOf = new Map<string, number>()
  const rank = new Map<string, number>()
  const rerank = (layerIndex: number) => {
    const agentIds = layers[layerIndex]!.flatMap((component) => component.agentIds)
    agentIds.forEach((agentId, index) => rank.set(agentId, (index + 0.5) / agentIds.length))
  }
  layers.forEach((layer, layerIndex) => {
    for (const component of layer) for (const agentId of component.agentIds) layerOf.set(agentId, layerIndex)
    rerank(layerIndex)
  })

  const sweep = (layerIndex: number, towardEarlier: boolean) => {
    const pull = new Map<string, number>()
    for (const component of layers[layerIndex]!) {
      for (const agentId of component.agentIds) {
        const neighbours = [
          ...(graph.incomingByAgentId.get(agentId) ?? []),
          ...(graph.outgoingByAgentId.get(agentId) ?? [])
        ].filter((peerId) => {
          const peerLayer = layerOf.get(peerId)
          if (peerLayer === undefined) return false
          return towardEarlier ? peerLayer < layerIndex : peerLayer > layerIndex
        })
        pull.set(
          agentId,
          neighbours.length > 0 ? mean(neighbours.map((peerId) => rank.get(peerId)!)) : rank.get(agentId)!
        )
      }
    }
    for (const component of layers[layerIndex]!) component.agentIds.sort((a, b) => pull.get(a)! - pull.get(b)!)
    const componentPull = new Map(
      layers[layerIndex]!.map((component) => [component.id, mean(component.agentIds.map((id) => pull.get(id)!))])
    )
    layers[layerIndex]!.sort((a, b) => componentPull.get(a.id)! - componentPull.get(b.id)!)
    rerank(layerIndex)
  }

  for (let round = 0; round < 2; round += 1) {
    for (let index = 1; index < layers.length; index += 1) sweep(index, true)
    for (let index = layers.length - 2; index >= 0; index -= 1) sweep(index, false)
  }
  return layers
}

/** Left-to-right layers of the agents that have call paths; agents without any are left out. */
export function layoutGraph(graph: AgentReachabilityGraph): ReachabilityLayout {
  const connected = connectedAgentIds(graph)
  const byLayer = new Map<number, OrderedComponent[]>()
  for (const component of graph.components) {
    if (!component.agentIds.some((agentId) => connected.has(agentId))) continue
    const layer = byLayer.get(component.layer) ?? []
    layer.push({ id: component.id, agentIds: [...component.agentIds] })
    byLayer.set(component.layer, layer)
  }
  const layers = orderLayers(
    graph,
    [...byLayer.keys()].sort((a, b) => a - b).map((layer) => byLayer.get(layer)!)
  )

  const nodes = new Map<string, PositionedNode>()
  const wrappedAgentIds = new Set<string>()
  const plans = layers.map((components) => {
    const agentIds = components.flatMap((component) => component.agentIds)
    const columnCount = Math.ceil(agentIds.length / MAX_ROWS)
    const rows = Math.ceil(agentIds.length / columnCount)
    const height =
      columnCount > 1
        ? rows * NODE_HEIGHT + (rows - 1) * NODE_GAP
        : agentIds.length * NODE_HEIGHT +
          (agentIds.length - components.length) * NODE_GAP +
          (components.length - 1) * COMPONENT_GAP
    return { components, agentIds, columnCount, rows, height }
  })
  const contentHeight = Math.max(0, ...plans.map((plan) => plan.height))

  let x = 0
  for (const plan of plans) {
    const yTop = (contentHeight - plan.height) / 2
    if (plan.columnCount === 1) {
      let y = yTop
      for (const component of plan.components) {
        for (const agentId of component.agentIds) {
          nodes.set(agentId, { agentId, x, y })
          y += NODE_HEIGHT + NODE_GAP
        }
        y += COMPONENT_GAP - NODE_GAP
      }
    } else {
      plan.agentIds.forEach((agentId, index) => {
        wrappedAgentIds.add(agentId)
        nodes.set(agentId, {
          agentId,
          x: x + Math.floor(index / plan.rows) * (NODE_WIDTH + COLUMN_GAP),
          y: yTop + (index % plan.rows) * (NODE_HEIGHT + NODE_GAP)
        })
      })
    }
    x += plan.columnCount * NODE_WIDTH + (plan.columnCount - 1) * COLUMN_GAP + LAYER_GAP
  }

  const links = reachabilityLinks(graph)
  const sides = links.map((link): [Side, Side] => {
    const source = nodes.get(link.fromAgentId)!
    const target = nodes.get(link.toAgentId)!
    if (source.x === target.x) return link.mutual || source.y < target.y ? ['right', 'right'] : ['left', 'left']
    return source.x < target.x ? ['right', 'left'] : ['left', 'right']
  })

  // Spread the links sharing one side of a node so they fan out instead of leaving from a single point.
  const ports = new Map<string, { linkIndex: number; end: 0 | 1; peer: PositionedNode }[]>()
  links.forEach((link, linkIndex) => {
    const ends = [link.fromAgentId, link.toAgentId] as const
    ends.forEach((agentId, end) => {
      const key = `${agentId}:${sides[linkIndex]![end]!}`
      const list = ports.get(key) ?? []
      list.push({ linkIndex, end: end as 0 | 1, peer: nodes.get(ends[1 - end]!)! })
      ports.set(key, list)
    })
  })
  const portOffsets = links.map((): [number, number] => [0, 0])
  for (const list of ports.values()) {
    list.sort((a, b) => a.peer.y - b.peer.y || a.peer.x - b.peer.x)
    const span = Math.min(PORT_SPAN, (list.length - 1) * PORT_STEP)
    list.forEach((port, index) => {
      portOffsets[port.linkIndex]![port.end] = list.length > 1 ? -span / 2 + (index * span) / (list.length - 1) : 0
    })
  }

  const curves = links.map((link, linkIndex): Curve => {
    const source = nodes.get(link.fromAgentId)!
    const target = nodes.get(link.toAgentId)!
    const [sourceSide, targetSide] = sides[linkIndex]!
    const startX = sourceSide === 'right' ? source.x + NODE_WIDTH : source.x
    const endX = targetSide === 'right' ? target.x + NODE_WIDTH : target.x
    const startY = source.y + NODE_HEIGHT / 2 + portOffsets[linkIndex]![0]
    const endY = target.y + NODE_HEIGHT / 2 + portOffsets[linkIndex]![1]

    if (source.x === target.x) {
      // Same-column arcs nest by distance so a mutual group reads as rings, not one overlapping curve.
      const rowsApart = Math.abs(source.y - target.y) / (NODE_HEIGHT + NODE_GAP)
      const bend = (sourceSide === 'right' ? 1 : -1) * Math.min(26 + 15 * rowsApart, 84)
      return [startX, startY, startX + bend, startY, endX + bend, endY, endX, endY]
    }
    const direction = source.x < target.x ? 1 : -1
    const gap = Math.abs(endX - startX)
    const curve = Math.max(48, gap / 2) * direction
    // A link that skips a column bows away from the row so it skims between nodes.
    const bow = gap > NODE_WIDTH ? -56 * direction : 0
    return [startX, startY, startX + curve, startY + bow, endX - curve, endY + bow, endX, endY]
  })

  // Arcs can reach past the outer columns, so the padding is measured from the drawn extent.
  let minX = 0
  let maxX = Math.max(0, x - LAYER_GAP)
  for (const curve of curves) {
    minX = Math.min(minX, curve[2], curve[4])
    maxX = Math.max(maxX, curve[2], curve[4])
  }
  const shiftX = GRAPH_PADDING - minX
  const shiftY = GRAPH_PADDING
  for (const node of nodes.values()) {
    node.x += shiftX
    node.y += shiftY
  }

  const groups: PositionedGroup[] = []
  for (const component of graph.components) {
    if (!component.cyclic) continue
    const columns = new Map<number, PositionedNode[]>()
    for (const agentId of component.agentIds) {
      const node = nodes.get(agentId)!
      columns.set(node.x, [...(columns.get(node.x) ?? []), node])
    }
    for (const [columnX, members] of columns) {
      const top = Math.min(...members.map((member) => member.y))
      const bottom = Math.max(...members.map((member) => member.y)) + NODE_HEIGHT
      groups.push({
        componentId: component.id,
        x: columnX - GROUP_PADDING,
        y: top - GROUP_PADDING,
        width: NODE_WIDTH + GROUP_PADDING * 2,
        height: bottom - top + GROUP_PADDING * 2,
        labelled: columns.size === 1 && !wrappedAgentIds.has(members[0]!.agentId)
      })
    }
  }

  return {
    width: maxX - minX + GRAPH_PADDING * 2,
    height: contentHeight + GRAPH_PADDING * 2,
    nodes,
    groups,
    links: links.map((link, index) => {
      const [x0, y0, x1, y1, x2, y2, x3, y3] = curves[index]!.map((value, at) =>
        at % 2 === 0 ? value + shiftX : value + shiftY
      ) as Curve
      return {
        ...link,
        key: `${link.fromAgentId}:${link.toAgentId}`,
        path: `M ${x0} ${y0} C ${x1} ${y1}, ${x2} ${y2}, ${x3} ${y3}`,
        midX: (x0 + 3 * x1 + 3 * x2 + x3) / 8,
        midY: (y0 + 3 * y1 + 3 * y2 + y3) / 8
      }
    })
  }
}
