import type { AzureDevOpsUserIdentityService } from '../azure-devops/user-identity.js'
import type { FileTransferService } from '../file-transfer/service.js'
import type { CapabilityRequestService } from '../capability/capability-request.service.js'
import type { SharedImageService } from '../file-transfer/shared-image.js'
import type { SessionFileService } from '../file-transfer/session-file.js'
import type { ArtifactService } from '../artifacts/service.js'
import type { ArtifactShareService } from '../artifacts/shares.js'
/**
 * `http/deps.ts` — the dependency bundle the C2 BFF routes receive (design §2.1,
 * §2.4). Routes consume repository **ports** and cross-component services, never
 * `@prisma/client`. Assembled by the composition root and handed to
 * `buildHttpServer`.
 */
import type {
  AhpSessionBindingRepo,
  AgentMemoryFileRepo,
  AgentMemoryHistoryRepo,
  AgentRepo,
  AssignmentRepo,
  AuditRepo,
  CronRepo,
  HookRepo,
  HookSecretStore,
  RelayRepo,
  SessionRepo,
  SessionUsageRepo,
  WebchatConversationRepo,
  AgentApiEntryRepo,
  UserRepo,
  OrgRepo,
  WaitlistRepo,
  IntegrationRepo,
  IntegrationChannelRepo,
  BotRepo,
  BotSecretStore,
  BotCredentialWriter,
  AgentSecretStore,
  ProviderKeyStore,
  AgentConfigWriter,
  McpProviderRepo,
  MemberSetRepo,
  DutyGroupRepo,
  McpProviderSecretStore,
  McpGrantRepo,
  AgentMcpToolPolicyRepo,
  McpToolCatalogRepo,
  McpProviderRecord,
  McpProviderOauthRepo,
  McpProviderOauthSecretStore,
  McpProviderOauthStateStore,
  SkillSourceRepo,
  ComputerRepo,
  OrganizationEnvironmentRepo,
  OrganizationEnvironmentResolver,
  OrganizationEnvironmentSecretStore,
  OrganizationKnowledgeRepo,
  SlackInstallStore,
  SlackPlatformInstallStore,
  SlackWorkspaceInstallStore,
  FeishuAppRegistrationStore,
  WechatPendingLoginStore,
  MsTeamsAgentBotRequestStore,
  SlackUserConfigStore,
  LinearTokenStore,
  LinearInstallStateStore,
  PresetAgentStore,
  GithubInstallationRepo,
  GithubAppRepo,
  AgentRepoAuthorizationRepo,
  AgentInstallationAuthorizationRepo,
  CodeHostRepositoryRepo,
  CodeHostTrustedActorRepo,
  GitlabConnectionRepo,
  GitlabAgentAccountRepo,
  GitlabInstanceStateRepo,
  GitlabProjectBindingRepo,
  FollowUpWatchRepo,
  GiteaConnectionRepo,
  GiteaRepositoryBindingRepo,
  AzureDevOpsConnectionRepo,
  AzureDevOpsRepositoryBindingRepo,
  DaemonLifecycleOpRepo,
  OAuthRepo,
  WebchatMcpOperationRepo
} from '../persistence/ports.js'
import type { Clock } from '../domain/clock.js'
import type { OAuthService } from '../registry/oauthService.js'
import type { ComputerService } from '../registry/computerService.js'
import type { ComputerAuditLog } from '../registry/computerAuditLog.js'
import type { ComputerChannelGrants } from '../registry/computerChannelGrants.js'
import type { ComputerPool } from '../registry/computerPool.js'
import type { OrgStanding } from '../key-server/org-standing.js'
import type { ComputerLeaseService } from '../registry/computerLeaseService.js'
import type { ComputerPlan } from '../registry/computerPlan.js'
import type { ComputerScreenshots } from '../registry/computerScreenshots.js'
import type { GithubService } from '../github/service.js'
import type { GithubAppsService } from '../github/apps.service.js'
import type { GithubAppOwnersService } from '../github/app-owners.js'
import type { CodeHostTrustedActorService } from '../codehost/trusted-actor.service.js'
import type { McpProviderOauthService } from '../mcp-oauth/service.js'
import type { McpTokenResolver } from '../orchestrator/mcpUpstreamHeaders.js'
import type { McpGoogleIdTokenService } from '../mcp-google/id-token.js'
import type { OrgId } from '../domain/ids.js'
import type { GitlabOauthService } from '../gitlab/oauth.service.js'
import type { GitlabApiClient } from '../gitlab/api.js'
import type { GitlabAccountService } from '../gitlab/account.service.js'
import type { GitlabGitcredService } from '../gitlab/gitcred.service.js'
import type { GitlabProvisioner } from '../gitlab/provisioner.js'
import type { GiteaConnectionService } from '../gitea/connection.service.js'
import type { GiteaProvisioner } from '../gitea/provisioner.js'
import type { GiteaBindingService } from '../gitea/binding.service.js'
import type { GiteaApiClient } from '../gitea/api.js'
import type { AzureDevOpsConnectionService } from '../azure-devops/connection.service.js'
import type { AzureDevOpsBindingService } from '../azure-devops/binding.service.js'
import type { AzureDevOpsConnectFlowService } from '../azure-devops/connect-flow.service.js'
import type { AzureDevOpsHookService } from '../azure-devops/hook.service.js'
import type { PullRequestViewService } from '../github/pull-request-view.service.js'
import type { SessionPullRequestLinkService } from '../github/session-pull-request-link.service.js'
import type { GithubUserAuthzService } from '../github/user-authz.js'
import type { LogtoIdentityService } from '../github/logto-identity.js'
import type { AzureDevOpsUserAuthzService } from '../azure-devops/user-authz.js'
import type { GithubRepoIdentityService } from '../github/repo-identity.js'
import type { HookService } from '../hooks/hook.service.js'
import type { DaemonRegistry, DaemonAuth, ApiKeyAdmin, DaemonLiveness, ClusterWorkloadIdentity } from '../ports.js'
import type { CpPlatformRegistry } from '../platforms/provider.js'
import type { CodeHostProviderRegistry } from '../codehost/provider.js'
import type { DaemonReleaseResolver } from '../registry/daemonRelease.js'
import type { WebchatTokenService } from '../registry/webchatToken.js'
import type { OrgInviteLinkService } from '../registry/orgInviteLinkService.js'
import type { OrgSsoDomainService } from '../org-sso/domains.js'
import type { OrgFeatures } from '../registry/orgFeatures.js'
import type { OrgSsoConnectionService } from '../org-sso/connections.js'
import type { OrgSsoAdmission } from '../org-sso/admission.js'
import type { OrgSsoSignInLookup } from '../org-sso/lookup.js'
import type { EmailSignInService } from '../email-sign-in/service.js'
import type { OrgSsoMembership } from '../org-sso/membership.js'
import type { OrgSsoSessionRule } from '../org-sso/session.js'
import type { DeploymentMemberSource } from '../org-sso/member-source.js'
import type { WaitlistService } from '../registry/waitlistService.js'
import type { ControlSender } from '../orchestrator/outbound.js'
import type { AgentDelivery } from '../orchestrator/agentDelivery.js'
import type { PlacementResolver } from '../orchestrator/placementResolver.js'
import type { SessionVisibilityPushService } from '../orchestrator/visibilityPush.js'
import type { AgentSpecAssembler } from '../orchestrator/agentSpecAssembler.js'
import type { RelayControlSender } from '../orchestrator/relayControl.js'
import type { McpToolCatalogService } from '../orchestrator/mcpToolCatalog.js'
import type { HttpBotOrchestrator } from '../orchestrator/httpBot.js'
import type { CollabRoutesService } from '../orchestrator/collabRoutes.service.js'
import type { AgentMutationGate } from '../orchestrator/agentMutationGate.js'
import type { RelayRosterView } from '../orchestrator/agentDefinitions.js'
import type { SessionEventSink } from '../events/sink.js'
import type { UsageWriter } from '../usage/writer.js'
import type { HumanAuthConfig } from './plugins/auth.js'
import type { SkillRegistrySearcher } from './skills-registry.js'
import type { PublicRepoResolver } from '../github/public-repo.js'
import type { Readiness } from './readiness.js'
import type { ArtifactRateLimits } from './artifact-rate-limits.js'
import type { McpRateLimiter } from './mcp/rate-limit.js'
import type { RemoteGrantAuthenticator } from './mcp/remote-grant-authenticator.js'
import type { InternalInvocationAuth } from './mcp/internal-invocation-auth.js'
import type { WebchatMcpMetrics } from '../observability/webchat-mcp.js'
import type { SessionKey } from '../domain/sessionKey.js'
import type { IconStore } from '../icons/icon-store.js'
import type { ConnectorsClient } from '../connectors/client.js'
import type { SessionAccessPlugin } from './session-access-plugin.js'
import type { RuntimeConfigRouteDeps } from './routes/runtime-config.js'
import type { ProviderKeyProvider } from '@agentconnect.md/protocol'
import type { MeetingEventRelay } from '../meeting-service/event-relay.js'

export interface HttpServerConfig extends HumanAuthConfig {
  AHP_MODE?: 'off' | 'shadow' | 'on'
  WEBCHAT_PROTOCOL?: 'legacy' | 'ahp'
  /** An organization's voice input budget where it set none of its own (webchat-voice-input.md §5.2). */
  WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR?: number
  SLACK_INSTALL_TTL_SEC?: number
  /** Proxies in front that each append to `x-forwarded-for`; unset trusts none. */
  TRUSTED_PROXY_HOPS?: number
  /** Drives browser CORS for the Web UI (see `buildHttpServer`). */
  NODE_ENV?: 'development' | 'test' | 'production'
  CORS_ORIGIN?: string
  /** Externally-reachable CP origin used to render the daemon start command
   *  (onboarding). Unset ⇒ fall back to `HOST:PORT`. */
  PUBLIC_CP_URL?: string
  /** Prefix a gateway exposes `/api/v1` under; the OpenAPI document keys its paths by it. */
  OPENAPI_PATH_PREFIX?: string
  /** The MCP endpoint's dedicated public origin (e.g.
   *  https://mcp.example.test). Set ⇒ the canonical MCP resource URL is this
   *  origin (root resource) and discovery uses the origin-root PRM. Unset ⇒
   *  `<public base>/v1/mcp`. */
  PUBLIC_MCP_URL?: string
  /** npm dist-tag (or version) the onboarding command pins for `npx`, e.g. `rc`
   *  on the test CP ⇒ `npx @agentconnect.md/daemon@rc …`. Unset ⇒ `@latest`. */
  DAEMON_DIST_TAG?: string
  /** The meeting notetaker switch (meeting-notetaker.md §8.1); unset ⇒ off, so the agent Meetings setting is refused and hidden. */
  MEETINGS_ENABLED?: boolean
  /** The computer image the console's Docker command runs; unset ⇒ GHCR's image at this CP's release. */
  COMPUTER_IMAGE?: string
  /** Daemon WebSocket path (mirrors `AppConfig.WS_PATH`); default `/daemon/ws`. */
  WS_PATH?: string
  /** Console origin the github setup callback 302s back to (resolveWebAppUrl input). */
  PUBLIC_WEB_URL?: string
  /** The relay pool's public ingress origin, returned by the webchat-token mint so the
   *  browser knows where to dial. Unset ⇒ the mint endpoint 503s (§10, A4). */
  PUBLIC_RELAY_URL?: string
  /** A non-production deployment's label, appended to every Teams app's name (teams-integration.md §5). */
  MSTEAMS_APP_LABEL?: string
  HOST?: string
  PORT?: number
  /** Grace window (ms) after a daemon's last heartbeat during which a disconnected
   *  daemon still reads `connecting` instead of `offline` — absorbs the reconnect
   *  gap after a CP restart. Unset/0 ⇒ disabled. Set from HEARTBEAT_SEC×MISSED_BEATS. */
  DAEMON_OFFLINE_GRACE_MS?: number
  /** The relay liveness window (RELAY_STALE_SEC×1000) — hook creation's
   *  "has a live relay" gate reads `relay.listAlive(now − this)`. */
  RELAY_STALE_MS?: number
  /** S3_PUBLIC_BASE_URL — the object store's public origin for uploaded `image`
   *  icons. Set ⇒ resolvers build `image` icon URLs here. Unset ⇒ no upload store. */
  S3_PUBLIC_BASE_URL?: string
  /** Closed-beta admission gate (waitlist-and-login.md §3). When true, `/me/access`
   *  enforces the gate and `POST /orgs` requires an activated user; false ⇒ the OSS
   *  behavior (everyone is `active`). */
  WAITLIST_MODE?: boolean
  /** Deployment-shared service secret for the batch usage ingress. Unset ⇒ that
   *  route is not registered and the daemon EVT is the only usage ingress. */
  USAGE_INGEST_TOKEN?: string
  /** ServiceAccount the usage collector presents on that ingress — the deployment names its
   *  collector workload and says so here. Unset ⇒ the protocol default. */
  USAGE_COLLECTOR_SERVICE_ACCOUNT?: string
  /** Shared secret for the session-policy delivery route; unset with no cluster identity ⇒ not registered. */
  SESSION_POLICY_TOKEN?: string
  /** Shared secret for the route that blocks public artifact shares; unset ⇒ not registered. */
  ARTIFACTS_MODERATION_TOKEN?: string
  /** ServiceAccount the session-policy writer presents on that route; unset ⇒ the protocol default. */
  SESSION_POLICY_WRITER_SERVICE_ACCOUNT?: string
  /** The meeting service scheduler's ServiceAccount, whose projected token the event relay route accepts; unset ⇒ only the shared secret. */
  MEETING_SERVICE_SERVICE_ACCOUNT?: string
}

export interface HttpDeps {
  /** Routes and capabilities the embedding package adds (`extension.ts`). */
  extension?: import('../extension.js').ControlPlaneExtension
  /** Capability requests: the request page, its list, and the console's settle, decline, reopen and forward (capability-requests.md §4.5). */
  capabilityRequests?: CapabilityRequestService
  /** Mobile push registrations and the badge (mobile-push.md §4); absent, every registration answers `delivery: off`. */
  push?: import('../push/service.js').PushService
  /** Provider tool catalogs fetched through a relay (mcp-tool-permissions.md §4); absent, refresh answers 503. */
  mcpToolCatalog?: McpToolCatalogService
  providerCredentialsChanged?: (orgId: OrgId, provider: ProviderKeyProvider) => void
  /** Secret-free startup snapshot served to the prebuilt browser image. */
  runtimeConfig: RuntimeConfigRouteDeps
  /** Deployment quota for non-ADMIN organization creation; absent defaults to one. */
  maxOrgsPerNonAdminUser?: number
  /** Shared process clock: delegated MCP execution uses the same timer seam as its reaper. */
  clock: Clock
  repos: {
    daemonAdmission: import('../persistence/ports.js').DaemonAdmissionRepo
    /** Heartbeat reports read back for the console: which integrations a live daemon says are disconnected. */
    daemon: Pick<import('../persistence/ports.js').DaemonRepo, 'disconnectedIntegrations'>
    agent: AgentRepo
    assignment: AssignmentRepo
    /** CP-commanded daemon restart/upgrade tracking (cli-daemon-split.md §7) — the
     *  upgrade/restart routes open a pending op; the fleet DTO overlays it. */
    daemonLifecycleOp: DaemonLifecycleOpRepo
    cron: CronRepo
    /** Inbound-webhook trigger definitions + run metadata (never payloads). */
    hook: HookRepo
    /** Per-hook HMAC key — written on create, echoed exactly once, never DTO'd. */
    hookSecret: HookSecretStore
    /** Relay liveness reads — gates hook creation on "the pool exists" (409). */
    relay: RelayRepo
    session: SessionRepo
    /** Names organization owners set for chat participants, per platform. */
    personRemark: import('../persistence/ports.js').PersonRemarkRepo
    /** Agent-published artifacts and their revisions (artifacts.md §4). */
    artifact: import('../persistence/ports.js').ArtifactRepo
    /** Folders of artifacts and the tree's closure (artifacts.md §15). */
    artifactFolder: import('../persistence/ports.js').ArtifactFolderRepo
    /** Per-session token usage → the `/usage` dashboard aggregates. */
    sessionUsage: SessionUsageRepo
    /** Per-organization session policies a deployment-level service delivers (org-session-policy.md). */
    orgSessionPolicy?: import('../persistence/ports.js').OrgSessionPolicyRepo
    /** Ownership-only metadata that authorizes browser conversation resumes. */
    webchatConversation: WebchatConversationRepo
    ahpSessionBinding?: Pick<AhpSessionBindingRepo, 'forConversation'>
    /** The chat APIs each agent accepts calls on (the API card on its Integrations tab). */
    agentApiEntry: AgentApiEntryRepo
    /** WebUI human identity — JIT-provisions the user behind a verified OIDC token. */
    user: UserRepo
    /** The caller's orgs (picker, create, owner-gated rename). */
    org: OrgRepo
    /** Closed-beta admission state + join-link redemption (waitlist-and-login.md). */
    waitlist: WaitlistRepo
    /** Platform integration metadata (never tokens). */
    integration: IntegrationRepo
    /** Daemon-reported conversation membership + the per-conversation trigger choice. */
    integrationChannel: IntegrationChannelRepo
    /** Durable bot identities — outlive their integration, reusable after uninstall. */
    bot: BotRepo
    /** The ONLY token read/write path (values pass the SecretCipher seam). */
    botSecret: BotSecretStore
    botCredential: BotCredentialWriter
    // Configuration routes cannot read provider credential values.
    providerKey: Pick<ProviderKeyStore, 'list' | 'put' | 'delete'>
    // Agent secret names enter DTOs; values are read only for wire projection.
    agentSecret: AgentSecretStore
    /** Transactional agent-row + secret-row writer — REST create/PATCH go through
     *  this so a failure between the two writes can't leave a partial definition. */
    agentConfig: AgentConfigWriter
    /** The sets a duty may be claimed within — the console resolves a placement target to one. */
    memberSet: MemberSetRepo
    /** The duty ledger, read-only here: a membership change must not take a live lease away from
     *  a machine that could still be serving it (daemon-groups.md §3). */
    dutyGroup: Pick<DutyGroupRepo, 'listHeldBy'>
    /** Org-level MCP provider metadata (never upstream header values / grant keys). */
    mcpProvider: McpProviderRepo
    /** The ONLY read/write path for upstream MCP auth headers (store-only, never DTO'd). */
    mcpProviderSecret: McpProviderSecretStore
    /** Plaintext bearer grant keys for MCP providers (store-only, echoed once on create). */
    mcpGrant: McpGrantRepo
    /** Per-agent MCP tool policies (mcp-tool-permissions.md §5.1). */
    agentMcpToolPolicy: AgentMcpToolPolicyRepo
    /** Provider tool catalog snapshots (§4). */
    mcpToolCatalog: McpToolCatalogRepo
    /** The CP's OAuth grant per `auth: 'oauth2'` provider — non-secret state, the refresh
     *  lease, and every transaction that writes a sealed pair atomically with its version. */
    mcpProviderOauth: McpProviderOauthRepo
    /** The ONLY read path for an OAuth provider's sealed client secret and token pair. */
    mcpProviderOauthSecret: McpProviderOauthSecretStore
    /** One-shot start → begin → callback rows (sealed PKCE verifier, recorded issuer). */
    mcpProviderOauthState: McpProviderOauthStateStore
    decision: import('../persistence/ports.js').DecisionRepo
    /** The shared-bot By decision routers (decisions.md §6.2). */
    botDecisionRouting: import('../persistence/ports.js').BotDecisionRoutingRepo
    /** The repository-scope Decision routings (code-host-decisions.md §3.1). */
    codeHostDecisionRouting: import('../persistence/ports.js').CodeHostDecisionRoutingRepo
    /** Org-level shared-skills sources (metadata only; content stays daemon-side). */
    skillSource: SkillSourceRepo
    computer: ComputerRepo
    /** Daemon-reported skill Source failure codes per agent (source-cache.md §11); absent ⇒ none are stored. */
    agentSkillSourceStatus?: import('../persistence/ports.js').AgentSkillSourceStatusRepo
    /** Webchat voice input per organization and UTC day (webchat-voice-input.md §5.2); absent ⇒ the usage route reports none. */
    webchatVoiceUsage?: Pick<import('../persistence/ports.js').WebchatVoiceUsageRepo, 'totals'>
    /** Accepted organization Knowledge, managed-skill revisions, and pending suggestion metadata. */
    organizationKnowledge?: OrganizationKnowledgeRepo
    /** The organization record's three entries, its research claim and People's opt-out (assistant-mode.md §5.16). */
    organizationRecord?: import('../persistence/ports.js').OrganizationRecordRepo
    /** The Handbook's topic pages, fact index and reads by day (organization-handbook.md §7). */
    handbook?: import('../persistence/ports.js').HandbookRepo
    /** The Handbook's learning switch, observation pool and evidence (organization-handbook.md §6.4, §7). */
    handbookPool?: import('../persistence/ports.js').HandbookPoolRepo
    /** A person's acts on the Handbook from the console, and Recent changes (organization-handbook.md §7, §9). */
    handbookActs?: import('../persistence/ports.js').HandbookActsRepo
    /** Organization-owned variables/secrets + their per-agent bindings (metadata and
     *  binding CRUD only; secret VALUES go through `organizationEnvironmentSecret`). */
    organizationEnvironment: OrganizationEnvironmentRepo
    /** The only sealing/decrypting path for organization secret values. */
    organizationEnvironmentSecret: OrganizationEnvironmentSecretStore
    /** Resolves the organization entries assigned to an agent — the internal
     *  effective-config read for wire assembly, and the metadata-only twin the
     *  agent DTO uses (which never decrypts). */
    organizationEnvironmentResolver: OrganizationEnvironmentResolver
    /** The change log of a `control-plane` memory home — `memory/history` is answered from it, never proxied. */
    agentMemoryHistory: Pick<AgentMemoryHistoryRepo, 'page' | 'deleteRoot'>
    /** The files of a `control-plane` memory home — the console's reads and a place clear are answered from it, never proxied. */
    agentMemoryFile: Pick<AgentMemoryFileRepo, 'listUnder' | 'read' | 'rmExcept' | 'append' | 'commit'>
    /** Pending config-token auto-install sessions (§Tier B); holds secret material, never DTO'd. */
    slackInstall: SlackInstallStore
    /** Pending platform-app installs (preset-agents.md §5.3): OAuth state → tenancy, no secrets. */
    slackPlatformInstall: SlackPlatformInstallStore
    slackWorkspaceInstall: SlackWorkspaceInstallStore
    /** Durable, encrypted Feishu/Lark one-click device registrations. */
    feishuAppRegistration: FeishuAppRegistrationStore
    /** Durable, encrypted personal-WeChat QR logins (wechat-integration.md §2.2). */
    wechatPendingLogin: WechatPendingLoginStore
    /** Members' pending requests for an agent's own Teams bot (teams-integration.md §8.6.6); holds a sealed refresh token, never DTO'd. */
    msTeamsAgentBotRequest: MsTeamsAgentBotRequestStore
    /** One org's stored Slack App Configuration token (§Tier B); holds secret material, never DTO'd. */
    slackUserConfig: SlackUserConfigStore
    /** Connected Linear workspaces' rotating OAuth grants, keyed by connection identity; secret material. */
    linearToken: LinearTokenStore
    /** Pending Linear workspace connects: the OAuth state nonce + chosen default agent, no secrets. */
    linearInstallState: LinearInstallStateStore
    /** Per-org preset provisioning state (preset-agents.md §3.2) — read surface
     *  (the platform Slack install's default bind target; later, the checklist). */
    presetAgent: PresetAgentStore
    /** Deployment GitHub App installations (github-app workspaces); org-level infrastructure. */
    githubInstallation: GithubInstallationRepo
    /** Organization GitHub Apps (github-app-git-credentials.md §Organization GitHub Apps). */
    githubApp: GithubAppRepo
    /** Explicit non-workspace repo grants per agent (issue #457) — the agent
     *  Repositories card + the github-hook watch-repo gate. */
    agentRepoAuth: AgentRepoAuthorizationRepo
    /** Installation grants per agent (decision 10) — every repository one claimed installation covers. */
    agentInstallationAuth: AgentInstallationAuthorizationRepo
    /** Provider-qualified repository catalog (gitlab-com-integration.md §8.1) — readers-first write side. */
    codeHostRepository: CodeHostRepositoryRepo
    /** Per-repository "Trusted users" — the maintainer vouch the hook gates read beside the role check. */
    codeHostTrustedActor: CodeHostTrustedActorRepo
    /** GitLab.com OAuth connection metadata (§8.2); token pair lives behind its secret store. */
    gitlabConnection: GitlabConnectionRepo
    /** Managed GitLab project bindings (§8.2/§10). */
    gitlabProjectBinding: GitlabProjectBindingRepo
    /** Event wake's subscriptions (assistant-mode.md §5.14); a watched project wants its webhook too. */
    followUpWatch?: Pick<FollowUpWatchRepo, 'watchedRepos'>
    /** Per-agent GitLab service accounts and their memberships (§7.2/§8.2). */
    gitlabAgentAccount: GitlabAgentAccountRepo
    /** Deployment-level observed instance version (§24.2). */
    gitlabInstanceState: GitlabInstanceStateRepo
    /** The organization's Gitea bot connection (gitea-integration.md §4); the token lives behind its secret store. */
    giteaConnection: GiteaConnectionRepo
    /** Managed Gitea repository bindings (gitea-integration.md §5/§6). */
    giteaRepositoryBinding: GiteaRepositoryBindingRepo
    /** Azure DevOps connections (azure-devops-integration.md §3.2); the client secret lives behind its secret store. */
    azureDevOpsConnection: AzureDevOpsConnectionRepo
    /** Azure DevOps repository bindings and their identities (azure-devops-integration.md §4, §5). */
    azureDevOpsRepositoryBinding: AzureDevOpsRepositoryBindingRepo
    /** Append-only events feed (§3.12) — WebUI CRUD writes land here (`cron_change`, …). */
    audit: AuditRepo
    /** Durable browser-confirmed delegated MCP operation ledger. */
    webchatMcpOperation: WebchatMcpOperationRepo
    /** Embedded OAuth AS protocol state (agent-assistant.md §7): clients, codes, grants. */
    oauth: OAuthRepo
  }
  registry: DaemonRegistry
  /**
   * §9 platform-provider registry — the single platform-set authority, and the
   * ONLY per-platform member of this bundle. `server.ts` mounts each provider's
   * `installRoutes(scope)` (so no core file imports a funnel-route factory); the
   * create route folds each provider's `credentialBodySchema` /
   * `refineCreateBody` into its request schema, dispatches the live credential
   * check through `validateConfig`, and writes its rows from
   * `buildNewBotInstall`; the agent-icon fan-out probes
   * `sideEffects.syncBotProfileIcon`; the Slack routes read the caller's stored
   * App Configuration token through `providerToolingCredentials`; and
   * `orchestrator/httpBot.ts` gates an `rc/bot-assign` on
   * `secretShape.httpAssignRequires`. So no route file names a platform.
   *
   * The twelve platform-named slots this bundle used to carry (`verifySlackBot`,
   * `slackConfigApi`, `verifyTelegramBot`, `syncTelegramBotIcon`,
   * `verifyDiscordBot`, `ensureDiscordMessageContentIntent`,
   * `syncDiscordBotProfile`, `verifyFeishuBot`, `configureFeishuHttpApp`,
   * `syncFeishuAppIcon`, `feishuAppRegistration`, `verifySlackAppToken`, plus
   * `slackPlatformApp`) are gone: the CAPABILITY questions they were probed for
   * are answered here, and the INJECTION they provided moved to
   * `http/platform-route-seams.ts`, which each provider's route factories take
   * as a second argument. Everything is read THROUGH this registry at call time
   * — never captured at construction — because the composition root publishes it
   * late (a provider is built FROM this very bundle).
   */
  platforms: CpPlatformRegistry
  /**
   * The §6.5 code-host provider registry — the one authority for a per-host
   * decision a route used to take with `kind === 'gitlab' ? … : …`: the hook
   * effect axes of a kind, the managed-ingress convergence a write owes, the
   * additional-repository grant upgrade, workspace provenance and its DTO
   * projection, and §17.3/§24.4 feature negotiation. Reading it here (never a
   * per-host field on this bundle) is what keeps a new host out of core files.
   *
   * Optional only so a focused harness may omit it: an entry is stateless, so
   * `codeHostsOf` falls back to the very record the composition root publishes.
   */
  codeHosts?: CodeHostProviderRegistry
  /** The ONE assembler of CP→daemon AgentSpecs (owns secret loading + icon bases) —
   *  every spec emission (upsert replicate, icon refresh, move activation) uses it. */
  agentSpecs: AgentSpecAssembler
  /** Resolves the latest daemon version in the deployment's npm release channel for
   *  the console's "update available" hint. Absent ⇒ no hint (test/offline). */
  daemonRelease?: DaemonReleaseResolver
  /** Live connection index the daemon read model overlays for real-time status. */
  liveness: DaemonLiveness
  /** Live daemon connection reads (state + advertised feature capabilities) —
   *  gates multi-agent webchat conversation CREATION on every selected agent's
   *  daemon advertising `webchat_multi_agent_v1` (webchat-multi-agents.md §6.3).
   *  Backed by the ConnectionRegistry. */
  daemonConns: { get(daemonId: string): { state: string; capabilities?: { features: string[] } } | undefined }
  /** The fencing site for C→D control. REST agent CRUD pushes `agent/upsert`/
   *  `agent/remove` through it to replicate config to the owning daemon. */
  control: ControlSender
  /** Resolves an agent's delivery set — placement ∪ current duty holders — and
   *  fans `agent/upsert`/`agent/remove` out over it. EVERY replicate site routes
   *  through this; none of them reads `agent.daemonId` to decide delivery. */
  agentDelivery: AgentDelivery
  /** The ONE answer to "which daemons serve this agent" (placement ∪ duty holders). Routes ask it
   *  instead of reading `agent.daemonId`, which stopped naming a machine when a member set became
   *  a placement target. */
  placementResolver: PlacementResolver
  /** Pushes the per-session memory-capture gate to the owning daemons after a
   *  §4.3 visibility change, and answers the pending/applied cutover state
   *  (session-visibility.md §5.1). Absent ⇒ changes converge on register. */
  visibilityPush?: SessionVisibilityPushService
  /** CP→relay control fan-out — pushes `rc/daemon-revoke` to connected relays when a
   *  daemon key is revoked / a daemon is removed (shared-bot-relay.md §9). */
  relayControl: RelayControlSender
  /** Current live relay endpoints for credential-bearing definition projections. */
  relayRoster: RelayRosterView
  /** HTTP-bot assignment + attributed-route compilation (shared-bot-relay.md §4.2/§10).
   *  Install / uninstall / toggle / channel-owner changes call it to (re)assign a
   *  HTTP bot's ingest to the relay pool and push its routes + send-only daemon specs. */
  httpBot: HttpBotOrchestrator
  /** Rebuilds placement-dependent collaboration routes after an agent cold move. */
  collabRoutes: CollabRoutesService
  /** Process-local exclusive move vs shared CRUD gate; valid with one active CP writer. */
  agentMutations: AgentMutationGate
  /** Hot assignment-owner index paired with the durable AssignmentRepo. */
  sessionOwners: { releaseSession(key: SessionKey): void }
  /** Compiles hooks into relay rules and keeps the pool converged — hook CRUD
   *  and agent placement changes call through it (fire-and-forget). */
  hooks: HookService
  /** Resumes a hook the Control Plane paused after its runs kept failing. */
  hookPause: Pick<import('../hooks/hook-pause.js').HookPauseService, 'resume'>
  /** Keeps each code-host routing scope's host, rules, and host specs converged. */
  hookRouting: import('../hooks/hook-routing.service.js').HookRoutingService
  /** Best-effort latency kick for durable GitHub projection cleanup. */
  kickGithubRunReporter?: () => void
  /** Recompute an org's duty groups now that their inputs changed (integrations,
   *  cron enablement, bot credentials, placement). Fire-and-forget: the periodic
   *  rotation is the backstop, so this only buys latency. */
  recomputeDuties?: (orgId: string) => void
  /** Awaited recompute, for a move that must vacate the old holder's lease before its target claims it. */
  recomputeDutiesNow?: (orgId: string) => Promise<void>
  auth: DaemonAuth
  /** API-key lifecycle (onboarding / rotation / revocation). */
  apiKeys: ApiKeyAdmin
  /** Computer registration, revocation and the `computer` key principal (computer-use.md §3.6). */
  computers: ComputerService
  /** Viewer tokens for the console's embedded viewer (computer-use.md §7, §10). */
  computerViewer: Pick<ComputerChannelGrants, 'grantViewer'>
  /** Managed computers in the Kubernetes pool (computer-use.md §15.1); absent when the deployment runs none. */
  computerPool?: Pick<
    ComputerPool,
    'createManual' | 'remove' | 'acquire' | 'available' | 'wakeNow' | 'sleepNow' | 'resetNow'
  >
  /** The key server's org standing, asked before Cloud compute starts (key-server.md §2.3); absent gates nothing. */
  orgStanding?: OrgStanding
  /** Who holds each Computer's lease and who waits (computer-use.md §4.4), for the console. */
  computerLeases?: Pick<ComputerLeaseService, 'occupancy'>
  /** The per-Computer audit the desktop daemons report (computer-use.md §8.2). */
  computerAudit: Pick<ComputerAuditLog, 'list' | 'record'>
  /** Managed computer quotas, metering and egress per organization (computer-use.md §15.4, §15.5); absent in older test harnesses. */
  computerPlan?: Pick<
    ComputerPlan,
    'status' | 'setOverride' | 'usage' | 'egressView' | 'setEgress' | 'override' | 'volumeGib'
  >
  /** Stored screenshots (computer-use.md §9); absent when no bucket is configured. */
  computerScreenshots?: Pick<
    ComputerScreenshots,
    'read' | 'list' | 'sign' | 'usage' | 'retentionDays' | 'applyOrgRetention'
  >
  /** Embedded OAuth 2.1 AS logic (agent-assistant.md §7): DCR, PKCE code exchange, refresh. */
  oauth: OAuthService
  /** Mints the short-lived browser webchat token (§10, A4). */
  webchatTokens: WebchatTokenService
  /** One fixed seven-day collaborator invite link per organization. */
  inviteLinks: OrgInviteLinkService
  /** Which features each organization's session policy includes; absent ⇒ every feature is available. */
  orgFeatures?: OrgFeatures
  /** Withdraws what an organization's newly applied policy no longer includes (org-session-policy.md, Features). */
  settleOrgFeatures?: (orgId: string) => Promise<void>
  /** Organization SSO domains; present only on a deployment that declares organization SSO, and its routes mount with it. */
  orgSsoDomains?: OrgSsoDomainService
  /** Organization SSO connections; present when the deployment also has the identity service's Management API. */
  orgSsoConnections?: OrgSsoConnectionService
  /** The sign-in check organization SSO adds to subject admission. */
  orgSsoAdmission?: OrgSsoAdmission
  /** The deployment's own SSO connector when an address it asserts counts as verified (`verifyingConnectorId`); null when none does. */
  verifyingSsoConnectorId?: string | null
  /** The login page's lookup from an address to its organization's connector. */
  orgSsoLookup?: OrgSsoSignInLookup
  /** Sign-in by a one-time link sent to an address; present where the deployment set it up (email-link-sign-in.md §4). */
  emailSignIn?: EmailSignInService
  /** Membership on a first sign-in through an organization's active connection. */
  orgSsoMembership?: OrgSsoMembership
  /** Which browser sessions must sign in through an organization's connection before reaching it. */
  orgSsoSession?: OrgSsoSessionRule
  /** The deployment's own SSO connector's member source, when it has one; `GET /orgs` reports it for its organization. */
  deploymentMemberSource?: Pick<DeploymentMemberSource, 'choice' | 'target'>
  /** Closed-beta admission: `/me/access` status, self-join, join-link redeem (waitlist-and-login.md). */
  waitlist: WaitlistService
  /** The shared usage report interface — this plane is its `gateway`-source adapter. */
  usageWriter: UsageWriter
  /** Reviews a projected ServiceAccount token for an in-cluster workload. Absent ⇒ this
   *  deployment has no cluster to review against and only shared secrets authenticate. */
  clusterWorkloadIdentity?: ClusterWorkloadIdentity
  /** Each agent's Google Meeting integration (google-meeting-service.md §14); absent ⇒ the deployment has no meeting service. */
  agentMeetingIntegration?: import('../persistence/ports.js').AgentMeetingIntegrationRepo
  /** Joins scheduled in the console (google-meeting-service.md §14.1); absent ⇒ the deployment has no meeting service. */
  meetingSchedules?: import('../persistence/ports.js').MeetingScheduleRepo
  /** Relays the meeting service's events to owner sessions (google-meeting-service.md §9.3); absent ⇒ the route is not registered. */
  meetingEventRelay?: Pick<MeetingEventRelay, 'relay'>
  /** The meeting service's shared secret on that route, read from its file; absent ⇒ only a projected token. */
  meetingServiceSecret?: () => Promise<string>
  /** Reads a session's newest meeting from the service for the console (google-meeting-service.md §14); absent ⇒ no meeting service. */
  meetingSessionStatus?: (
    orgId: import('../domain/ids.js').OrgId,
    agentId: string,
    daemonId: string | null,
    sessionId: string
  ) => Promise<import('@agentconnect.md/protocol').MeetingSessionStatus>
  /** Sends the bot for the console's join, under a session id fixed before the session exists (google-meeting-service.md §14); absent ⇒ no meeting service. */
  meetingJoin?: import('../meeting-service/grants.js').MeetingGrants['join']
  /** Whether the organization's credits would refuse a join now (google-meeting-service.md §14); absent ⇒ no meeting service. */
  meetingOutOfCredits?: import('../meeting-service/grants.js').MeetingGrants['outOfCredits']
  /** Reads an agent's newest meetings from the service for the console's list (google-meeting-service.md §14); absent ⇒ no meeting service. */
  meetingAgentMeetings?: (
    orgId: import('../domain/ids.js').OrgId,
    agentId: string
  ) => Promise<import('@agentconnect.md/protocol').MeetingAgentMeetings>
  /** Makes a meeting's bot leave as the owner session would, for the console's End call (google-meeting-service.md §14); absent ⇒ no meeting service. */
  meetingLeave?: (
    orgId: import('../domain/ids.js').OrgId,
    agentId: string,
    daemonId: string | null,
    sessionId: string,
    meetingId: string
  ) => Promise<import('@agentconnect.md/protocol').MeetingLeaveResult | 'not_live' | null>
  /** Whether an agent's join may record shared screens (google-meeting-service.md §7.6). */
  meetingScreens?: boolean
  /** Uses the switch for audio or for shared screens of a live meeting for the console's list (google-meeting-service.md §14); absent ⇒ no meeting service. */
  meetingSwitch?: import('../meeting-service/grants.js').MeetingGrants['meetingSwitch']
  /** Reads a meeting's audio with fresh download URLs for the recording page (google-meeting-service.md §8.4); absent ⇒ no meeting service. */
  meetingRecording?: (
    orgId: import('../domain/ids.js').OrgId,
    meetingId: string
  ) => Promise<import('@agentconnect.md/protocol').MeetingRecordingRead | null>
  /** Reads where a meeting's transcript can be downloaded, for the panel beside its notes (google-meeting-service.md §8.4); absent ⇒ no meeting service. */
  meetingTranscript?: (
    orgId: import('../domain/ids.js').OrgId,
    meetingId: string
  ) => Promise<import('@agentconnect.md/protocol').MeetingTranscriptRead | null>
  events: SessionEventSink
  /** Per-credential sliding-window limits for MCP tool calls (agent-assistant.md
   *  §6.5). ONE instance per composition root — the MCP plugin is mounted twice
   *  (`/api/v1/mcp` + `/v1` alias) and both mounts must share a budget. */
  mcpRateLimit: McpRateLimiter
  /** Upload and share-link limits (artifacts.md §10.2), one instance per composition root as above. */
  artifactRateLimits: ArtifactRateLimits
  /** Route-only remote-grant verifier and idempotency claimant. */
  remoteGrantAuth: RemoteGrantAuthenticator
  /** In-process principal propagation for MCP's nested REST injections. */
  internalInvocationAuth: InternalInvocationAuth
  /** §8 CP-db-only operation atomicity: run `fn` with every repository call
   *  (including nested app.inject routes) joined to one shared transaction, so
   *  a CP-database mutation and its operation's terminal transition commit
   *  together. A thrown error rolls the whole unit back. */
  sharedTx<T>(fn: () => Promise<T>): Promise<T>
  /** Low-cardinality delegated MCP observations. Optional for focused route tests. */
  webchatMcpMetrics?: Pick<WebchatMcpMetrics, 'invocation' | 'requestDuration'>
  /** Process readiness gate for `/readyz` (rolling-update drain, issue #240). */
  readiness: Readiness
  /** Reads the public skills.sh index for the Skills library's "Install from
   *  skills.sh" search. Optional/injectable so tests stay offline (absent ⇒ the
   *  search route reports the index unreachable and the console offers the GitHub
   *  import path instead). */
  searchSkillRegistry?: SkillRegistrySearcher
  /** Anonymous GitHub repo lookup that binds a skill source's numeric identity when
   *  no org installation covers the owner (the skills.sh case). Optional/injectable
   *  so tests stay offline; absent ⇒ only the installation path can bind. */
  resolvePublicRepo?: PublicRepoResolver
  /** github-app workspaces façade; absent ⇒ feature disabled (GITHUB_APP_* unset) and
   *  every github route 404s. */
  github?: GithubService
  /** Organization GitHub Apps; absent with `github`. */
  githubApps?: GithubAppsService
  githubAppOwners?: GithubAppOwnersService
  /** Resolves a typed login to the host's numeric user id for the "Trusted users" list; per-provider arms
   *  are present only where that host is configured, so an unconfigured host answers 409 rather than 404. */
  trustedActors: CodeHostTrustedActorService
  /** The MCP-provider authorization funnel (mcp-provider-oauth.md); absent ⇒ routes 404. */
  mcpProviderOauth?: McpProviderOauthService
  /** Token custody, so EVERY live publication resolves an oauth2 provider's header the same
   *  way — a rotation or a PATCH that reads the static header set would overwrite a working
   *  OAuth binding with no Authorization at all. */
  mcpTokenResolver?: McpTokenResolver
  /** Which hosts an org may call with the CP's Google identity (CP_MCP_GOOGLE_ID_TOKEN_TARGETS). */
  mcpGoogleIdTokens?: Pick<McpGoogleIdTokenService, 'hostsFor' | 'resolve'>
  /** Hosts the CP lets an MCP provider's url name though they are private (CP_ALLOWED_OUTBOUND_HOSTS + AGENTCONNECT_INTERNAL_ALLOWED_HOSTS). */
  mcpOutboundAllowlist?: ReadonlySet<string>
  /** Stop projecting a disconnected grant into the relay pool. Joins the provider chain. */
  mcpOauthUnbind?: (orgId: OrgId, provider: McpProviderRecord) => Promise<void>
  /** GitLab OAuth surface (gitlab-com-integration.md §9); absent ⇒ routes 404.
   *  `api` is the base-bound GitLab edge the admin routes share with the service. */
  gitlab?: {
    oauth: GitlabOauthService
    provisioner: GitlabProvisioner
    /** §7.2 per-agent accounts: convergence, retirement, and PAT rotation. */
    accounts: GitlabAccountService
    api: GitlabApiClient
    /** Whether a group grant covers a project (§8.3); absent ⇒ only explicit authorizations admit a trigger. */
    groupGrants?: Pick<GitlabGitcredService, 'groupCovers'>
  }
  /** Gitea connection surface (gitea-integration.md §4, §6, §12); absent ⇒ routes 404.
   *  `api` is the base-bound Gitea edge the routes share with the services. */
  gitea?: {
    connections: GiteaConnectionService
    provisioner: GiteaProvisioner
    /** Binding on first use (§6): the one path a trigger, workspace, grant or the card binds a repository through. */
    bindings: GiteaBindingService
    api: GiteaApiClient
  }
  /** Azure DevOps connections and repositories (azure-devops-integration.md §3, §5); absent ⇒ routes 404 and addresses stay anonymous. */
  azureDevOps?: {
    connections: AzureDevOpsConnectionService
    bindings: AzureDevOpsBindingService
    userAuthz: AzureDevOpsUserAuthzService
    userIdentity?: AzureDevOpsUserIdentityService
    /** Connect with Microsoft and Manage project access (§3.2); absent ⇒ the connect routes refuse. */
    connect?: AzureDevOpsConnectFlowService
    /** Service hook subscriptions (§11.2); absent ⇒ no Azure DevOps trigger can be saved. */
    hooks?: AzureDevOpsHookService
  }
  /** The PR panel's read projection; absent like {@link github} ⇒ the route 404s, hiding the tab. */
  pullRequestView?: PullRequestViewService
  /** The panel's second identity source: the PR a session's own head branch has, for the sessions no
   *  pull-request run owns (§12.6). Absent ⇒ only run-linked sessions resolve a PR, as before. */
  sessionPullRequestLink?: SessionPullRequestLinkService
  /** Re-check an org's repository grants suspended as unreachable; absent ⇒ re-attestation is not configured. */
  recheckUnreachableRepoGrants?: (orgId: OrgId) => Promise<void>
  /** Per-user repo authorization (identity assertion, open question #7); absent ⇒ the
   *  org-level model (installation coverage only) and the permission route 404s. */
  githubUserAuthz?: GithubUserAuthzService
  /** Server-side Logto identity management for the signed-in user's Profile.
   *  Absent ⇒ LOGTO_MGMT_* or real OIDC auth is not configured. */
  logtoIdentity?: LogtoIdentityService
  githubRepoIdentity?: GithubRepoIdentityService
  /** Provider-owned identity + current-scope checks for Session visibility. */
  sessionAccessPlugins?: readonly SessionAccessPlugin[]
  /** Uploaded-icon object store (docs/designs/icon-uploads.md); absent ⇒ S3_* unset,
   *  the icon upload/delete routes are not mounted and the console hides Upload. */
  iconStore?: IconStore
  /** open-connector integration client (docs: connectors); absent ⇒ OPEN_CONNECTOR_URL
   *  unset, the connectors routes 404 and the console hides "Add connectors". */
  connectors?: ConnectorsClient
  config: HttpServerConfig
  /** Console file transfer signer; absent ⇒ the upload and transfer routes answer WORKSPACE_TRANSFER_UNAVAILABLE. */
  fileTransfer?: FileTransferService
  /** Shared-image originals (webchat-generated-images.md §5); absent ⇒ `image/original/*` answers SCOPE_DENIED. */
  sharedImages?: SharedImageService
  /** Shared-file snapshots (agent-authored-attachments.md §4.1); absent ⇒ every snapshot read is not found. */
  sessionFiles?: Pick<SessionFileService, 'download'>
  /** Artifacts (artifacts.md §8.1, §12); absent ⇒ every artifact route answers 409 ARTIFACTS_NOT_ENABLED. */
  artifacts?: Pick<
    ArtifactService,
    | 'fileDownload'
    | 'deleteArtifact'
    | 'reap'
    | 'fork'
    | 'restore'
    | 'beginUpload'
    | 'completeUpload'
    | 'meetingNotesPresent'
    | 'viewableMeetingNotes'
    | 'meetingTitlesOf'
    | 'meetingNotesAgent'
  >
  /** Share links to one artifact revision (artifacts.md §8.3); only used while `artifacts` is present. */
  artifactShares: ArtifactShareService
}
