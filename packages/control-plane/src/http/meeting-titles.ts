// The title of a meeting's session in the console: its notes' title, for a caller who may view them (google-meeting-service.md §14).
import type { FastifyRequest } from 'fastify'
import type { HttpDeps } from './deps.js'
import { ctxOf, orgOf } from './rbac.js'

type Titled = { id: string; title: string | null; meeting?: boolean; renamed?: boolean }

/** These rows with each meeting's session titled by its notes; a name given by hand stays, and so does every title the notes cannot be read for. */
export async function withMeetingTitles<T extends Titled>(
  deps: Pick<HttpDeps, 'artifacts'>,
  req: FastifyRequest,
  rows: readonly T[]
): Promise<T[]> {
  const ids = rows.filter((row) => row.meeting && !row.renamed).map((row) => row.id)
  if (ids.length === 0 || !deps.artifacts) return [...rows]
  const titles = await deps.artifacts.meetingTitlesOf(orgOf(req), ctxOf(req), ids).catch((err: unknown) => {
    req.log.warn({ err }, 'reading the titles of meetings failed')
    return new Map<string, string>()
  })
  return rows.map((row) => {
    const title = row.renamed ? undefined : titles.get(row.id)
    return title === undefined ? row : { ...row, title }
  })
}
