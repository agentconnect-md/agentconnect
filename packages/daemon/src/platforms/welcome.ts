// Core's first-run welcome for a bot added to a conversation (§7.4 `botAdds`): what it does, how to use it here, whether it is enabled here, and where to go next.
import type { Integration } from '../agents/agent-schema.js'
import type { LoadedAgent } from '../agents/load-agents.js'
import { conversationAdmitted, integrationRouting } from '../router/routing-rule.js'
import type { Welcome } from './contract.js'

/** The public guide a welcome and a help reply point to. */
export const CHAT_PLATFORMS_GUIDE_URL = 'https://www.agentconnect.md/docs/connect-automate/chat-platforms'
/** Where a person without console access reaches us. */
export const SUPPORT_EMAIL = 'contact@agentconnect.md'

/** The welcome for one install; it names no app, since no event tells the name a listing shows and a store requires the two to match. */
export function buildWelcome(opts: { isDm: boolean; enabled: boolean; consoleUrl: string }): Welcome {
  const where = opts.isDm ? 'chat' : 'conversation'
  return {
    title: 'Hi! I’m an AI agent powered by AgentConnect',
    lines: [
      'Give me a task and I work on it with the tools and access your organization connected.',
      opts.isDm
        ? 'Send me a task here. In a channel or group chat I’m in, @mention me and I answer in that thread.'
        : '@mention me with a task and I answer in that thread. Message me directly for work that is just yours.',
      ...(opts.enabled
        ? []
        : [
            `I’m not enabled in this ${where} yet. An admin of your AgentConnect organization turns me on here in the AgentConnect console.`
          ]),
      'Send help to see what I can do and the commands I understand.'
    ],
    links: [
      { title: 'Open AgentConnect', url: opts.consoleUrl },
      { title: 'Guide', url: CHAT_PLATFORMS_GUIDE_URL },
      { title: 'Contact us', url: `mailto:${SUPPORT_EMAIL}` }
    ]
  }
}

/** The short welcome an empty direct chat gets when a member opens it (product-conventions.md, Direct messages). */
export const DM_WELCOME_TEXT =
  "Hi! I'm your AgentConnect agent. Send me a task here, or invite me to a channel and @mention me to get started.\n\nI can help with research, code, and documents. For setup and support, open Help in your AgentConnect console."

/** Whether a member opening this direct chat may be welcomed: the built-in preset, active, not paused, and the chat On. */
export function dmWelcomeAllowed(
  agent: Pick<LoadedAgent, 'builtin' | 'status' | 'pause'>,
  integration: Integration,
  channel: string
): boolean {
  return (
    agent.builtin === true &&
    agent.status === 'active' &&
    agent.pause !== true &&
    conversationAdmitted(integrationRouting(integration), channel)
  )
}

/** The direct-chat welcome for a member opening a bot's chat: due only when one agent serves the bot, may welcome, and the chat is empty. */
export async function firstVisitWelcome(opts: {
  agents: readonly LoadedAgent[]
  platform: string
  channel: string
  integrationIds: readonly string[]
  /** Whether this chat already holds anything of the agent's: a message, a welcome, or a session. */
  hasHistory(agentId: string, integrationId: string): Promise<boolean>
}): Promise<{ agentId: string; integrationId: string; text: string } | undefined> {
  const bindings = opts.agents.flatMap((agent) =>
    agent.integrations
      .filter((int) => int.platform === opts.platform && opts.integrationIds.includes(int.id))
      .map((int) => ({ agent, int }))
  )
  if (bindings.length !== 1) return undefined
  const { agent, int } = bindings[0]!
  if (!dmWelcomeAllowed(agent, int, opts.channel)) return undefined
  if (await opts.hasHistory(agent.id, int.id)) return undefined
  return { agentId: agent.id, integrationId: int.id, text: DM_WELCOME_TEXT }
}
