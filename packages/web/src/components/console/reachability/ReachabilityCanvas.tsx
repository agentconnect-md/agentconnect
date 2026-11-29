'use client'

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent
} from 'react'
import { useTranslations } from 'next-intl'
import type { Agent } from '@/lib/data'
import {
  isTraceEdge,
  reachabilityTrace,
  type AgentReachabilityGraph,
  type ReachabilityTrace
} from '@/lib/agent-reachability'
import { AgentIconView } from '@/components/marks'
import { AgentFacts, type AgentSummary } from './AgentFacts'
import { Icon } from '@/components/ui'
import { NODE_HEIGHT, NODE_WIDTH, type PositionedLink, type ReachabilityLayout } from './layout'
import {
  fitViewport,
  focusRect,
  inspectorInsets,
  zoomAround,
  ZOOM_STEP,
  type InspectorPlacement,
  type Rect,
  type Size,
  type Viewport
} from './viewport'

type Hover = { kind: 'agent'; id: string } | { kind: 'link'; id: string }
type Gesture =
  | { kind: 'pan'; startX: number; startY: number; origin: Viewport; moved: boolean }
  | { kind: 'pinch'; distance: number; midX: number; midY: number; origin: Viewport }

const CARD_WIDTH = 252
const CARD_HEIGHT = 110
const DRAG_THRESHOLD = 4
const HOVER_DWELL_MS = 120
const PAN_KEY_STEP = 64
const GRID_SIZE = 24
const READABLE_SCALE = 0.9

const NODE_CLASS =
  'absolute flex cursor-pointer items-center gap-[10px] rounded-md border px-3 py-[9px] text-left shadow-(--shadow-xs) transition-[opacity,border-color,background-color] focus-visible:shadow-(--focus-ring) focus-visible:outline-none'
const STAGE_CLASS =
  'relative overflow-hidden bg-(--surface-app) bg-[radial-gradient(var(--border-default)_1px,transparent_1px)] select-none focus-visible:outline-none'

export function ReachabilityCanvas({
  graph,
  layout,
  agentById,
  summaries,
  selectedAgentId,
  trace,
  inspector,
  compact,
  expanded,
  onToggleExpanded,
  onSelect
}: {
  graph: AgentReachabilityGraph
  layout: ReachabilityLayout
  agentById: ReadonlyMap<string, Agent>
  summaries: ReadonlyMap<string, AgentSummary>
  selectedAgentId: string
  trace: ReachabilityTrace | null
  inspector: InspectorPlacement
  compact: boolean
  expanded: boolean
  onToggleExpanded: () => void
  onSelect: (agentId: string) => void
}) {
  const t = useTranslations('Agents.reachability')
  const markerId = useId()
  const cardId = useId()
  const containerRef = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<Size | null>(null)
  const [view, setView] = useState<Viewport>({ x: 0, y: 0, k: 1 })
  const [animated, setAnimated] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [hover, setHover] = useState<Hover | null>(null)
  const [card, setCard] = useState<Hover | null>(null)
  const viewRef = useRef(view)
  const sizeRef = useRef<Size | null>(null)
  const placementRef = useRef(inspector)
  const expandedRef = useRef(expanded)
  const focusZoomed = useRef(false)
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const gesture = useRef<Gesture | null>(null)
  const suppressClickUntil = useRef(0)
  const userMoved = useRef(false)
  placementRef.current = inspector
  expandedRef.current = expanded
  // A phone inline lets vertical swipes scroll the page; fullscreen and desktop own every gesture.
  const pageScrolls = compact && !expanded
  const insetsNow = (container: Size) => inspectorInsets(placementRef.current, container)
  const markUserMoved = () => {
    userMoved.current = true
    focusZoomed.current = false
  }

  const applyView = useCallback((next: Viewport, animate: boolean) => {
    viewRef.current = next
    setView(next)
    setAnimated(animate)
  }, [])

  // A data refresh rebuilds the layout object; only a real change in positions should reset the camera.
  const layoutKey = useMemo(
    () => [...layout.nodes.values()].map((node) => `${node.agentId}:${node.x}:${node.y}`).join('|'),
    [layout]
  )
  const layoutRef = useRef(layout)
  layoutRef.current = layout
  const empty = layout.nodes.size === 0

  const fit = useCallback(
    (animate: boolean) => {
      const container = sizeRef.current
      if (!container || container.width === 0) return
      const content = { x: 0, y: 0, width: layoutRef.current.width, height: layoutRef.current.height }
      applyView(fitViewport(content, container, insetsNow(container)), animate)
    },
    [applyView]
  )

  const reveal = useCallback(
    (agentIds: Iterable<string>, minScale = 0) => {
      const container = sizeRef.current
      const nodes = [...agentIds].flatMap((agentId) => layoutRef.current.nodes.get(agentId) ?? [])
      if (!container || container.width === 0 || nodes.length === 0) return
      const left = Math.min(...nodes.map((node) => node.x))
      const top = Math.min(...nodes.map((node) => node.y))
      const rect: Rect = {
        x: left,
        y: top,
        width: Math.max(...nodes.map((node) => node.x)) + NODE_WIDTH - left,
        height: Math.max(...nodes.map((node) => node.y)) + NODE_HEIGHT - top
      }
      const next = focusRect(viewRef.current, rect, container, insetsNow(container), minScale)
      if (next.x !== viewRef.current.x || next.y !== viewRef.current.y || next.k !== viewRef.current.k) {
        applyView(next, true)
      }
    },
    [applyView]
  )

  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const measure = () => {
      const next = { width: element.clientWidth, height: element.clientHeight }
      const first = sizeRef.current === null
      sizeRef.current = next
      setSize(next)
      if (first || !userMoved.current) fit(false)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [fit, empty])

  useEffect(() => {
    userMoved.current = false
    fit(false)
  }, [fit, layoutKey])

  // The inspector narrows the stage: an untouched camera refits beside it, a moved one only keeps the selection in view.
  useEffect(() => {
    if (!userMoved.current) fit(true)
  }, [fit, inspector])

  // A phone shows the whole graph too small to read, so selecting flies in and deselecting flies back out.
  useEffect(() => {
    if (selectedAgentId) {
      const scaleBefore = viewRef.current.k
      const untouched = !userMoved.current
      reveal([selectedAgentId], compact ? READABLE_SCALE : 0)
      if (viewRef.current.k !== scaleBefore) {
        userMoved.current = true
        focusZoomed.current = untouched
      }
    } else if (focusZoomed.current) {
      focusZoomed.current = false
      userMoved.current = false
      fit(true)
    }
  }, [compact, fit, reveal, selectedAgentId, inspector])

  const zoomBy = useCallback(
    (factor: number) => {
      const container = sizeRef.current
      if (!container) return
      markUserMoved()
      const insets = insetsNow(container)
      const center = { x: (container.width - insets.right) / 2, y: (container.height - insets.bottom) / 2 }
      applyView(zoomAround(viewRef.current, center, viewRef.current.k * factor), true)
    },
    [applyView]
  )

  // React registers wheel listeners as passive, so the zoom gesture needs a native one to cancel page zoom.
  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const pointIn = (event: { clientX: number; clientY: number }) => {
      const bounds = element.getBoundingClientRect()
      return { x: event.clientX - bounds.left, y: event.clientY - bounds.top }
    }
    const onWheel = (event: WheelEvent) => {
      const zooming = event.ctrlKey || event.metaKey
      // Inline, a plain wheel belongs to the page; fullscreen has no page to scroll, so it pans.
      if (!zooming && !expandedRef.current) return
      event.preventDefault()
      markUserMoved()
      if (!zooming) {
        applyView(
          { ...viewRef.current, x: viewRef.current.x - event.deltaX, y: viewRef.current.y - event.deltaY },
          false
        )
        return
      }
      const delta = Math.max(-50, Math.min(50, event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY))
      applyView(zoomAround(viewRef.current, pointIn(event), viewRef.current.k * Math.exp(-delta * 0.006)), false)
    }
    // Safari reports a trackpad pinch as gesture events instead of ctrl+wheel.
    let gestureScale = 1
    const onGestureStart = (event: Event) => {
      event.preventDefault()
      gestureScale = viewRef.current.k
    }
    const onGestureChange = (event: Event) => {
      event.preventDefault()
      markUserMoved()
      const pinch = event as Event & { scale: number; clientX: number; clientY: number }
      applyView(zoomAround(viewRef.current, pointIn(pinch), gestureScale * pinch.scale), false)
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    element.addEventListener('gesturestart', onGestureStart)
    element.addEventListener('gesturechange', onGestureChange)
    return () => {
      element.removeEventListener('wheel', onWheel)
      element.removeEventListener('gesturestart', onGestureStart)
      element.removeEventListener('gesturechange', onGestureChange)
    }
  }, [applyView, empty])

  useEffect(() => {
    if (!hover) {
      setCard(null)
      return
    }
    const timer = setTimeout(() => setCard(hover), HOVER_DWELL_MS)
    return () => clearTimeout(timer)
  }, [hover])

  const localPoint = (event: ReactPointerEvent) => {
    const bounds = event.currentTarget.getBoundingClientRect()
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top }
  }
  const startPinch = () => {
    const [a, b] = [...pointers.current.values()]
    if (!a || !b) return
    gesture.current = {
      kind: 'pinch',
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      midX: (a.x + b.x) / 2,
      midY: (a.y + b.y) / 2,
      origin: viewRef.current
    }
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if ((event.target as Element).closest('[data-canvas-control]')) return
    const point = localPoint(event)
    pointers.current.set(event.pointerId, point)
    if (pointers.current.size === 1) {
      gesture.current = { kind: 'pan', startX: point.x, startY: point.y, origin: viewRef.current, moved: false }
    } else if (pointers.current.size === 2) {
      event.currentTarget.setPointerCapture(event.pointerId)
      startPinch()
    }
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return
    const point = localPoint(event)
    pointers.current.set(event.pointerId, point)
    const current = gesture.current
    if (!current) return
    if (current.kind === 'pan') {
      const dx = point.x - current.startX
      const dy = point.y - current.startY
      if (!current.moved) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return
        if (pageScrolls && event.pointerType === 'touch' && Math.abs(dy) > Math.abs(dx)) {
          gesture.current = null
          return
        }
        current.moved = true
        markUserMoved()
        // Capturing only once a drag starts keeps a plain click landing on the node under the pointer.
        event.currentTarget.setPointerCapture(event.pointerId)
        setDragging(true)
        setHover(null)
      }
      applyView({ k: current.origin.k, x: current.origin.x + dx, y: current.origin.y + dy }, false)
      return
    }
    const [a, b] = [...pointers.current.values()]
    if (!a || !b) return
    markUserMoved()
    const midX = (a.x + b.x) / 2
    const midY = (a.y + b.y) / 2
    const scale = (current.origin.k * Math.hypot(a.x - b.x, a.y - b.y)) / current.distance
    const zoomed = zoomAround(current.origin, { x: current.midX, y: current.midY }, scale)
    applyView({ k: zoomed.k, x: zoomed.x + midX - current.midX, y: zoomed.y + midY - current.midY }, false)
  }

  const onPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(event.pointerId)) return
    const current = gesture.current
    // Only the click this gesture itself produces is swallowed; a later tap or key press must get through.
    if (current && (current.kind === 'pinch' || current.moved)) suppressClickUntil.current = event.timeStamp + 60
    gesture.current = null
    setDragging(false)
    const [remaining] = [...pointers.current.values()]
    if (remaining) {
      gesture.current = { kind: 'pan', startX: remaining.x, startY: remaining.y, origin: viewRef.current, moved: true }
    }
  }

  const onClickCapture = (event: ReactMouseEvent) => {
    if (event.timeStamp > suppressClickUntil.current) return
    suppressClickUntil.current = 0
    event.stopPropagation()
    event.preventDefault()
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return
    const pan = (dx: number, dy: number) => {
      markUserMoved()
      applyView({ ...viewRef.current, x: viewRef.current.x + dx, y: viewRef.current.y + dy }, true)
    }
    const onCanvas = event.target === event.currentTarget
    if (event.key === '+' || event.key === '=') zoomBy(ZOOM_STEP)
    else if (event.key === '-' || event.key === '_') zoomBy(1 / ZOOM_STEP)
    else if (event.key === '0') fit(true)
    else if (event.key === 'Escape' && selectedAgentId) onSelect('')
    else if (event.key === 'Escape' && expanded) onToggleExpanded()
    else if (onCanvas && event.key === 'ArrowLeft') pan(PAN_KEY_STEP, 0)
    else if (onCanvas && event.key === 'ArrowRight') pan(-PAN_KEY_STEP, 0)
    else if (onCanvas && event.key === 'ArrowUp') pan(0, PAN_KEY_STEP)
    else if (onCanvas && event.key === 'ArrowDown') pan(0, -PAN_KEY_STEP)
    else return
    event.preventDefault()
  }

  const linkByKey = useMemo(() => new Map(layout.links.map((link) => [link.key, link])), [layout.links])
  // A pinned selection owns the highlight; hovering only previews paths while nothing is selected.
  const hoverTrace = useMemo(
    () => (!trace && hover?.kind === 'agent' ? reachabilityTrace(graph, hover.id, 'direct') : null),
    [graph, hover, trace]
  )
  const hoveredLink = !trace && hover?.kind === 'link' ? (linkByKey.get(hover.id) ?? null) : null
  const activeTrace = trace ?? hoverTrace
  const highlightedAgentIds: ReadonlySet<string> | null = activeTrace
    ? activeTrace.agentIds
    : hoveredLink
      ? new Set([hoveredLink.fromAgentId, hoveredLink.toAgentId])
      : null
  const isActiveLink = (link: PositionedLink) => {
    if (!activeTrace) return hoveredLink?.key === link.key
    return (
      isTraceEdge(activeTrace, link.fromAgentId, link.toAgentId) ||
      (link.mutual && isTraceEdge(activeTrace, link.toAgentId, link.fromAgentId))
    )
  }
  const orderedLinks =
    highlightedAgentIds === null
      ? layout.links
      : [...layout.links].sort((a, b) => Number(isActiveLink(a)) - Number(isActiveLink(b)))

  // The inspector already describes the selected agent, so its hover card would only cover the graph.
  const cardNode =
    card?.kind === 'agent' && !dragging && card.id !== selectedAgentId ? layout.nodes.get(card.id) : undefined
  const cardSummary = cardNode ? summaries.get(cardNode.agentId) : undefined
  const cardLink = card?.kind === 'link' && !dragging ? linkByKey.get(card.id) : undefined
  let cardLeft = 0
  let cardTop = 0
  if (cardNode && size) {
    const nodeLeft = view.x + cardNode.x * view.k
    const nodeRight = nodeLeft + NODE_WIDTH * view.k
    const usableWidth = size.width - inspectorInsets(inspector, size).right
    cardLeft = nodeRight + 10
    if (cardLeft + CARD_WIDTH > usableWidth - 8) cardLeft = nodeLeft - 10 - CARD_WIDTH
    cardLeft = Math.max(8, Math.min(cardLeft, usableWidth - CARD_WIDTH - 8))
    cardTop = Math.max(8, Math.min(view.y + cardNode.y * view.k, size.height - CARD_HEIGHT - 8))
  }

  if (empty) {
    return (
      <div className="flex h-[260px] flex-col items-center justify-center bg-(--surface-app) px-6 text-center">
        <div className="font-sans text-[14px] font-semibold leading-normal text-(--text-primary)">
          {t('noPathsTitle')}
        </div>
        <div className="mt-1 max-w-[420px] font-sans text-[13px] font-normal leading-[1.5] text-(--text-tertiary)">
          {t('noPathsHint')}
        </div>
      </div>
    )
  }

  const gridSize = GRID_SIZE * view.k * (view.k < 0.5 ? 2 : 1)

  return (
    <div
      ref={containerRef}
      role="group"
      tabIndex={0}
      aria-label={t('canvasLabel')}
      data-testid="reachability-canvas"
      className={`${STAGE_CLASS} ${
        expanded ? 'h-full' : 'h-[60vh] min-h-[360px] desktop:h-[min(66vh,680px)]'
      } ${dragging ? 'cursor-grabbing' : 'cursor-grab'} ${pageScrolls ? 'touch-pan-y' : 'touch-none'}`}
      style={{ backgroundSize: `${gridSize}px ${gridSize}px`, backgroundPosition: `${view.x}px ${view.y}px` }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onClickCapture={onClickCapture}
      onClick={(event) => {
        if (!(event.target as Element).closest('[data-agent-id],[data-canvas-control]')) onSelect('')
      }}
      onKeyDown={onKeyDown}
      // Focusing an off-screen node makes the browser scroll this clipped box; the camera does that job instead.
      onScroll={(event) => event.currentTarget.scrollTo(0, 0)}
    >
      <div
        className={
          animated
            ? 'absolute top-0 left-0 origin-top-left transition-transform will-change-transform'
            : 'absolute top-0 left-0 origin-top-left will-change-transform'
        }
        style={{
          width: layout.width,
          height: layout.height,
          transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`
        }}
      >
        {layout.groups.map((group) => (
          <div
            key={`${group.componentId}:${group.x}`}
            className="pointer-events-none absolute rounded-lg border border-dashed border-(--border-strong) bg-(--surface-sunken) opacity-70"
            style={{ left: group.x, top: group.y, width: group.width, height: group.height }}
          >
            {group.labelled && (
              <span className="absolute -top-[18px] left-1 font-mono text-[10px] font-semibold leading-normal tracking-[.04em] whitespace-nowrap text-(--text-tertiary) uppercase">
                {t('groupLabel')}
              </span>
            )}
          </div>
        ))}

        <svg
          aria-hidden="true"
          className="absolute inset-0 overflow-visible"
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
        >
          <defs>
            {[
              { id: `${markerId}-idle`, fill: 'var(--text-tertiary)' },
              { id: `${markerId}-active`, fill: 'var(--brand)' }
            ].map((marker) => (
              <marker
                key={marker.id}
                id={marker.id}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 0 L 10 5 L 0 10 z" fill={marker.fill} />
              </marker>
            ))}
          </defs>
          {orderedLinks.map((link) => {
            const active = highlightedAgentIds !== null && isActiveLink(link)
            const dimmed = highlightedAgentIds !== null && !active
            const marker = active ? `url(#${markerId}-active)` : `url(#${markerId}-idle)`
            return (
              <g key={link.key} data-link={link.key} data-active={active ? 'true' : 'false'}>
                <path
                  d={link.path}
                  fill="none"
                  pointerEvents="none"
                  className="transition-[stroke-opacity]"
                  stroke={active ? 'var(--brand)' : 'var(--text-tertiary)'}
                  strokeWidth={active ? 1.8 : 1.25}
                  strokeOpacity={dimmed ? 0.12 : active ? 0.95 : 0.5}
                  markerEnd={marker}
                  markerStart={link.mutual ? marker : undefined}
                />
                <path
                  d={link.path}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={14}
                  pointerEvents="stroke"
                  onPointerEnter={(event) => {
                    if (event.pointerType === 'mouse') setHover({ kind: 'link', id: link.key })
                  }}
                  onPointerLeave={() => setHover(null)}
                />
              </g>
            )
          })}
        </svg>

        {[...layout.nodes.values()].map((node) => {
          const agent = agentById.get(node.agentId)
          const summary = summaries.get(node.agentId)
          if (!agent || !summary) return null
          const selected = selectedAgentId === node.agentId
          const dimmed = highlightedAgentIds !== null && !highlightedAgentIds.has(node.agentId)
          const incoming = graph.incomingByAgentId.get(node.agentId)?.length ?? 0
          const outgoing = graph.outgoingByAgentId.get(node.agentId)?.length ?? 0
          return (
            <button
              key={node.agentId}
              type="button"
              data-agent-id={node.agentId}
              aria-pressed={selected}
              aria-label={t('selectAgentAria', { agent: summary.label, incoming, outgoing })}
              aria-describedby={cardNode?.agentId === node.agentId ? cardId : undefined}
              className={`${NODE_CLASS} ${
                selected
                  ? 'border-(--border-strong) bg-(--surface-hover)'
                  : 'border-(--border-subtle) bg-(--surface-card) hover:border-(--border-strong)'
              } ${dimmed ? 'opacity-30' : 'opacity-100'}`}
              style={{ left: node.x, top: node.y, width: NODE_WIDTH, height: NODE_HEIGHT }}
              onClick={() => onSelect(node.agentId)}
              onPointerEnter={(event) => {
                if (event.pointerType === 'mouse') setHover({ kind: 'agent', id: node.agentId })
              }}
              onPointerLeave={() => setHover(null)}
              onFocus={(event) => {
                if (!event.currentTarget.matches(':focus-visible')) return
                reveal([node.agentId])
                setHover({ kind: 'agent', id: node.agentId })
              }}
              onBlur={() => setHover(null)}
            >
              <span className="relative flex h-9 w-9 flex-none items-center justify-center rounded-sm border border-(--border-subtle) bg-(--surface-sunken) [&>svg]:h-full [&>svg]:w-full">
                <AgentIconView icon={agent.icon} runtime={agent.runtime} size={36} />
                <span
                  className="absolute -right-[3px] -bottom-[3px] h-[10px] w-[10px] rounded-full border-2 border-(--surface-card)"
                  style={{ background: summary.statusDot }}
                />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
                <span className="truncate font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">
                  {summary.label}
                </span>
                <span className="font-mono text-[10.5px] font-normal leading-normal text-(--text-tertiary)">
                  {t('pathsSummary', { incoming, outgoing })}
                </span>
              </span>
            </button>
          )
        })}
      </div>

      {cardNode && cardSummary && (
        <div
          id={cardId}
          role="tooltip"
          className="pointer-events-none absolute z-20 flex flex-col gap-[6px] rounded-md border border-(--border-default) bg-(--surface-card) p-3 shadow-(--shadow-lg)"
          style={{ left: cardLeft, top: cardTop, width: CARD_WIDTH }}
        >
          <span className="font-sans text-[13px] font-semibold leading-[1.35] break-words text-(--text-primary)">
            {cardSummary.label}
          </span>
          <AgentFacts summary={cardSummary} />
        </div>
      )}

      {cardLink && (
        <div
          role="tooltip"
          className="pointer-events-none absolute z-20 max-w-[320px] -translate-x-1/2 -translate-y-[calc(100%+10px)] rounded-sm border border-(--border-default) bg-(--surface-card) px-2 py-1 font-sans text-[11.5px] font-normal leading-[1.4] text-(--text-primary) shadow-(--shadow-md)"
          style={{ left: view.x + cardLink.midX * view.k, top: view.y + cardLink.midY * view.k }}
        >
          {t(cardLink.mutual ? 'linkMutual' : 'linkOneWay', {
            from: summaries.get(cardLink.fromAgentId)?.label ?? '',
            to: summaries.get(cardLink.toAgentId)?.label ?? ''
          })}
        </div>
      )}

      <div
        data-canvas-control
        className={
          compact
            ? 'absolute top-3 left-3 z-10 flex cursor-default gap-[6px]'
            : 'absolute bottom-3 left-3 z-10 flex cursor-default gap-1'
        }
      >
        {[
          { icon: 'minus', label: t('zoomOut'), run: () => zoomBy(1 / ZOOM_STEP) },
          { icon: 'plus', label: t('zoomIn'), run: () => zoomBy(ZOOM_STEP) },
          {
            icon: 'scan',
            label: t('fitView'),
            run: () => {
              userMoved.current = false
              focusZoomed.current = false
              fit(true)
            }
          },
          {
            icon: expanded ? 'minimize-2' : 'maximize-2',
            label: expanded ? t('exitFullscreen') : t('enterFullscreen'),
            run: onToggleExpanded
          }
        ].map((control) => (
          <button
            key={control.icon}
            type="button"
            className={compact ? 'iconbtn h-10 w-10 shadow-(--shadow-xs)' : 'iconbtn shadow-(--shadow-xs)'}
            title={control.label}
            aria-label={control.label}
            onClick={control.run}
          >
            <Icon name={control.icon} size={compact ? 17 : 15} />
          </button>
        ))}
      </div>
    </div>
  )
}
