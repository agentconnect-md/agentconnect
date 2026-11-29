import { Icon } from '@/components/ui'

export interface AgentSummary {
  label: string
  statusDot: string
  statusLabel: string
  runtime: string
  model: string
  daemon: string
}

/** Status, runtime · model and daemon: the same facts the agents list shows, for the hover card and details. */
export function AgentFacts({ summary }: { summary: AgentSummary }) {
  // An unplaced agent has no runtime, model or daemon yet; a row of dashes would say nothing.
  const runtime = [summary.runtime, summary.model].filter((value) => value !== '—').join(' · ')
  return (
    <span className="flex min-w-0 flex-col gap-[3px]">
      <span className="flex items-center gap-[6px] font-sans text-[11.5px] font-normal leading-normal text-(--text-secondary)">
        <span className="h-[7px] w-[7px] flex-none rounded-full" style={{ background: summary.statusDot }} />
        {summary.statusLabel}
      </span>
      {runtime && (
        <span className="font-mono text-[11px] font-normal leading-[1.4] break-words text-(--text-tertiary)">
          {runtime}
        </span>
      )}
      {summary.daemon !== '—' && (
        <span className="flex items-center gap-[5px] font-mono text-[11px] font-normal leading-[1.4] text-(--text-tertiary)">
          <Icon name="server" size={11} className="flex-none" />
          <span className="min-w-0 break-words">{summary.daemon}</span>
        </span>
      )}
    </span>
  )
}
