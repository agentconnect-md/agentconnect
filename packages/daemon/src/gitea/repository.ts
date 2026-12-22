// Gitea's member of the code-host repository seam: the repository by numeric id, then the branch's or tag's commit.
import { parseCodeHostJson } from '../codehost/json.js'
import { concreteRef } from '../codehost/ref-spec.js'
import type {
  CodeHostRepositoryModule,
  ProviderAnswer,
  ProviderResolveContext,
  ProviderResolveInput
} from '../codehost/repository.js'
import { discardResponse, fetchWithRedirectPolicy, readBoundedBody, retryAfterMs } from '../codehost/rest-read.js'
import { giteaApiBaseUrl } from './api-base.js'

const MAX_METADATA_BYTES = 256 * 1024
const COMMIT_SHA = /^[0-9a-f]{40}$/i
const LABEL = 'Gitea source resolution'

type Failure = Extract<ProviderAnswer, { ok: false }>

async function get(
  input: ProviderResolveInput,
  ctx: ProviderResolveContext,
  path: string,
  missing: Failure['reason']
): Promise<Record<string, unknown> | Failure> {
  let response: Response
  try {
    // Concatenated onto the API root, never URL-resolved, so an instance path prefix survives.
    response = await fetchWithRedirectPolicy(
      ctx.fetch,
      new URL(`${input.apiBaseUrl}${path}`),
      {
        method: 'GET',
        signal: ctx.signal,
        headers: {
          accept: 'application/json',
          'accept-encoding': 'identity',
          'user-agent': 'agentconnect-daemon',
          authorization: `token ${input.token}`
        }
      },
      'error',
      LABEL
    )
  } catch {
    return { ok: false, reason: 'unavailable', detail: 'network' }
  }
  if (response.status !== 200) return failure(response, missing, ctx)
  try {
    const parsed = parseCodeHostJson((await readBoundedBody(response, MAX_METADATA_BYTES, LABEL)).toString('utf8'))
    // `ok` is the failure's own discriminator, so an answer never carries one.
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !('ok' in parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Falls through to the malformed answer.
  }
  return { ok: false, reason: 'unavailable', detail: 'invalid_metadata' }
}

async function failure(response: Response, missing: Failure['reason'], ctx: ProviderResolveContext): Promise<Failure> {
  const status = response.status
  const wait = retryAfterMs(response, ctx.now)
  await discardResponse(response)
  if (status === 401) return { ok: false, reason: 'access_denied', detail: 'token_rejected', tokenRejected: true }
  if (status === 403) return { ok: false, reason: 'access_denied', detail: 'forbidden' }
  if (status === 404) return { ok: false, reason: missing, detail: `status_${status}` }
  if (status === 429)
    return { ok: false, reason: 'unavailable', detail: 'rate_limited', ...(wait ? { retryAfterMs: wait } : {}) }
  return { ok: false, reason: 'unavailable', detail: `status_${status}` }
}

const isFailure = (value: Record<string, unknown> | Failure): value is Failure => value.ok === false

const idText = (value: unknown): string | undefined =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' && Number.isSafeInteger(value)
      ? String(value)
      : undefined

/** Gitea names a branch's commit `id` and a tag's `sha`, the peeled commit even for an annotated tag. */
function commitOf(record: Record<string, unknown>, kind: 'branch' | 'tag'): string | undefined {
  if (!record.commit || typeof record.commit !== 'object') return undefined
  const commit = (record.commit as Record<string, unknown>)[kind === 'tag' ? 'sha' : 'id']
  return typeof commit === 'string' && COMMIT_SHA.test(commit) ? commit.toLowerCase() : undefined
}

async function resolve(input: ProviderResolveInput, ctx: ProviderResolveContext): Promise<ProviderAnswer> {
  const { repository } = input
  const record = await get(input, ctx, `/repositories/${repository.externalId}`, 'not_found')
  if (isFailure(record)) return record
  if (typeof record.full_name !== 'string') return { ok: false, reason: 'unavailable', detail: 'invalid_metadata' }
  if (idText(record.id) !== repository.externalId) return { ok: false, reason: 'replaced', detail: 'id_mismatch' }
  if (record.full_name.toLowerCase() !== repository.path.toLowerCase()) {
    return { ok: false, reason: 'replaced', detail: 'renamed' }
  }
  const defaultBranch =
    typeof record.default_branch === 'string' && record.default_branch ? record.default_branch : undefined

  // Identity proves access, so a pinned commit is taken as given (source-cache.md §5).
  if (input.ref.kind === 'commit') return { ok: true, commit: input.ref.sha, validators: {} }
  const target = concreteRef(input.ref, defaultBranch)
  if (!target) return { ok: false, reason: 'unavailable', detail: 'invalid_metadata' }

  // Gitea has no ref read by repository id; the path is the one the id just answered.
  const path = record.full_name.split('/').map(encodeURIComponent).join('/')
  const collection = target.kind === 'tag' ? 'tags' : 'branches'
  const named = await get(
    input,
    ctx,
    `/repos/${path}/${collection}/${encodeURIComponent(target.name)}`,
    'ref_not_found'
  )
  if (isFailure(named)) return named
  const commit = commitOf(named, target.kind === 'tag' ? 'tag' : 'branch')
  if (commit === undefined) return { ok: false, reason: 'unavailable', detail: 'invalid_sha' }
  return { ok: true, commit, ref: target.fullName, validators: {} }
}

export const giteaRepository: CodeHostRepositoryModule = {
  provider: 'gitea',
  workspaceCache: false,
  apiBaseUrl: (spec) => giteaApiBaseUrl(spec.giteaHost),
  // The bot token as a read lease; a named skill repository keys apart from the workspace's.
  readTokenAsk: (repository) => ({
    plane: 'git',
    provider: 'gitea',
    ...(repository.externalId !== undefined ? { externalRepoId: repository.externalId } : {}),
    ...(repository.repoFullName !== undefined ? { repoFullName: repository.repoFullName } : {}),
    requestedAccess: 'read'
  }),
  resolve
}
