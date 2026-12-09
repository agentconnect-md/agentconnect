// A list's Agent column as the Sessions list draws it: the agent's mark, then its name.
import { AgentIconView } from '@/components/marks'
import { Icon } from '@/components/ui'
import { agentLabel, type Agent } from '@/lib/data'

/** `agent` is the roster's entry; one no longer in the roster shows its recorded `name` beside a bot mark. */
export function AgentCell({
  agent,
  name,
  className = ''
}: {
  agent: Agent | undefined
  name: string
  className?: string
}) {
  return (
    <span className={`min-w-0 items-center gap-2 ${className}`} data-agent-cell="">
      <span className="av h-6 w-6 flex-none rounded-sm">
        {agent ? (
          <AgentIconView icon={agent.icon} runtime={agent.runtime} size={24} />
        ) : (
          <Icon name="bot" size={14} color="var(--text-tertiary)" />
        )}
      </span>
      <span className="mono truncate text-[12px] text-(--text-secondary)">{agent ? agentLabel(agent) : name}</span>
    </span>
  )
}
