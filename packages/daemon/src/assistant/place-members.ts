// Who is asking on a turn, and the live lookups behind the read rule (assistant-mode.md §5.5): a short cache over the platform and the Control Plane.
import type { ChatCallerRole, ReadAccessAsker } from '@agentconnect.md/protocol'
import type { MessageGateway } from '../mcp/ops/context.js'
import type { NormalizedMessage } from '../messages/normalized.js'
import { tellsWorkspaceMembers } from '../platforms/read-ports.js'
import type { ConsoleVerdict, ReadAsker, ReadLookups, TurnAskers } from './place-access.js'

/** How long a member listing, a workspace standing, a console verdict or a linked identity is trusted before it is asked again. */
export const PLACE_MEMBERS_TTL_MS = 60_000
const MAX_ENTRIES = 512

export interface PlaceMembersHost {
  now(): number
  gatewayFor(
    integrationId: string
  ): Pick<MessageGateway, 'getChannelInfo' | 'listMemberIds' | 'isFullMember'> | undefined
  /** The console's session visibility for whoever is behind the asker, from the Control Plane; rejects when it cannot be asked. */
  readAccess?(
    agentId: string,
    asker: ReadAsker,
    sessionIds: readonly string[],
    ownerOnly: boolean
  ): Promise<ConsoleVerdict>
  /** The same `ownerOnly` verdict on many sessions in one ask; rejects when the Control Plane cannot answer that many. */
  readAccessOwned?(agentId: string, asker: ReadAsker, sessionIds: readonly string[]): Promise<ConsoleVerdict>
  /** The member id the console user behind the asker linked in that bot's workspace, null for none; rejects when the Control Plane cannot say. */
  linkedMember?(agentId: string, integrationId: string, asker: ReadAsker): Promise<string | null>
  /** Whether the console user behind the asker owns the agent's organization now; rejects when the Control Plane cannot say. */
  orgOwner?(agentId: string, asker: ReadAsker): Promise<boolean>
}

interface Entry<T> {
  at: number
  value: Promise<T>
}

export class PlaceMembers {
  private readonly members = new Map<string, Entry<ReadonlySet<string>>>()
  private readonly standing = new Map<string, Entry<boolean>>()
  private readonly verdicts = new Map<string, Entry<ConsoleVerdict>>()
  private readonly links = new Map<string, Entry<string | null>>()

  constructor(private readonly host: PlaceMembersHost) {}

  /** Whether `user` is a current member of `channel` on that bot; false whenever it cannot be confirmed. */
  async isMember(integrationId: string, channel: string, user: string): Promise<boolean> {
    const members = await this.cached(this.members, `${integrationId}\u001f${channel}`, async () => {
      const gw = this.host.gatewayFor(integrationId)
      if (!gw?.listMemberIds) throw new Error('no member listing on this connection')
      return new Set(await gw.listMemberIds(channel))
    }).catch(() => undefined)
    return members?.has(user) === true
  }

  /** Whether `user` is a full member of that bot's workspace; false whenever it cannot be confirmed. */
  async isFullMember(integrationId: string, user: string): Promise<boolean> {
    return await this.cached(this.standing, `${integrationId}\u001f${user}`, async () => {
      const gw = this.host.gatewayFor(integrationId)
      if (!gw?.isFullMember) throw new Error('no workspace standing on this connection')
      return await gw.isFullMember(user)
    }).catch(() => false)
  }

  /** Who the console says is behind the asker and which of these sessions they could see; rejects when it cannot be asked. */
  async consoleVerdict(
    agentId: string,
    asker: ReadAsker,
    sessionIds: readonly string[],
    ownerOnly = false
  ): Promise<ConsoleVerdict> {
    const ask = this.host.readAccess
    if (!ask) throw new Error('no console verdict on this daemon')
    const key = [agentId, askerKey(asker), String(ownerOnly), ...[...sessionIds].sort()].join('\u001f')
    return await this.cached(this.verdicts, key, () => ask(agentId, asker, sessionIds, ownerOnly))
  }

  /** Which of many sessions the console user behind the asker owns, in one ask; rejects when it cannot be asked. */
  async ownedVerdict(agentId: string, asker: ReadAsker, sessionIds: readonly string[]): Promise<ConsoleVerdict> {
    const ask = this.host.readAccessOwned
    if (!ask) throw new Error('no batched console verdict on this daemon')
    const key = ['owned', agentId, askerKey(asker), ...[...sessionIds].sort()].join('\u001f')
    return await this.cached(this.verdicts, key, () => ask(agentId, asker, sessionIds))
  }

  /** The member id the console user behind the asker linked in that bot's workspace, null for none; rejects when it cannot be asked. */
  async linkedMember(agentId: string, integrationId: string, asker: ReadAsker): Promise<string | null> {
    const ask = this.host.linkedMember
    if (!ask) throw new Error('no linked identity on this daemon')
    const key = [agentId, integrationId, askerKey(asker)].join('\u001f')
    return await this.cached(this.links, key, () => ask(agentId, integrationId, asker))
  }

  /** Whether the console user behind the asker owns the agent's organization, never cached, so a demotion holds from the next read; rejects when it cannot be asked. */
  async isOrgOwner(agentId: string, asker: ReadAsker): Promise<boolean> {
    const ask = this.host.orgOwner
    if (!ask) throw new Error('no organization role on this daemon')
    return await ask(agentId, asker)
  }

  /** The read rule's lookups for one agent. */
  lookupsFor(agentId: string): ReadLookups {
    return {
      member: (integrationId, channel, userId) => this.isMember(integrationId, channel, userId),
      fullMember: (integrationId, userId) => this.isFullMember(integrationId, userId),
      console: (asker, sessionIds, ownerOnly) => this.consoleVerdict(agentId, asker, sessionIds, ownerOnly),
      consoleOwned: (asker, sessionIds) => this.ownedVerdict(agentId, asker, sessionIds),
      linked: (integrationId, asker) => this.linkedMember(agentId, integrationId, asker),
      owner: (asker) => this.isOrgOwner(agentId, asker)
    }
  }

  /** One lookup per key within the TTL; a failed one is dropped so the next read asks again. */
  private cached<T>(map: Map<string, Entry<T>>, key: string, load: () => Promise<T>): Promise<T> {
    const now = this.host.now()
    const hit = map.get(key)
    if (hit && now - hit.at < PLACE_MEMBERS_TTL_MS) return hit.value
    const value = load()
    map.delete(key)
    map.set(key, { at: now, value })
    value.catch(() => {
      if (map.get(key)?.value === value) map.delete(key)
    })
    if (map.size > MAX_ENTRIES) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
    return value
  }
}

/** One message a turn answers, as far as the read rule needs it. */
export interface TurnMessage {
  msg: Pick<NormalizedMessage, 'source' | 'sender' | 'platform' | 'mentionedUsers'>
  /** The bot it arrived on. */
  integrationId?: string
  /** It came from the console: webchat, or a console continuation of a chat session. */
  console?: boolean
  /** Its console author's verified role in the conversation, which a settings change from chat is judged by. */
  callerRole?: ChatCallerRole
  /** The person a message no one typed runs for: a schedule's recorded console user. */
  person?: ReadAsker
}

/** The person behind one message, or null for one no person sent; headless says where a turn posts, never who sent it. */
export function askerOf(m: TurnMessage, bot: string | undefined): ReadAsker | null {
  const { msg } = m
  if (m.person) return m.person
  if (msg.source !== 'user' || msg.sender.isBot || !msg.sender.id) return null
  if (m.console) return { kind: 'console', userId: msg.sender.id }
  const integrationId = m.integrationId ?? bot
  return integrationId ? { kind: 'member', platform: msg.platform, integrationId, userId: msg.sender.id } : null
}

/** How the Control Plane is told who asks: a console user directly, or a chat member by the bot they spoke on. */
export function readAccessAsker(asker: ReadAsker): ReadAccessAsker {
  return asker.kind === 'console'
    ? { consoleUserId: asker.userId }
    : { integrationId: asker.integrationId, memberId: asker.userId }
}

export const askerKey = (a: ReadAsker): string =>
  a.kind === 'console' ? `console\u001f${a.userId}` : `${a.platform}\u001f${a.integrationId}\u001f${a.userId}`

/** Everyone a turn's messages speak for; in a sub-session, a message no person sent speaks for whoever opened it. */
export function turnAskers(messages: readonly TurnMessage[], bot: string | undefined, opener?: TurnAskers): TurnAskers {
  const people = new Map<string, ReadAsker>()
  let nobody = messages.length === 0
  for (const m of messages) {
    const asker = askerOf(m, bot)
    if (asker) people.set(askerKey(asker), asker)
    else if (!opener) nobody = true
    else {
      for (const p of opener.people) people.set(askerKey(p), p)
      nobody ||= opener.nobody
    }
  }
  return { people: [...people.values()], nobody: nobody || people.size === 0 }
}

/** The permission class a message asks in (assistant-mode.md §5.18 ③): a bot's full members share one, anyone else asks alone, as does a failed lookup. */
export async function askerClass(m: TurnMessage, bot: string | undefined, lookups: ReadLookups): Promise<string> {
  const asker = askerOf(m, bot)
  if (!asker) return 'nobody'
  if (asker.kind === 'member') {
    const workspace = `members\u001f${asker.platform}\u001f${asker.integrationId}`
    if (!tellsWorkspaceMembers(asker.platform)) return workspace
    if (await lookups.fullMember(asker.integrationId, asker.userId).catch(() => false)) return workspace
  }
  return `person\u001f${askerKey(asker)}`
}

/** An item's follower as a person: `user:<id>` a console user, `<platform>:<tenant>:<uid>` a chat member on the bot the item came through. */
export function askerOfFollower(
  identity: string,
  platform: string,
  integrationId: string | undefined
): ReadAsker | undefined {
  if (identity.startsWith('user:'))
    return identity.length > 5 ? { kind: 'console', userId: identity.slice(5) } : undefined
  const userId = identity.slice(identity.lastIndexOf(':') + 1)
  if (!integrationId || !identity.startsWith(`${platform}:`) || !userId) return undefined
  return { kind: 'member', platform, integrationId, userId }
}
