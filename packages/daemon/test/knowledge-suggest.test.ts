// suggestKnowledge without the Handbook's write side (organization-handbook.md §8): never offered, never answered with a success.
import { describe, expect, it, vi } from 'vitest'
import { checkTools } from '../src/assistant/follow-up-checks.js'
import { researchTools } from '../src/assistant/research.js'
import { executeTool, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import { HANDBOOK_SUGGEST_KNOWLEDGE_TOOL, KNOWLEDGE_TOOLS, toolsForIntegrations } from '../src/mcp/tools.js'

const ctx = { agentId: 'bot-a', thread: 'T1', tools: [] } as unknown as SessionContext
const FACT = { text: 'Releases are cut on Tuesdays.', topic: 'release-train' }

describe('suggestKnowledge', () => {
  it('is offered only where the session reads and writes the Handbook', () => {
    const offered = (opts: Parameters<typeof toolsForIntegrations>[1]) =>
      toolsForIntegrations([], opts).filter((tool) => tool.name === 'suggestKnowledge')
    expect(offered({ organizationKnowledge: true })).toEqual([])
    expect(offered({ organizationKnowledge: true, handbook: true })).toEqual([])
    expect(offered({ organizationKnowledge: true, handbookWrite: true })).toEqual([])
    expect(offered({ handbook: true, handbookWrite: true })).toEqual([])
    expect(offered({ organizationKnowledge: true, handbook: true, handbookWrite: true })).toEqual([
      HANDBOOK_SUGGEST_KNOWLEDGE_TOOL
    ])
  })

  it.each<[string, Record<string, unknown>]>([
    ['a fact', FACT],
    ['the arguments of the entry form it had', { title: 'Releases', content: 'Cut on Tuesdays.' }],
    ['nothing', {}]
  ])('called anyway with %s, it is an error and stages nothing', async (_, args) => {
    const state = vi.fn()
    for (const deps of [{}, { handbookStatement: { on: () => false, state } }])
      await expect(executeTool(ctx, 'suggestKnowledge', args, deps as unknown as OpsDeps)).rejects.toThrow(
        'suggesting organization knowledge is not available in this session'
      )
    expect(state).not.toHaveBeenCalled()
  })

  it('is never in the tool set of a check or of research, which only read', () => {
    const offered = [...KNOWLEDGE_TOOLS, HANDBOOK_SUGGEST_KNOWLEDGE_TOOL]
    expect(checkTools(offered).map((tool) => tool.name)).not.toContain('suggestKnowledge')
    expect(researchTools(offered).map((tool) => tool.name)).not.toContain('suggestKnowledge')
  })
})
