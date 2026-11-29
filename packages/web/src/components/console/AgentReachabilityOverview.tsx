'use client'

import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import type { Agent, DaemonRow } from '@/lib/data'
import { agentLabel, effectiveAgentStatus, modelLabel, runtimeLabel, status } from '@/lib/data'
import { buildAgentReachabilityGraph, connectedAgentIds, reachabilityTrace } from '@/lib/agent-reachability'
import { useOrgs } from '@/lib/org-context'
import { AgentIconView, LoadingState } from '@/components/marks'
import type { AgentSummary } from '@/components/console/reachability/AgentFacts'
import { AgentSearch } from '@/components/console/reachability/AgentSearch'
import { layoutGraph } from '@/components/console/reachability/layout'
import { ReachabilityCanvas } from '@/components/console/reachability/ReachabilityCanvas'
import { ReachabilityInspector } from '@/components/console/reachability/ReachabilityInspector'

export interface AgentPlacementText {
  runtime: string
  model: string
  daemon: string
}

const UNCONNECTED_PREVIEW = 12
const UNCONNECTED_PREVIEW_COMPACT = 6

export function AgentReachabilityOverview({
  agents,
  daemons,
  loading,
  compact = false,
  describeAgent
}: {
  agents: Agent[]
  daemons: DaemonRow[]
  loading: boolean
  compact?: boolean
  describeAgent?: (agent: Agent) => AgentPlacementText
}) {
  const t = useTranslations('Agents.reachability')
  const tAgents = useTranslations('Agents')
  const { orgPath } = useOrgs()
  const [selectedAgentId, setSelectedAgentId] = useState('')
  const [showAllUnconnected, setShowAllUnconnected] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const graph = useMemo(() => buildAgentReachabilityGraph(agents), [agents])
  const layout = useMemo(() => layoutGraph(graph), [graph])
  const connected = useMemo(() => connectedAgentIds(graph), [graph])
  const agentById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents])
  const orderedAgents = useMemo(() => [...agents].sort((a, b) => agentLabel(a).localeCompare(agentLabel(b))), [agents])
  const connectedAgents = useMemo(
    () => orderedAgents.filter((agent) => connected.has(agent.id)),
    [connected, orderedAgents]
  )
  const unconnectedAgents = useMemo(
    () => orderedAgents.filter((agent) => !connected.has(agent.id)),
    [connected, orderedAgents]
  )

  const summaries = useMemo(() => {
    const statusLabels: Record<string, string> = {
      online: tAgents('status.online'),
      offline: tAgents('status.offline'),
      paused: tAgents('status.paused'),
      upgrading: tAgents('status.upgrading'),
      restarting: tAgents('status.restarting')
    }
    return new Map(
      agents.map((agent): [string, AgentSummary] => {
        const owningDaemon = daemons.find((daemon) => daemon.daemonId === agent.daemon)
        const statusKey = effectiveAgentStatus(agent, owningDaemon)
        const placement = describeAgent?.(agent) ?? {
          runtime: runtimeLabel(agent.runtime),
          model: modelLabel(agent.model),
          daemon: owningDaemon?.name ?? agent.daemonName ?? '—'
        }
        return [
          agent.id,
          {
            ...placement,
            label: agentLabel(agent),
            statusDot: status(statusKey).dot,
            statusLabel: statusLabels[statusKey] ?? statusKey
          }
        ]
      })
    )
  }, [agents, daemons, describeAgent, tAgents])

  // A selection only means something for an agent that is still on the graph.
  useEffect(() => {
    if (selectedAgentId && !connected.has(selectedAgentId)) setSelectedAgentId('')
  }, [connected, selectedAgentId])

  const selectedAgent = selectedAgentId ? agentById.get(selectedAgentId) : undefined
  const selectedSummary = selectedAgentId ? summaries.get(selectedAgentId) : undefined
  const trace = useMemo(
    () => (selectedAgentId && connected.has(selectedAgentId) ? reachabilityTrace(graph, selectedAgentId, 'all') : null),
    [connected, graph, selectedAgentId]
  )

  if (loading && agents.length === 0) {
    return (
      <div className={compact ? 'mx-4' : ''}>
        <div className="card">
          <LoadingState />
        </div>
      </div>
    )
  }

  if (agents.length === 0) {
    return (
      <div className={compact ? 'mx-4' : ''}>
        <div className="card px-4 py-10 text-center">
          <div className="font-sans text-[14px] font-semibold leading-normal text-(--text-primary)">
            {t('noAgents')}
          </div>
          <div className="mt-1 font-sans text-[13px] font-normal leading-[1.5] text-(--text-tertiary)">
            {t('addAgentHint')}
          </div>
        </div>
      </div>
    )
  }

  const unconnectedPreview = compact ? UNCONNECTED_PREVIEW_COMPACT : UNCONNECTED_PREVIEW
  const shownUnconnected = showAllUnconnected ? unconnectedAgents : unconnectedAgents.slice(0, unconnectedPreview)

  return (
    <div className={compact ? 'mx-4 pb-6' : ''}>
      <div className="card overflow-hidden">
        <div className={expanded ? 'fixed inset-0 z-[100] flex flex-col bg-(--surface-card)' : 'relative'}>
          {connected.size > 0 && (
            <div
              className={
                expanded
                  ? 'flex flex-none items-center gap-3 border-b border-(--border-subtle) px-3 pt-[max(10px,env(safe-area-inset-top))] pb-[10px]'
                  : 'flex flex-none items-center gap-3 border-b border-(--border-subtle) px-3 py-[10px]'
              }
            >
              <AgentSearch agents={connectedAgents} onPick={setSelectedAgentId} />
              <span className="ml-auto flex-none font-mono text-[11px] font-normal leading-normal text-(--text-tertiary) max-desktop:hidden">
                {t('summary', { agents: connected.size, paths: graph.edges.length })}
              </span>
            </div>
          )}
          <div className={expanded ? 'relative min-h-0 flex-1' : 'relative'}>
            <ReachabilityCanvas
              graph={graph}
              layout={layout}
              agentById={agentById}
              summaries={summaries}
              selectedAgentId={selectedAgentId}
              trace={trace}
              inspector={!selectedAgent ? 'none' : compact ? 'sheet' : 'side'}
              compact={compact}
              expanded={expanded}
              onToggleExpanded={() => setExpanded((current) => !current)}
              onSelect={setSelectedAgentId}
            />
            {selectedAgent && selectedSummary && (
              <ReachabilityInspector
                agent={selectedAgent}
                summary={selectedSummary}
                graph={graph}
                agentById={agentById}
                summaries={summaries}
                href={orgPath(`/agents/${selectedAgent.id}`)}
                compact={compact}
                onSelect={setSelectedAgentId}
                onClose={() => setSelectedAgentId('')}
              />
            )}
          </div>
        </div>

        {unconnectedAgents.length > 0 && (
          <div className="flex flex-col gap-[10px] border-t border-(--border-subtle) px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <div className="font-sans text-[12px] font-semibold leading-normal text-(--text-secondary)">
                {t('unconnectedTitle', { count: unconnectedAgents.length })}
              </div>
              {unconnectedAgents.length > unconnectedPreview && (
                <button
                  type="button"
                  className="lnk text-[12px] font-medium text-(--text-secondary)"
                  aria-expanded={showAllUnconnected}
                  onClick={() => setShowAllUnconnected((current) => !current)}
                >
                  {showAllUnconnected ? t('showFewer') : t('showAll')}
                </button>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              {shownUnconnected.map((agent) => (
                <Link
                  key={agent.id}
                  href={orgPath(`/agents/${agent.id}`)}
                  data-unconnected-agent={agent.id}
                  className="chip flex max-w-[220px] items-center gap-[7px] py-1 pr-[10px] pl-1 text-(--text-primary) no-underline"
                >
                  <span className="flex h-5 w-5 flex-none items-center justify-center overflow-hidden rounded-full [&>svg]:h-full [&>svg]:w-full">
                    <AgentIconView icon={agent.icon} runtime={agent.runtime} size={20} />
                  </span>
                  <span className="truncate">{agentLabel(agent)}</span>
                  <span
                    className="h-[7px] w-[7px] flex-none rounded-full"
                    style={{ background: summaries.get(agent.id)?.statusDot }}
                  />
                </Link>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
