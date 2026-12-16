import type { ChatActorVerdict } from './chat-actions.js'

/** How long an allowed verdict is reused: the control plane's own linked-identity lease. */
export const CHAT_ACTOR_ALLOW_TTL_MS = 120_000

/** How long a refusal is reused, so a link or a promotion takes effect soon. */
export const CHAT_ACTOR_DENY_TTL_MS = 30_000

/** Expired verdicts are dropped once this many are held. */
const SWEEP_AT = 512

/** The control plane's answer for one chat member: an editor's linked identity, whether they have access in either role, and when refused whether they are linked at all. */
export type ChatActorAnswer = { allowed: boolean; linked?: boolean; access?: boolean }

export interface ChatActorDeps {
  /** Ask the control plane; undefined when it cannot be asked (offline, or one without `chat-actor-v1`). */
  ask(agentId: string, integrationId: string, userId: string): Promise<ChatActorAnswer | undefined>
  now(): number
}

/** Which verdict a caller needs: an Agent editor's, or anyone's with access to the agent in either role (resource-visibility.md §14.12). */
export type ChatActorLevel = 'editor' | 'access'

type Held = { verdict: ChatActorVerdict; expiresAt: number }

/** Whether a chat member is one of the agent's editors, or has access to it at all, from one control-plane answer cached briefly; fails closed. */
export class ChatActors {
  private readonly verdicts = new Map<string, Record<ChatActorLevel, Held>>()

  constructor(private readonly deps: ChatActorDeps) {}

  /** The editor verdict: what approvals, settings and other actions on the agent read. */
  async judge(agentId: string, integrationId: string, userId: string): Promise<ChatActorVerdict> {
    return await this.verdict('editor', agentId, integrationId, userId)
  }

  /** The access verdict, either role: what talking to an agent that answers only people with access reads; an answer without `access` counts as editors only. */
  async judgeAccess(agentId: string, integrationId: string, userId: string): Promise<ChatActorVerdict> {
    return await this.verdict('access', agentId, integrationId, userId)
  }

  private async verdict(
    level: ChatActorLevel,
    agentId: string,
    integrationId: string,
    userId: string
  ): Promise<ChatActorVerdict> {
    const key = `${agentId}\x00${integrationId}\x00${userId}`
    const cached = this.verdicts.get(key)?.[level]
    if (cached && cached.expiresAt > this.deps.now()) return cached.verdict
    let answer: ChatActorAnswer | undefined
    try {
      answer = await this.deps.ask(agentId, integrationId, userId)
    } catch {
      answer = undefined
    }
    // An unanswered question is refused and asked again next time.
    if (!answer) return 'unavailable'
    const refused: ChatActorVerdict = answer.linked === false ? 'unlinked' : 'not-editor'
    const now = this.deps.now()
    const held = (verdict: ChatActorVerdict): Held => ({
      verdict,
      expiresAt: now + (verdict === 'allowed' ? CHAT_ACTOR_ALLOW_TTL_MS : CHAT_ACTOR_DENY_TTL_MS)
    })
    const entry = {
      editor: held(answer.allowed ? 'allowed' : refused),
      access: held(answer.allowed || answer.access === true ? 'allowed' : refused)
    }
    if (this.verdicts.size >= SWEEP_AT) this.sweep()
    this.verdicts.set(key, entry)
    return entry[level].verdict
  }

  private sweep(): void {
    const now = this.deps.now()
    for (const [key, entry] of this.verdicts)
      if (entry.editor.expiresAt <= now && entry.access.expiresAt <= now) this.verdicts.delete(key)
  }

  /** Drop an agent's verdicts once its spec or integrations change. */
  forgetAgent(agentId: string): void {
    for (const key of this.verdicts.keys()) if (key.startsWith(`${agentId}\x00`)) this.verdicts.delete(key)
  }
}
