'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import type { Agent } from '@/lib/data'
import type { AgentReachabilityGraph } from '@/lib/agent-reachability'
import { AgentIconView } from '@/components/marks'
import { Icon } from '@/components/ui'
import { AgentFacts, type AgentSummary } from './AgentFacts'

/** The selected agent and its direct call paths: a side panel on desktop, a bottom sheet on a phone. */
export function ReachabilityInspector({
  agent,
  summary,
  graph,
  agentById,
  summaries,
  href,
  compact,
  onSelect,
  onClose
}: {
  agent: Agent
  summary: AgentSummary
  graph: AgentReachabilityGraph
  agentById: ReadonlyMap<string, Agent>
  summaries: ReadonlyMap<string, AgentSummary>
  href: string
  compact: boolean
  onSelect: (agentId: string) => void
  onClose: () => void
}) {
  const t = useTranslations('Agents.reachability')
  const sections = [
    {
      title: t('canCallCount', { count: graph.outgoingByAgentId.get(agent.id)?.length ?? 0 }),
      agentIds: graph.outgoingByAgentId.get(agent.id) ?? [],
      empty: t('noDirectTargets')
    },
    {
      title: t('callableByCount', { count: graph.incomingByAgentId.get(agent.id)?.length ?? 0 }),
      agentIds: graph.incomingByAgentId.get(agent.id) ?? [],
      empty: t('noDirectCallers')
    }
  ]

  return (
    <aside
      aria-label={t('detailsFor', { agent: summary.label })}
      data-testid="reachability-inspector"
      className={
        compact
          ? 'absolute right-0 bottom-0 left-0 z-10 flex h-[min(56%,320px)] flex-col rounded-t-xl border-t border-(--border-default) bg-(--surface-card) pb-[env(safe-area-inset-bottom)] shadow-(--shadow-lg)'
          : 'absolute top-3 right-3 bottom-3 z-10 flex w-[288px] flex-col rounded-md border border-(--border-default) bg-(--surface-card) shadow-(--shadow-lg)'
      }
    >
      <header className="flex items-start gap-[10px] border-b border-(--border-subtle) p-3">
        <span className="relative flex h-9 w-9 flex-none items-center justify-center rounded-sm border border-(--border-subtle) bg-(--surface-sunken) [&>svg]:h-full [&>svg]:w-full">
          <AgentIconView icon={agent.icon} runtime={agent.runtime} size={36} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <Link href={href} className="lnk items-start text-left text-(--text-primary)">
            <span className="min-w-0 break-words">{summary.label}</span>
            <Icon name="arrow-up-right" size={13} className="mt-[2px] flex-none text-(--text-tertiary)" />
          </Link>
          <AgentFacts summary={summary} />
        </span>
        <button
          type="button"
          className={compact ? 'iconbtn h-9 w-9 flex-none' : 'iconbtn flex-none'}
          aria-label={t('closeDetails')}
          onClick={onClose}
        >
          <Icon name="x" size={16} />
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain px-1 pb-2">
        {sections.map((section) => (
          <section key={section.title}>
            <h4 className="fhdr m-0">{section.title}</h4>
            {section.agentIds.length === 0 ? (
              <p className="m-0 px-2 font-sans text-[12px] font-normal leading-[1.45] text-(--text-tertiary)">
                {section.empty}
              </p>
            ) : (
              <ul className="m-0 list-none p-0">
                {section.agentIds.map((agentId) => {
                  const peer = agentById.get(agentId)
                  const peerSummary = summaries.get(agentId)
                  if (!peer || !peerSummary) return null
                  return (
                    <li key={agentId}>
                      <button
                        type="button"
                        className={compact ? 'fopt min-h-10' : 'fopt'}
                        onClick={() => onSelect(agentId)}
                      >
                        <span className="flex h-5 w-5 flex-none items-center justify-center [&>svg]:h-full [&>svg]:w-full">
                          <AgentIconView icon={peer.icon} runtime={peer.runtime} size={20} />
                        </span>
                        <span className="min-w-0 flex-1 truncate">{peerSummary.label}</span>
                        <span
                          className="h-[7px] w-[7px] flex-none rounded-full"
                          style={{ background: peerSummary.statusDot }}
                        />
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        ))}
      </div>
    </aside>
  )
}
