// Person remarks ride each integration's envelope; a connection's `getUserProfile` answers with them, so every core reader of a name gets the remark.
import type { PersonRemark } from '@agentconnect.md/protocol'
import type { Integration } from '../agents/agent-schema.js'
import type { PlatformConnection, PlatformUserProfile } from './contract.js'
import { integrationCore } from './integration-config.js'

/** Who a remark is looked up for: the connection and the person's id on it. */
export type RemarkOf = (conn: PlatformConnection, personId: string) => string | undefined

const byId = new WeakMap<readonly PersonRemark[], Map<string, string>>()

function remarkMap(list: readonly PersonRemark[]): Map<string, string> {
  let map = byId.get(list)
  if (!map) {
    map = new Map(list.map((remark) => [remark.id, remark.name]))
    byId.set(list, map)
  }
  return map
}

/** The remark every one of a connection's integrations carries for `personId`; a connection serving several organizations shows none they do not share. */
export function remarkAmong(integrations: readonly (Integration | undefined)[], personId: string): string | undefined {
  let found: string | undefined
  for (const integration of integrations) {
    const name = integration ? remarkMap(integrationCore(integration).personRemarks).get(personId) : undefined
    if (name === undefined || (found !== undefined && found !== name)) return undefined
    found = name
  }
  return found
}

/** Person ids whose remark differs between two lists, each with the remark it had before (undefined when it had none). */
export function changedRemarks(
  before: readonly PersonRemark[],
  after: readonly PersonRemark[]
): Map<string, string | undefined> {
  const was = remarkMap(before)
  const now = remarkMap(after)
  const changed = new Map<string, string | undefined>()
  for (const [id, name] of was) if (now.get(id) !== name) changed.set(id, name)
  for (const [id, name] of now) if (was.get(id) !== name) changed.set(id, was.get(id))
  return changed
}

const platformProfiles = new WeakMap<object, PlatformConnection['getUserProfile']>()
const remarkReaders = new WeakMap<object, (personId: string) => string | undefined>()

/** Make a connection's `getUserProfile` answer with the remark where one is set; once per connection, keeping its identity. */
export function overlayPersonRemarks(conn: PlatformConnection, remarkOf: RemarkOf): void {
  // A connection with no profile read has no name to replace.
  if (typeof conn.getUserProfile !== 'function' || platformProfiles.has(conn)) return
  const platform = conn.getUserProfile.bind(conn)
  platformProfiles.set(conn, platform)
  remarkReaders.set(conn, (personId) => remarkOf(conn, personId))
  conn.getUserProfile = async (user: string): Promise<PlatformUserProfile> => {
    const remark = remarkOf(conn, user)
    if (!remark) return await platform(user)
    // A remark names the person whatever the platform answers, so a failed lookup still reads as it.
    const profile = await platform(user).catch((): PlatformUserProfile => ({ id: user }))
    return profile.isBot ? profile : { ...profile, name: remark, realName: remark, remarked: true }
  }
}

/** A person's profile as the platform gives it, past any remark; for the console, which shows both. */
export function platformUserProfile(
  conn: Pick<PlatformConnection, 'getUserProfile'>,
  user: string
): Promise<PlatformUserProfile> {
  return (platformProfiles.get(conn) ?? conn.getUserProfile.bind(conn))(user)
}

/** The remark a connection answers for a person, which wins over a name a read carries inline. */
export function remarkOn(conn: object, personId: string): string | undefined {
  return remarkReaders.get(conn)?.(personId)
}
