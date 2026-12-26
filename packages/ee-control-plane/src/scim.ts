import { directoryCommands, type ExtensionPrisma as Db } from '@agentconnect.md/control-plane/extension-api'
import { z } from 'zod'
import { conflict, DirectoryError, email, external, missing, provision, type Scope } from './directory.js'

export const base = '/v1/scim/v2'
export const messages = 'urn:ietf:params:scim:api:messages:2.0:'
const core = 'urn:ietf:params:scim:schemas:core:2.0:'
const text = z.string().trim().max(256)
const user = z.object({
  userName: email,
  active: z.union([z.boolean(), z.stringbool({ truthy: ['true'], falsy: ['false'] })]).optional(),
  externalId: external.optional(),
  displayName: text.optional(),
  name: z.object({ givenName: text.optional(), familyName: text.optional() }).optional()
})
const members = z.array(z.object({ value: z.string().min(1).max(128) })).max(10000)
const group = z.object({ displayName: text.min(1), externalId: external.optional(), members: members.optional() })
const patch = z.object({
  Operations: z
    .array(
      z.object({
        op: z
          .string()
          .toLowerCase()
          .pipe(z.enum(['add', 'remove', 'replace'])),
        path: z.string().optional(),
        value: z.unknown().optional()
      })
    )
    .min(1)
    .max(100)
})
const pagination = z.object({
  startIndex: z.coerce
    .number()
    .int()
    .min(0)
    .max(2147483647)
    .default(1)
    .transform((n) => Math.max(n, 1)),
  count: z.coerce
    .number()
    .int()
    .min(0)
    .default(100)
    .transform((n) => Math.min(n, 200)),
  filter: z.string().max(1024).optional(),
  excludedAttributes: z.string().optional()
})
type Kind = 'Users' | 'Groups'
export type Request = { kind: Kind; method: string; id?: string; body: unknown; query: unknown }
const badPath = () => new DirectoryError(400, 'Unsupported attribute path.', 'invalidPath')
const immutable = () => new DirectoryError(400, 'The account binding cannot be changed.', 'mutability')

function filter(kind: Kind, input?: string) {
  if (input === undefined) return {}
  const match = /^\s*(userName|externalId|displayName|id)\s+eq\s+("(?:[^"\\]|\\.)*")\s*$/i.exec(input)
  if (match) {
    let value: string
    try {
      value = JSON.parse(match[2]!)
    } catch {
      throw new DirectoryError(400, 'Invalid quoted value.', 'invalidFilter')
    }
    switch (match[1]!.toLowerCase()) {
      case 'externalid':
        return { externalId: value }
      case 'id':
        return kind === 'Users'
          ? { membershipId: value }
          : { id: z.uuid().safeParse(value).success ? value : '00000000-0000-0000-0000-000000000000' }
      case 'username':
        if (kind === 'Users') return { userName: value.toLowerCase() }
        break
      case 'displayname':
        return kind === 'Groups' ? { nameKey: value.toLowerCase() } : { displayName: value }
    }
  }
  throw new DirectoryError(400, 'Unsupported equality filter.', 'invalidFilter')
}

function resource(resourceType: string, id: string) {
  return { schemas: [core + resourceType], id, meta: { resourceType, location: base + '/' + resourceType + 's/' + id } }
}
const profileInclude = {
  membership: { select: { directoryExternalId: true, suspendedAt: true } },
  groups: { include: { group: { select: { displayName: true } } } }
} as const
type Profile = Db.DirectoryProfileGetPayload<{ include: typeof profileInclude }>
function asUser(row: Profile) {
  return {
    ...resource('User', row.membershipId),
    userName: row.userName,
    externalId: row.externalId ?? undefined,
    displayName: row.displayName ?? undefined,
    name: { givenName: row.givenName ?? undefined, familyName: row.familyName ?? undefined },
    emails: [{ value: row.userName, primary: true, type: 'work' }],
    active: row.membership.suspendedAt === null,
    groups: row.groups.map((link) => ({ value: link.groupId, display: link.group.displayName, type: 'direct' }))
  }
}
type Group = Db.DirectoryGroupGetPayload<{ include: { members: true } }>
function asGroup(row: Group, omit = false) {
  return {
    ...resource('Group', row.id),
    displayName: row.displayName,
    externalId: row.externalId ?? undefined,
    members: omit ? undefined : row.members.map((m) => ({ value: m.membershipId }))
  }
}

async function list({ tx, connectionId }: Scope, { kind, query }: Request) {
  const { startIndex, count, filter: expr, excludedAttributes } = pagination.parse(query)
  const where = { connectionId, ...filter(kind, expr) }
  const page = { skip: startIndex - 1, take: count }
  const response = (totalResults: number, Resources: unknown[]) => ({
    schemas: [messages + 'ListResponse'],
    totalResults,
    startIndex,
    itemsPerPage: Resources.length,
    Resources
  })
  if (kind === 'Users') {
    const visible = { ...where, deletedAt: null }
    const total = await tx.directoryProfile.count({ where: visible })
    const rows = count
      ? await tx.directoryProfile.findMany({
          where: visible,
          include: profileInclude,
          orderBy: { membershipId: 'asc' },
          ...page
        })
      : []
    return response(total, rows.map(asUser))
  }
  const total = await tx.directoryGroup.count({ where })
  const omit = excludedAttributes?.toLowerCase().split(',').includes('members')
  const rows = count
    ? await tx.directoryGroup.findMany({ where, include: { members: !omit }, orderBy: { id: 'asc' }, ...page })
    : []
  return response(
    total,
    rows.map((r) => asGroup(r, omit))
  )
}

const supported = /^\s*(id|active|userName|displayName|externalId|urn:ietf:params:scim:schemas:core:)\b/i
const coreUser = /^\s*urn:ietf:params:scim:schemas:core:2\.0:User:(?=\w)/i
// Apply the whole patch to a copy before committing any changes.
function applyPatch(kind: Kind, current: Record<string, unknown>, body: unknown) {
  const next = { ...current }
  for (const { op, path, value } of patch.parse(body).Operations) {
    if (!path && op === 'remove') throw badPath()
    const entries = path ? [[path, value] as const] : Object.entries(z.record(z.string(), z.unknown()).parse(value))
    if (!entries.length) throw badPath()
    for (const [field, v] of entries) {
      const key = field.toLowerCase()
      // A replacement can echo immutable attributes, but cannot change the binding.
      if (!path && key === 'id') {
        if (v !== current.id) throw immutable()
        continue
      }
      if (kind === 'Groups') {
        const member = /^members\[\s*value\s+eq\s+"([^"]+)"\s*\]$/i.exec(field)
        if (member || key === 'members') {
          if (member && op !== 'remove') throw badPath()
          const ids = new Set(members.parse(next.members).map((m) => m.value))
          if (member) ids.delete(member[1]!)
          else if (op === 'remove' && v === undefined) ids.clear()
          else {
            if (op === 'replace') ids.clear()
            for (const m of members.parse(v))
              if (op === 'remove') ids.delete(m.value)
              else ids.add(m.value)
          }
          next.members = [...ids].map((value) => ({ value }))
          continue
        }
      }
      const attribute = (
        kind === 'Users'
          ? ['active', 'userName', 'displayName', 'externalId', 'name', 'name.givenName', 'name.familyName']
          : ['displayName', 'externalId']
      ).find((a) => a.toLowerCase() === key)
      // Attributes we do not store must never block a suspension. A malformed path to a supported one still fails.
      if (kind === 'Users' && !attribute && !supported.test(field.replace(coreUser, ''))) continue
      if (!attribute || (v === undefined && op !== 'remove')) throw badPath()
      const replacement = op === 'remove' ? undefined : v
      if (attribute.startsWith('name.')) next.name = { ...(next.name as object), [attribute.slice(5)]: replacement }
      else if (attribute === 'active' && op === 'remove') throw badPath()
      else next[attribute] = replacement
    }
  }
  return next
}

async function users(scope: Scope, { method, id, body }: Request) {
  const { tx, connectionId, orgId } = scope
  const db = tx.directoryProfile
  let row = id
    ? await db.findFirst({ where: { connectionId, membershipId: id, deletedAt: null }, include: profileInclude })
    : null
  if (id && !row) throw missing()
  if (row && method === 'GET') return asUser(row)
  const deleting = method === 'DELETE'
  const data = deleting
    ? { ...asUser(row!), active: false }
    : user.parse(row && method === 'PATCH' ? applyPatch('Users', asUser(row), body) : body)
  if (!row) {
    row = await db.findUnique({
      where: { connectionId_userName: { connectionId, userName: data.userName } },
      include: profileInclude
    })
    if (row) {
      if (row.externalId !== (data.externalId ?? null) || (row.deletedAt && !row.externalId)) throw conflict()
      if (!row.deletedAt) return asUser(row)
    } else {
      const profile = await provision(scope, data.userName, data.externalId, data.displayName)
      row = await db.findUniqueOrThrow({ where: { membershipId: profile.membershipId }, include: profileInclude })
    }
  }
  if (
    data.userName !== row.userName ||
    (row.externalId !== null && data.externalId !== undefined && data.externalId !== row.externalId)
  )
    throw immutable()
  if (data.active !== undefined || row.deletedAt) {
    const repo = await directoryCommands(tx)
    const result = await repo.setSuspended(
      orgId,
      connectionId,
      row.membership.directoryExternalId!,
      data.active === false
    )
    if (result.outcome === 'held') throw new DirectoryError(409, 'An administrator has suspended this membership.')
    if (!('member' in result)) throw missing()
  }
  const where = { membershipId: row.membershipId }
  if (deleting) await tx.directoryGroupMember.deleteMany({ where })
  const saved = await db.update({
    where,
    data: {
      externalId: data.externalId,
      displayName: data.displayName ?? null,
      givenName: data.name?.givenName ?? null,
      familyName: data.name?.familyName ?? null,
      deletedAt: deleting ? new Date() : null
    },
    include: profileInclude
  })
  if (!deleting) return asUser(saved)
}

async function groups({ tx, connectionId }: Scope, { method, id, body }: Request) {
  const db = tx.directoryGroup
  if (id && !z.uuid().safeParse(id).success) throw missing()
  const current = id ? await db.findFirst({ where: { id, connectionId }, include: { members: true } }) : null
  if (id && !current) throw missing()
  if (current && method === 'GET') return asGroup(current)
  if (current && method === 'DELETE') {
    await db.delete({ where: { id: current.id } })
    return
  }
  const {
    displayName,
    externalId,
    members: input
  } = group.parse(current && method === 'PATCH' ? applyPatch('Groups', asGroup(current), body) : body)
  if (current?.externalId && externalId !== undefined && current.externalId !== externalId) throw immutable()
  const ids = [...new Set(input?.map((m) => m.value))]
  if (
    ids.length &&
    (await tx.directoryProfile.count({ where: { connectionId, deletedAt: null, membershipId: { in: ids } } })) !==
      ids.length
  )
    throw new DirectoryError(400, 'Unknown directory member.', 'invalidValue')
  const data = { displayName, nameKey: displayName.toLowerCase(), externalId }
  const saved = current
    ? await db.update({ where: { id: current.id }, data })
    : await db.create({ data: { ...data, connectionId } })
  const groupId = saved.id
  await tx.directoryGroupMember.deleteMany({ where: { groupId, membershipId: { notIn: ids } } })
  if (ids.length)
    await tx.directoryGroupMember.createMany({
      data: ids.map((membershipId) => ({ groupId, membershipId })),
      skipDuplicates: true
    })
  return asGroup(await db.findUniqueOrThrow({ where: { id: groupId }, include: { members: true } }))
}

export function sync(scope: Scope, request: Request) {
  if (request.method === 'GET' && !request.id) return list(scope, request)
  return request.kind === 'Users' ? users(scope, request) : groups(scope, request)
}

const serviceProviderConfig = {
  schemas: [core + 'ServiceProviderConfig'],
  patch: { supported: true },
  filter: { supported: true, maxResults: 200 },
  bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
  changePassword: { supported: false },
  sort: { supported: false },
  etag: { supported: false },
  authenticationSchemes: [
    { type: 'oauthbearertoken', name: 'Bearer token', description: 'Organization directory token.' }
  ]
}

function attribute(name: string, type = 'string', required = false, multiValued = false, subAttributes?: unknown[]) {
  return {
    name,
    type,
    required,
    multiValued,
    subAttributes,
    caseExact: false,
    mutability: name === 'userName' ? 'immutable' : 'readWrite',
    returned: 'default',
    uniqueness: name === 'userName' ? 'server' : 'none'
  }
}
const definitions = [
  {
    name: 'User',
    attributes: [
      attribute('userName', 'string', true),
      attribute('active', 'boolean'),
      attribute('displayName'),
      attribute('name', 'complex', false, false, [attribute('givenName'), attribute('familyName')])
    ]
  },
  {
    name: 'Group',
    attributes: [
      attribute('displayName', 'string', true),
      attribute('members', 'complex', false, true, [attribute('value')])
    ]
  }
]
export function discovery(kind: 'ServiceProviderConfig' | 'Schemas' | 'ResourceTypes', id?: string) {
  if (kind === 'ServiceProviderConfig') return serviceProviderConfig
  const rows = definitions.map(({ name, attributes }) =>
    kind === 'Schemas'
      ? { ...resource('Schema', core + name), name, attributes }
      : { ...resource('ResourceType', name), name, endpoint: '/' + name + 's', schema: core + name }
  )
  if (!id)
    return {
      schemas: [messages + 'ListResponse'],
      totalResults: rows.length,
      startIndex: 1,
      itemsPerPage: rows.length,
      Resources: rows
    }
  const row = rows.find((row) => row.id === id)
  if (!row) throw missing()
  return row
}
