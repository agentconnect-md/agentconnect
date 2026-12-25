import { AuditKind, type ControlPlaneExtensionContext } from '@agentconnect.md/control-plane/extension-api'
import { z } from 'zod'

type Db = Pick<ControlPlaneExtensionContext['prisma'], '$queryRaw'>
type Entry = {
  id: bigint
  writeTx: bigint
  orgId: string
  kind: AuditKind
  createdAt: Date
  actorUserId: string | null
  actorName: string | null
  ipAddress: string | null
  agentId: string | null
  daemonId: string | null
  sessionId: string | null
  frameType: string | null
  metadata: Record<string, string | boolean | number>
  changes: Record<string, { before: unknown; after: unknown }> | null
}

const sequence = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .pipe(z.coerce.bigint<string>().nonnegative().max(9223372036854775807n))
const kinds = Object.values(AuditKind)
const eventKind = z.enum(AuditKind)
const actorId = z.string().trim().min(1).max(128)
const kindList = z.union([eventKind.transform((kind) => [kind]), z.array(eventKind).min(1).max(kinds.length)])
export const auditFilter = z
  .strictObject({
    kind: kindList.optional(),
    excludeKind: kindList.optional(),
    q: z.string().trim().max(128).optional(),
    actor: z.union([actorId.transform((id) => [id]), z.array(actorId).min(1)]).optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    before: sequence.optional(),
    limit: z.coerce.number().int().min(1).max(250).default(50)
  })
  .refine(({ from, to }) => !from || !to || from <= to)

// Older writers store access transitions as individual metadata fields.
function changesFor({ kind, metadata: m, changes }: Entry) {
  if (changes) return changes
  if (kind === 'member_change' && m.previousRole !== undefined)
    return { role: { before: m.previousRole, after: m.role } }
  if (kind === 'agent_api_change' && typeof m.enabled === 'boolean')
    return { enabled: { before: !m.enabled, after: m.enabled } }
  if (kind !== 'agent_repo_change') return
  const result: NonNullable<Entry['changes']> = {}
  for (const [field, previous] of [
    ['access', 'previousAccess'],
    ['materialize', 'previousMaterialize']
  ] as const) {
    if (m[field] === undefined) continue
    if (m.action === 'granted') result[field] = { before: null, after: m[field] }
    else if (m.action === 'revoked') result[field] = { before: m[field], after: null }
    else if (m[previous] !== undefined && m[previous] !== m[field])
      result[field] = { before: m[previous], after: m[field] }
  }
  return Object.keys(result).length ? result : undefined
}

function toEvent(row: Entry) {
  const { id, createdAt, orgId, kind, actorUserId, actorName, agentId, daemonId, sessionId, frameType, metadata } = row
  return {
    id: id.toString(),
    createdAt: createdAt.toISOString(),
    orgId,
    kind,
    actorUserId,
    actorName,
    ipAddress: row.ipAddress,
    agentId,
    daemonId,
    sessionId: sessionId ?? (typeof metadata.sessionId === 'string' ? metadata.sessionId : null),
    frameType,
    metadata,
    changes: changesFor(row)
  }
}

// Resolve cursor times in PostgreSQL so equal millisecond timestamps keep their full ordering.
export async function auditPage(db: Db, orgId: string, filter: z.output<typeof auditFilter>) {
  const { kind, excludeKind, q, actor, from, to, before, limit } = filter
  const selected = excludeKind ? (kind ?? kinds).filter((k) => !excludeKind.includes(k)) : (kind ?? null)
  const start = from ? new Date(from) : null
  const end = to ? new Date(Date.parse(to) + 86400000) : null
  const rows = await db.$queryRaw<Entry[]>`
   SELECT e.* FROM org_audit_entry e
    WHERE e."orgId"=${orgId}
      AND (${selected}::text[] IS NULL OR e.kind=ANY(${selected}::text[]))
      AND (${actor ?? null}::text[] IS NULL OR e."actorUserId"=ANY(${actor ?? null}::text[]))
      AND (${start}::timestamptz IS NULL OR e."createdAt">=${start})
      AND (${end}::timestamptz IS NULL OR e."createdAt"<${end})
      AND (${before ?? null}::bigint IS NULL OR (e."createdAt",e.id)<(
        SELECT "createdAt",id FROM org_audit_entry WHERE "orgId"=${orgId} AND id=${before ?? null}::bigint))
      AND (${q || null}::text IS NULL OR strpos(lower(concat_ws(' ', e.kind, e.id, e."actorName",
        e."actorUserId", e."ipAddress", e."agentId", e."daemonId", e."sessionId", e."frameType", e.metadata, e.changes)),lower(${q ?? ''}))>0)
    ORDER BY e."createdAt" DESC, e.id DESC
    LIMIT ${limit + 1}`
  const items = rows.slice(0, limit).map(toEvent)
  return { items, next: rows.length > limit ? items.at(-1)!.id : null, kinds }
}

export const checkpoint = z.strictObject({ orgId: z.string().min(1), tx: sequence, id: sequence })
export type Position = z.output<typeof checkpoint>

// A lower event ID can commit later. Never advance beyond the oldest transaction still in flight.
export async function exportBatch(db: Db, after: Position) {
  const rows = await db.$queryRaw<Entry[]>`
    SELECT * FROM org_audit_entry
    WHERE "orgId"=${after.orgId}
      AND ("writeTx",id)>(${after.tx}::bigint,${after.id}::bigint)
      AND "writeTx"<((pg_snapshot_xmin(pg_current_snapshot()))::text)::bigint
    ORDER BY "writeTx",id LIMIT 251`
  const page = rows.slice(0, 250)
  const last = page.at(-1)
  return {
    items: page.map(toEvent),
    more: rows.length > page.length,
    next: last ? { orgId: after.orgId, tx: last.writeTx.toString(), id: last.id.toString() } : null
  }
}
