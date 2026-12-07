// Which organization knowledge an agent reads under its own scope (organization-knowledge.md §17).
import type { AgentKnowledgeScope, KnowledgeReader } from '../persistence/ports.js'

/** The entries an agent narrowed itself to, or undefined when it reads every entry it may; assistant mode reads every one. */
export function chosenKnowledgeEntryIds(agent: {
  knowledgeScope: AgentKnowledgeScope
  knowledgeEntryIds: readonly string[]
  assistantMode?: { enabled?: boolean } | null
}): readonly string[] | undefined {
  return agent.knowledgeScope === 'selected' && agent.assistantMode?.enabled !== true
    ? agent.knowledgeEntryIds
    : undefined
}

/** A `selected` entry reaches the agents it names; an `all` one every agent, unless the agent narrowed itself and left it out. */
export function readerReads(
  entry: { id: string; visibility: 'all' | 'selected'; readers: readonly string[] },
  reader: Pick<KnowledgeReader, 'agentId' | 'entryIds'>
): boolean {
  if (entry.visibility === 'selected') return entry.readers.includes(reader.agentId)
  return reader.entryIds === undefined || reader.entryIds.includes(entry.id)
}
