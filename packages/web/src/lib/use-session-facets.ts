import useSWR from 'swr'
import { fetchSessionFacets, type SessionFacets, type SessionListFilters } from './api'
import { consoleKeys } from './swr-keys'
import { sessionFilterAgentKey, sessionFilterKindsKey, sessionKindsFromKey } from './use-session-list'

type SessionFacetKey = NonNullable<ReturnType<typeof consoleKeys.sessionFacets>>

export function useSessionFacets(
  orgId: string | null | undefined,
  filters: SessionListFilters = {},
  fallbackData?: SessionFacets
) {
  const agentId = sessionFilterAgentKey(filters.agentId)
  const integration = filters.integration ?? ''
  const platform = filters.platform ?? ''
  const channel = filters.channel ?? ''
  const triggeredBy = filters.triggeredBy ?? ''
  const githubRepoId = filters.githubRepoId ?? ''
  const kinds = sessionFilterKindsKey(filters.kinds)

  return useSWR<SessionFacets>(
    consoleKeys.sessionFacets(orgId, agentId, integration, platform, channel, triggeredBy, githubRepoId, kinds),
    (args) => {
      const [
        ,
        keyOrgId,
        ,
        keyAgentId,
        keyIntegration,
        keyPlatform,
        keyChannel,
        keyTriggeredBy,
        keyGithubRepoId,
        keyKinds
      ] = args as SessionFacetKey
      return fetchSessionFacets(keyOrgId, {
        ...(keyAgentId ? { agentId: keyAgentId.split(',') } : {}),
        ...(keyIntegration ? { integration: keyIntegration } : {}),
        ...(keyPlatform ? { platform: keyPlatform } : {}),
        ...(keyChannel ? { channel: keyChannel } : {}),
        ...(keyTriggeredBy ? { triggeredBy: keyTriggeredBy } : {}),
        ...(keyGithubRepoId ? { githubRepoId: keyGithubRepoId } : {}),
        ...(keyKinds ? { kinds: sessionKindsFromKey(keyKinds) } : {})
      })
    },
    { fallbackData }
  )
}
