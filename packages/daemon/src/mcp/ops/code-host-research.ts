// The code-host reads of organization research (assistant-mode.md §5.15 "Code hosts") and of a meeting's lookups: the repositories in reach, one part of one, and its pull requests.
import { z } from 'zod'
import { PULL_REQUESTS_MAX, REPOSITORY_PARTS, type RepositoryPart } from '../../codehost/repository-research.js'
import { isCallCoordinate, isResearchCoordinate } from '../../session/subsession-coordinate.js'
import { obj, type ToolDescriptor } from '../../tool-schema/descriptor.js'
import { optionalBoundedInt, parseArgs, requiredEnum, requiredString } from './args.js'
import type { SessionContext } from './context.js'

export const LIST_CODE_HOST_REPOSITORIES_ARGS = z.object({})

export const READ_CODE_HOST_REPOSITORY_ARGS = z.object({
  repository: requiredString('repository').max(256, 'argument repository must be at most 256 characters'),
  part: requiredEnum('part', REPOSITORY_PARTS as [RepositoryPart, ...RepositoryPart[]])
})

export const LIST_PULL_REQUESTS_ARGS = z.object({
  repository: requiredString('repository').max(256, 'argument repository must be at most 256 characters'),
  number: optionalBoundedInt('number', 1, Number.MAX_SAFE_INTEGER)
})

export const LIST_CODE_HOST_REPOSITORIES_TOOL: ToolDescriptor = {
  name: 'listCodeHostRepositories',
  description:
    'List the code-host repositories you may read for the organization: your workspace repository, the ones you ' +
    'were authorized for, and those your installation grants cover. Each has its path, provider, how it is in ' +
    'reach, whether readCodeHostRepository can read it, and the description its host publishes. Read-only.',
  inputSchema: obj({})
}

export const READ_CODE_HOST_REPOSITORY_TOOL: ToolDescriptor = {
  name: 'readCodeHostRepository',
  description:
    'Read one part of one repository listCodeHostRepositories listed; any other is refused. `overview`: its ' +
    'description, topics, default branch, whether it is private, and the first 8 KB of its README. `owners`: its ' +
    'CODEOWNERS file (up to 16 KB) and, over merged changes of the last 90 days, how many reviews each person gave ' +
    'per top-level path. `releases`: its last 20 releases, else its tags. Read-only.',
  inputSchema: obj(
    {
      repository: {
        type: 'string',
        minLength: 1,
        maxLength: 256,
        description: 'The path listCodeHostRepositories gave, such as example-org/example-repo.'
      },
      part: { type: 'string', enum: [...REPOSITORY_PARTS], description: 'Which part to read.' }
    },
    ['repository', 'part']
  )
}

/** What a question asked in a meeting may read of a code host (google-meeting-service.md §8.5): which repositories there are, one part of one, and its pull requests' titles and states. */
export const CODE_HOST_LOOKUP_TOOLS: ToolDescriptor[] = [
  {
    ...LIST_CODE_HOST_REPOSITORIES_TOOL,
    description:
      'List the code-host repositories you may look up: each with its path, provider and, where its host publishes one, ' +
      'its description. One that is not `readable` cannot be looked up. Read-only.'
  },
  READ_CODE_HOST_REPOSITORY_TOOL,
  {
    name: 'listPullRequests',
    description:
      `List one repository's pull requests: the ${PULL_REQUESTS_MAX} last updated, or one by its number. Each has its ` +
      'number, title, state (open, draft, merged or closed), author, and when it was opened, merged or closed. ' +
      'A spoken title is rarely exact, so match it by meaning. Read-only.',
    inputSchema: obj(
      {
        repository: {
          type: 'string',
          minLength: 1,
          maxLength: 256,
          description: 'The path listCodeHostRepositories gave, such as example-org/example-repo.'
        },
        number: { type: 'integer', minimum: 1, description: 'One pull request, by its number.' }
      },
      ['repository']
    )
  }
]

/** Both reads, in the order research is offered them. */
export const CODE_HOST_RESEARCH_TOOLS: ToolDescriptor[] = [
  LIST_CODE_HOST_REPOSITORIES_TOOL,
  READ_CODE_HOST_REPOSITORY_TOOL
]

export interface CodeHostResearchDeps {
  /** The daemon's reads: from its own records and the Control Plane's, with credentials the runtime never sees. */
  codeHostResearch?: {
    list(ctx: SessionContext): Promise<unknown>
    read(ctx: SessionContext, input: { repository: string; part: RepositoryPart }): Promise<unknown>
    pullRequests(ctx: SessionContext, input: { repository: string; number?: number | undefined }): Promise<unknown>
  }
}

const inEither = (thread: string): boolean => isResearchCoordinate(thread) || isCallCoordinate(thread)

function port(ctx: SessionContext, deps: CodeHostResearchDeps, name: string, offered: (thread: string) => boolean) {
  if (!offered(ctx.thread)) throw new Error(`${name} is not offered to this session; nothing was read`)
  if (!deps.codeHostResearch) throw new Error(`${name} is unavailable on this daemon; nothing was read`)
  return deps.codeHostResearch
}

export async function listCodeHostRepositories(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: CodeHostResearchDeps
): Promise<unknown> {
  parseArgs(LIST_CODE_HOST_REPOSITORIES_ARGS, args)
  return await port(ctx, deps, 'listCodeHostRepositories', inEither).list(ctx)
}

export async function listPullRequests(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: CodeHostResearchDeps
): Promise<unknown> {
  const input = parseArgs(LIST_PULL_REQUESTS_ARGS, args)
  return await port(ctx, deps, 'listPullRequests', isCallCoordinate).pullRequests(ctx, input)
}

export async function readCodeHostRepository(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: CodeHostResearchDeps
): Promise<unknown> {
  const input = parseArgs(READ_CODE_HOST_REPOSITORY_ARGS, args)
  return await port(ctx, deps, 'readCodeHostRepository', inEither).read(ctx, input)
}
