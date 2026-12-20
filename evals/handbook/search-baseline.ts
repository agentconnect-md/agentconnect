// Today's knowledge search as a copy of its matching and ranking SQL, run through psql so the evals never import Control Plane code.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { RetrievalHit } from './retrieval.ts'

/** Where the copy comes from; a contract test fails when this file no longer contains both fragments. */
export const SEARCH_SOURCE = 'packages/control-plane/src/persistence/repositories/organization-knowledge.repo.ts'

/** `searchKnowledge`'s match predicate, in the source's own notation. */
export const SEARCH_MATCH = `
          k."title" ILIKE \${like}
          OR r."content" ILIKE \${like}
          OR coalesce(r."summary", '') ILIKE \${like}
          OR to_tsvector('simple', coalesce(r."content", '') || ' ' || coalesce(r."summary", ''))
             @@ websearch_to_tsquery('simple', \${query})`

/** `searchKnowledge`'s ORDER BY, in the source's own notation. */
export const SEARCH_ORDER = `
        CASE WHEN lower(k."title") = lower(\${query}) THEN 0
             WHEN k."title" ILIKE \${\`\${query}%\`} THEN 1 ELSE 2 END,
        ts_rank(
          to_tsvector('simple', k."title" || ' ' || coalesce(r."summary", '') || ' ' || r."content"),
          websearch_to_tsquery('simple', \${query})
        ) DESC,
        k."updatedAt" DESC`

/** One line of text with single spaces, so a reformatted source still compares equal. */
export function normalizeSql(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** The source's bound parameters as psql variables: `q` is the trimmed query, `like` is `%q%`. */
function asPsql(fragment: string): string {
  return fragment
    .replaceAll('${`${query}%`}', `(:'q' || '%')`)
    .replaceAll('${like}', `('%' || :'q' || '%')`)
    .replaceAll('${query}', `:'q'`)
}

/** The search an organization-wide reader with no tag filter runs; the reader and tag predicates are constant there and left out. */
export const SEARCH_SQL = `
SELECT json_build_object('slug', k."slug", 'text', r."content")::text
FROM "organization_knowledge" k
JOIN "organization_knowledge_revision" r
  ON r."knowledgeId" = k."id" AND r."revision" = k."currentRevision"
WHERE k."orgId" = :'org'
  AND k."archivedAt" IS NULL
  AND (${asPsql(SEARCH_MATCH)}
  )
ORDER BY ${asPsql(SEARCH_ORDER)}
LIMIT :lim;`

/** The columns the search reads, with the types the Control Plane schema gives them. */
const SCHEMA_SQL = `
CREATE TABLE "organization_knowledge" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "orgId" text NOT NULL,
  "slug" text NOT NULL,
  "title" text NOT NULL,
  "currentRevision" integer NOT NULL DEFAULT 1,
  "archivedAt" timestamptz(6),
  "updatedAt" timestamptz(6) NOT NULL
);
CREATE TABLE "organization_knowledge_revision" (
  "knowledgeId" uuid NOT NULL REFERENCES "organization_knowledge" ("id") ON DELETE CASCADE,
  "revision" integer NOT NULL,
  "content" text NOT NULL,
  "summary" text,
  PRIMARY KEY ("knowledgeId", "revision")
);`

const INSERT_SQL = `
WITH entry AS (
  INSERT INTO "organization_knowledge" ("orgId", "slug", "title", "updatedAt")
  VALUES (:'org', :'slug', :'title', clock_timestamp())
  RETURNING "id"
)
INSERT INTO "organization_knowledge_revision" ("knowledgeId", "revision", "content", "summary")
SELECT "id", 1, :'content', :'summary' FROM entry;`

/** The database `run-handbook-retrieval.mjs` creates in its container. */
const CONTAINER_DATABASE = 'handbook_eval'

/** How to reach psql: inside the runner's container, or the local binary against a database URL. */
export interface PsqlTarget {
  container?: string
  databaseUrl?: string
}

export function psqlTargetFromEnv(env: NodeJS.ProcessEnv = process.env): PsqlTarget | undefined {
  const container = env.AGENTCONNECT_EVAL_POSTGRES_CONTAINER?.trim()
  const databaseUrl = env.AGENTCONNECT_EVAL_DATABASE_URL?.trim()
  if (container) return { container }
  return databaseUrl ? { databaseUrl } : undefined
}

/** A scratch schema holding the seeded entries; every statement runs in its own psql session. */
export class SearchBaseline {
  private readonly schema = `handbook_eval_${randomBytes(6).toString('hex')}`
  private readonly org = 'handbook-eval'

  constructor(private readonly target: PsqlTarget) {}

  private psql(sql: string, variables: Record<string, string> = {}): string {
    const base = ['--no-psqlrc', '--quiet', '--no-align', '--tuples-only', '--set', 'ON_ERROR_STOP=1']
    const assigned = Object.entries(variables).flatMap(([name, value]) => ['--set', `${name}=${value}`])
    const [command, args] = this.target.container
      ? [
          'docker',
          [
            'exec',
            '--interactive',
            this.target.container,
            'psql',
            '--username',
            'postgres',
            '--dbname',
            CONTAINER_DATABASE,
            ...base
          ]
        ]
      : ['psql', [this.target.databaseUrl!, ...base]]
    const result = spawnSync(command, [...args, ...assigned], {
      input: `SET search_path TO "${this.schema}";\n${sql}\n`,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024
    })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`psql failed: ${result.stderr.trim()}`)
    return result.stdout
  }

  /** Server version, collation and character type: the facts a text search result depends on. */
  describe(): { version: string; collate: string; ctype: string } {
    const [version = '', collate = '', ctype = ''] = this.psql(
      `SELECT current_setting('server_version'), datcollate, datctype FROM pg_database WHERE datname = current_database();`
    )
      .trim()
      .split('|')
    return { version, collate, ctype }
  }

  create(): void {
    this.psql(`CREATE SCHEMA "${this.schema}";`)
    this.psql(SCHEMA_SQL)
  }

  /** One ordinary entry at revision 1; entries are newer in the order they are added. */
  add(entry: { slug: string; title: string; content: string; summary: string }): void {
    this.psql(INSERT_SQL, { org: this.org, ...entry })
  }

  search(query: string, limit: number): RetrievalHit[] {
    return this.psql(SEARCH_SQL, { org: this.org, q: query.trim(), lim: String(limit) })
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as RetrievalHit)
  }

  drop(): void {
    this.psql(`DROP SCHEMA IF EXISTS "${this.schema}" CASCADE;`)
  }
}
