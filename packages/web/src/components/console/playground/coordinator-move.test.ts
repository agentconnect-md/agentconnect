import { expect, it, vi } from 'vitest'
import { openCoordinatorConversation } from '@/lib/api'
import type { Agent } from '@/lib/data'
import { openAgentPlayground } from './coordinator'

vi.mock('@/lib/api', () => ({ openCoordinatorConversation: vi.fn(), prewarmAgent: vi.fn() }))

it('a moved coordinator must not silently become an ordinary playground', async () => {
  const agent = { id: 'agent-example' } as Agent
  vi.mocked(openCoordinatorConversation).mockRejectedValueOnce(new Error('the agent moved since this conversation ran'))
  const open = vi.fn(() => 'pg_agent-example_new')
  await expect(
    openAgentPlayground({ agent, orgId: 'org-example', coordinator: true, prewarm: false, openPlayground: open })
  ).rejects.toThrow('the agent moved')
  expect(open).not.toHaveBeenCalled()
})
