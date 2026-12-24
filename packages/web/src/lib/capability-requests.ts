// Pure reads of a capability request for its page (capability-requests.md §4.5): what changes, and who asked.
import type {
  CapabilityConnectionWant,
  CapabilityCronWant,
  CapabilityRepositoryWant,
  CapabilityRequestAskerDto,
  CapabilityRequestDto,
  CapabilitySecretWant,
  CapabilitySettingsWant
} from '@/lib/api'
import type { GitWorkspace, Workspace } from '@/lib/data'

/** The longest note a decline carries, as the server accepts it. */
export const CAPABILITY_NOTE_MAX = 500

export const CAPABILITY_SETTING_FIELDS = [
  'runtime',
  'model',
  'reasoningEffort',
  'fastMode',
  'outputMode',
  'permissionMode',
  'execution',
  'chatActions',
  'introduceOnJoin',
  'showFooter',
  'showStatusBar',
  'displayName'
] as const satisfies readonly (keyof CapabilitySettingsWant)[]

export type CapabilitySettingField = (typeof CAPABILITY_SETTING_FIELDS)[number]

/** One line of "What changes": a setting moving from its current value, or something added to the agent. */
export type CapabilityDiffLine =
  | { kind: 'setting'; field: CapabilitySettingField; from: string | boolean | null; to: string | boolean }
  | { kind: 'mcp-server'; server: string; already: boolean; exists: boolean }
  | { kind: 'skill'; skill: string; already: boolean }
  | {
      kind: 'repository'
      provider: 'github' | 'gitlab'
      repository: string
      from: 'none' | 'read' | 'write'
      to: 'read' | 'write'
    }
  | { kind: 'connection'; connection: CapabilityConnectionWant; connected: boolean }
  | {
      kind: 'secret'
      name: string
      description: string
      route: 'mcp-header' | 'live'
      server?: string
      present: boolean
    }
  | { kind: 'cron'; cron: CapabilityCronWant; exists: boolean }

/** A setting's value as the request page shows it; booleans and empties stay typed for the caller's wording. */
function settingValue(value: unknown): string | boolean | null {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string' && value.length > 0) return value
  return null
}

export function capabilityDiff(request: Pick<CapabilityRequestDto, 'kind' | 'want' | 'current'>): CapabilityDiffLine[] {
  const { kind, want, current } = request
  if (kind === 'agent-settings') {
    const asked = want as CapabilitySettingsWant
    return CAPABILITY_SETTING_FIELDS.flatMap((field) => {
      const to = asked[field]
      if (to === undefined) return []
      return [{ kind: 'setting' as const, field, from: settingValue(current[field]), to }]
    })
  }
  if (kind === 'mcp-server') {
    const server = (want as { server: string }).server
    return [{ kind: 'mcp-server', server, already: current.attached === true, exists: current.exists !== false }]
  }
  if (kind === 'repository') {
    const asked = want as CapabilityRepositoryWant
    const held = current.authorized
    return [
      {
        kind: 'repository',
        provider: asked.provider,
        repository: asked.repository,
        from: held === 'read' || held === 'write' ? held : 'none',
        to: asked.access
      }
    ]
  }
  if (kind === 'connection') {
    return [{ kind: 'connection', connection: want as CapabilityConnectionWant, connected: current.connected === true }]
  }
  if (kind === 'secret') {
    const asked = want as CapabilitySecretWant
    return [
      {
        kind: 'secret',
        name: asked.name,
        description: asked.description,
        route: asked.use.route,
        ...(asked.use.route === 'mcp-header' ? { server: asked.use.server } : {}),
        present: current.present === true
      }
    ]
  }
  if (kind === 'cron') return [{ kind: 'cron', cron: want as CapabilityCronWant, exists: current.exists === true }]
  return [{ kind: 'skill', skill: (want as { skill: string }).skill, already: current.installed === true }]
}

/** The provider an `mcp-oauth` or `mcp-header` request names, by id: the server's `current`, else the optional completion hint. */
export function capabilityProviderId(request: Pick<CapabilityRequestDto, 'current' | 'completion'>): string | null {
  const fromCurrent = request.current.providerId
  if (typeof fromCurrent === 'string' && fromCurrent) return fromCurrent
  const hint = request.completion?.providerId
  return typeof hint === 'string' && hint ? hint : null
}

/** Whether a repository grant row names the repository a request asks for, compared as the code host does (case-insensitively). */
export function grantNamesRepository(
  row: { repoFullName: string; provider?: string },
  want: Pick<CapabilityRepositoryWant, 'provider' | 'repository'>
): boolean {
  return (
    (row.provider ?? 'github') === want.provider && row.repoFullName.toLowerCase() === want.repository.toLowerCase()
  )
}

/** Whether the agent's workspace is a credentialed clone of the repository a request asks for; an anonymous clone holds no access to raise. */
export function workspaceHoldsRepository(
  workspace: Workspace | undefined,
  want: Pick<CapabilityRepositoryWant, 'provider' | 'repository'>
): workspace is GitWorkspace {
  return (
    workspace?.mode === 'git' &&
    workspace.provider !== undefined &&
    grantNamesRepository({ repoFullName: workspace.repo, provider: workspace.provider }, want)
  )
}

/** A skill reference `<source>/<skill>`: the library entry before the first slash, the skill after it. */
export function splitSkillRef(ref: string): { source: string; skill: string } {
  const slash = ref.indexOf('/')
  return slash < 0 ? { source: ref, skill: '' } : { source: ref.slice(0, slash), skill: ref.slice(slash + 1) }
}

/** The people the request is headed by: the first conversation's, as it asked (§4.3). */
export function askedBy(request: Pick<CapabilityRequestDto, 'origins'>): CapabilityRequestAskerDto[] {
  return request.origins[0]?.askers ?? []
}

/** The neutral words for a person whose name is unknown: an id is never shown to people. */
export type UnnamedAskerLabels = { console: string; member: string }

/** How a person behind a conversation is named, falling back to a neutral label when no name is known. */
export function askerName(asker: CapabilityRequestAskerDto, unnamed: UnnamedAskerLabels): string {
  return asker.name?.trim() || unnamed[asker.kind]
}
