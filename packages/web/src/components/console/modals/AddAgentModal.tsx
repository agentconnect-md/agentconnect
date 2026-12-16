// No 'use client' here: these modals are rendered only by ModalProvider, which
// is the client boundary. Keeping the directive off this file avoids Next's
// "props must be serializable" entry-file check on the onClose callback.

import { useEffect, useId, useRef, useState } from 'react'
import type { AgentModelProvider, ChatActions } from '@agentconnect.md/protocol'
import { ModelProviderField } from '@/components/console/ModelProviderField'
import { useTranslations } from 'next-intl'
import { useConsoleData } from '@/lib/data-context'
import { featureFlagEnabled } from '@/lib/feature-flags'
import { useProfile } from '@/lib/profile'
import { useOrgs } from '@/lib/org-context'
import {
  FALLBACK_RUNTIME_IDS,
  poolLabel,
  poolTagline,
  groupPlacementValue,
  imageBinaryMissingRuntimeIds,
  loginRequiredRuntimeIds,
  selectableRuntimeIds,
  agentSlugFinalize,
  agentSlugSanitize,
  effortChoicesFor,
  fastModeAvailableFor,
  modelCapability,
  displayedEffort,
  newAgentModelFor,
  resolvedPermissionMode,
  resolveEffortForModel,
  coordinatorModelOf,
  permissionModeChoicesFor,
  preselectedPermissionMode,
  type AgentCallPolicy,
  supportsModes
} from '@/lib/data'
import { sessionIsolationLabel } from '@/lib/session-isolation'
import {
  daemonStrategies,
  defaultStrategy,
  executionAsk,
  groupStrategies,
  strategyModelSource,
  strategyOptions,
  strategyUsesImage,
  type PlacementStrategies
} from '@/lib/execution-strategy'
import { addAgentDaemonChoice } from './add-agent-daemon-choice'
import { addAgentDraftSeed } from './add-agent-draft'
import type { AgentSetupDraft } from '@agentconnect.md/protocol/mcp-app'
import {
  fetchGithubBranches,
  fetchGithubInstallations,
  fetchGithubInstallUrl,
  fetchGithubRepoRoster,
  fetchGithubRepoAccess,
  invalidateGithubRepoRosterCache,
  type AgentWorkspaceInput,
  type GithubInstallationDto,
  type GithubRepoAccess,
  type GithubRepoDto
} from '@/lib/api'
import { isCodeHostProvider } from '@agentconnect.md/protocol/code-host'
import { GithubMark, LoadingState } from '@/components/marks'
import { AgentIconPicker } from '@/components/console/AgentIconPicker'
import { DaemonSelect, type DaemonSelectOption } from '@/components/console/DaemonSelect'
import { ModelSelectionField } from '@/components/console/decisions/ModelSelectionField'
import type { AgentCoordinatorFilter, AgentModelSelection } from '@agentconnect.md/protocol/decision'
import { coordinatorFilterSupported, useCoordinatorFilterProviders } from '@/lib/coordinator-filter'
import type { CoordinatorModel } from '@agentconnect.md/protocol/coordinator-model'
import { randomGlyphIcon, type AgentIcon } from '@/lib/agent-icon'
import { DEFAULT_AGENT_OUTPUT_MODE, type OutputMode } from '@/lib/output-mode'
import { Button, Icon } from '@/components/ui'
import { AgentSharingFields, type AgentSharingValue } from '@/components/console/AgentShareDialog'
import { AgentCallVisibility } from '@/components/console/AgentCallVisibility'
import { OutputModeField } from '@/components/console/OutputModeField'
import { ChatActionsField } from '@/components/console/ChatActionsField'
import { ExecutionStrategyField } from '@/components/console/ExecutionStrategyField'
import {
  EnvSecretsFields,
  envRecordFromRows,
  envSecretsError,
  secretsRecordFromRows,
  type EnvVarDraft,
  type SecretDraft
} from '@/components/console/EnvSecretsFields'
import { fetchPublicGithubBranches, fetchPublicGithubRepo, githubRepoLabelFromInput } from '@/lib/github-public-repos'
import { useGithubRepoPicker } from '@/lib/use-github-repo-picker'
import { GithubRepoPickerOptions } from '@/components/console/GithubRepoPickerOptions'
import { normalizeAgentDir } from '@/lib/repo-subdir'
import {
  DEFAULT_EXTERNAL_MEMORY_BINDING,
  ExternalMemoryBindingFields,
  type ExternalMemoryBindingDraft
} from '@/components/console/ExternalMemoryBindingFields'
import { MemoryProviderPicker } from '@/components/console/MemoryProviderPicker'
import type { MemoryProviderChoice } from '@/components/console/memory-settings'
import {
  AzureDevOpsNoRepositoriesNotice,
  AzureDevOpsRepositoryField,
  AzureDevOpsRepositoryOption,
  GithubConnectedBanner,
  GithubInstallPrompt,
  GithubPrivateReposNotice,
  GithubRepositoryField,
  GiteaNoRepositoriesNotice,
  GiteaRepositoryField,
  GiteaRepositoryOption,
  GitlabNoProjectsNotice,
  GitlabProjectField,
  GitlabProjectOption,
  GitUrlTileFields,
  PublicGitlabProjectOption,
  RepositoryAccessField,
  WorktreeField,
  WorkingSubdirectoryField,
  WorkspaceBranchField,
  WorkspaceModeField,
  type WorkspaceMode
} from '@/components/console/WorkspaceFormFields'
import { matchAzureDevOpsRepositories, type AzureDevOpsRepositoryChoice } from '@/lib/azure-devops-repositories'
import { matchGiteaRepositories, type GiteaRepositoryChoice } from '@/lib/gitea-repositories'
import { matchGitlabProjects, type GitlabProjectChoice } from '@/lib/gitlab-projects'
import { gitRepoUrlTileHint } from '@/lib/git-url-tile'
import { useAzureDevOpsRepositories } from '@/lib/use-azure-devops-repositories'
import { AzureDevOpsRepositoryError } from '../AzureDevOpsRepositoryError'
import { useGiteaRepositories } from '@/lib/use-gitea-repositories'
import { useGitlabProjects } from '@/lib/use-gitlab-projects'
import { useDaemonDetail } from '@/lib/use-daemon-detail'
import { useSavedModelSource } from '@/lib/use-saved-model-source'
import { isImeKey } from '@/lib/ime'
import { DialogHeader } from '@/components/ui/Dialog'

type WsMode = WorkspaceMode

// The dialog is a single scrolling form with a section rail beside it: every
// section is listed up front (so nothing hides below the fold), clicking one
// jumps to it, and scrolling highlights whichever section you are in. The rail
// labels the runtime *behavior* group rather than plain "Runtime" — the runtime
// picker itself lives in Basics, and two things named Runtime would send you to
// the wrong place.
type SectionId = 'basics' | 'runtime' | 'workspace' | 'access' | 'memory' | 'secrets'

const SECTIONS: ReadonlyArray<{ id: SectionId; icon: string }> = [
  { id: 'basics', icon: 'id-card' },
  { id: 'runtime', icon: 'sliders-horizontal' },
  { id: 'workspace', icon: 'folder-git-2' },
  { id: 'access', icon: 'lock' },
  { id: 'memory', icon: 'database' },
  { id: 'secrets', icon: 'code-xml' }
]

const RAIL_ITEM_ON =
  'flex flex-none cursor-pointer items-center gap-[9px] rounded-sm border-0 bg-(--surface-card) px-[10px] py-[7px] text-left font-sans text-[12.5px] font-semibold leading-normal text-(--text-primary) shadow-(--shadow-xs)'
const RAIL_ITEM_OFF =
  'flex flex-none cursor-pointer items-center gap-[9px] rounded-sm border-0 bg-transparent px-[10px] py-[7px] text-left font-sans text-[12.5px] font-medium leading-normal text-(--text-secondary) hover:bg-(--surface-hover)'

export default function AddAgentModal({
  draft,
  onClose,
  onCreated,
  onFailed
}: {
  /** A `createAgent` card's proposal, seeding every field it named; the reader still submits. */
  draft?: AgentSetupDraft
  onClose: () => void
  /** The agent, once it exists — how a native card reports the create it opened back to the agent. */
  onCreated?: (agent: { id: string; name: string }) => void
  /** Why a submitted create did not land, for the same reader — a failure the caller must hear too. */
  onFailed?: (message: string) => void
}) {
  const fid = useId()
  const t = useTranslations('Agents.dialog')
  const { createAgent, saveAgentSharing, daemons, agents, memberSets } = useConsoleData()
  // Read once: a draft is the form's starting point, and re-seeding on a later render would undo
  // whatever the reader had already typed over it.
  const [seed] = useState(() => addAgentDraftSeed(draft))
  const { me } = useProfile()
  const { activeOrg, orgPath } = useOrgs()
  const defaultAgentVisibility = activeOrg?.defaultAgentVisibility ?? 'all'
  const [name, setName] = useState(seed.name)
  const [displayName, setDisplayName] = useState(seed.displayName)
  // New agents default to a random glyph+color (product default — not runtime-branded).
  const [icon, setIcon] = useState<AgentIcon>(() => randomGlyphIcon())
  const [runtime, setRuntime] = useState(seed.runtime) // '' = untouched; the daemon supplies the default
  const [model, setModel] = useState(seed.model)
  const [modelProvider, setModelProvider] = useState<AgentModelProvider | null>(null)
  const [modelSelection, setModelSelection] = useState<AgentModelSelection | null>(null)
  const [modelSelectionValid, setModelSelectionValid] = useState(true)
  const [coordinatorModel, setCoordinatorModel] = useState<CoordinatorModel | null>(null)
  const [coordinatorDisabled, setCoordinatorDisabled] = useState(false)
  const [coordinatorFilter, setCoordinatorFilter] = useState<AgentCoordinatorFilter | null>(null)
  const [effort, setEffort] = useState(seed.effort)
  const [fastMode, setFastMode] = useState(seed.fastMode)
  const [outputMode, setOutputMode] = useState<OutputMode>(seed.outputMode ?? DEFAULT_AGENT_OUTPUT_MODE)
  const [showFooter, setShowFooter] = useState(true)
  const [showStatusBar, setShowStatusBar] = useState(false)
  const [memoryProvider, setMemoryProvider] = useState<MemoryProviderChoice>('managed')
  const [externalMemory, setExternalMemory] = useState<ExternalMemoryBindingDraft>(DEFAULT_EXTERNAL_MEMORY_BINDING)
  // null until the user picks one, so the runtime's own preselection below applies.
  const [permissionMode, setPermissionMode] = useState<string | null>(seed.permissionMode)
  const [chatActions, setChatActions] = useState<ChatActions>('approve')
  const [description, setDescription] = useState(seed.description)
  const [daemonId, setDaemonId] = useState(seed.daemonValue)
  // '' until the user picks one, so the placement's default applies.
  const [execution, setExecution] = useState('')
  const [wsMode, setWsMode] = useState<WsMode>(seed.wsMode)
  const [repo, setRepo] = useState(seed.repo)
  const [branch, setBranch] = useState(seed.branch)
  const [agentDir, setAgentDir] = useState(seed.agentDir)
  const [worktree, setWorktree] = useState(seed.worktree)
  // GitHub App picker state (design: the picker IS the github path once the App
  // is installed — repo options only EXIST after an install; no App on this
  // deployment ⇒ everything stays the manual free-text flow — the daemon host
  // is assumed to have its own GitHub access). `ghEnabled: null` = probe in flight.
  const [ghEnabled, setGhEnabled] = useState<boolean | null>(null)
  const [ghInstalls, setGhInstalls] = useState<GithubInstallationDto[]>([])
  // Repos MERGED across every installation (an AgentConnect org can attach many
  // GitHub orgs/accounts — one flat, owner-qualified list beats a two-level
  // account→repo picker); each row remembers its owning installation so the
  // submit can point provenance at the right one.
  const [ghRepos, setGhRepos] = useState<Array<GithubRepoDto & { installationId: string }>>([])
  const [ghRepo, setGhRepo] = useState(seed.repo) // owner/repo fullName
  const [ghBranches, setGhBranches] = useState<string[] | null>(null) // null = fetch failed → free text
  const [ghPush, setGhPush] = useState(seed.push) // gitAccess: write|read
  // Per-user authz preflight for the picked repo (deployments with the
  // identity-assertion gate). null = unknown/loading — never blocks the UI;
  // the CP re-checks at create either way.
  const [ghAccess, setGhAccess] = useState<GithubRepoAccess | null>(null)
  // Public repositories remain available without a linked GitHub identity;
  // this only records that the private subset is intentionally hidden.
  const [ghPrivateReposHidden, setGhPrivateReposHidden] = useState(false)
  const [ghLoading, setGhLoading] = useState(false)
  // At least one installation's roster failed to load (e.g. a GitHub outage) —
  // the list may be incomplete, which must not read as "no repositories".
  const [ghReposFailed, setGhReposFailed] = useState(false)
  const [ghReposNonce, setGhReposNonce] = useState(0)
  // One roster attempt has finished — what tells a drafted repository the roster does not carry it.
  const [ghRosterSettled, setGhRosterSettled] = useState(false)
  // Design's dropdowns: .fmenu popovers with a type-to-filter search (one shared
  // query, reset on every open — mirrors the Sessions filter dropdowns).
  const [ghRepoOpen, setGhRepoOpen] = useState(false)
  const [ghBranchOpen, setGhBranchOpen] = useState(false)
  const [ghAccessOpen, setGhAccessOpen] = useState(false)
  const [ghQ, setGhQ] = useState('')
  // The picked repository, when it is a public one no installation covers.
  const [ghManualPublicRepo, setGhManualPublicRepo] = useState<GithubRepoDto | null>(null)
  // Git URL tile: a full https/ssh address cloned anonymously (§7).
  const [urlInput, setUrlInput] = useState(seed.url)
  // GitLab path: projects picked by their numeric id. One this organization has
  // not added yet is set up as part of picking it (§18.1).
  const [glProject, setGlProject] = useState('')
  // A public GitLab project path (anonymous clone) — the gitlab tile's second arm.
  const [glPublicPath, setGlPublicPath] = useState<string | null>(null)
  const [glOpen, setGlOpen] = useState(false)
  const [glQ, setGlQ] = useState('')
  const [glAccessOpen, setGlAccessOpen] = useState(false)
  const [glPush, setGlPush] = useState(true)
  // Gitea path: repositories picked by their numeric id. One this organization has not added
  // yet is bound by the create itself (gitea-integration.md §6); there is no anonymous arm —
  // a public Gitea repository is the Git URL tile's business.
  const [gtRepo, setGtRepo] = useState('')
  const [gtOpen, setGtOpen] = useState(false)
  const [gtQ, setGtQ] = useState('')
  const [gtAccessOpen, setGtAccessOpen] = useState(false)
  const [gtPush, setGtPush] = useState(true)
  // Azure DevOps path: a repository by GUID through the organization's one connection, bound by the create (azure-devops-integration.md §5).
  const [azRepo, setAzRepo] = useState('')
  const [azOpen, setAzOpen] = useState(false)
  const [azQ, setAzQ] = useState('')
  const [azAccessOpen, setAzAccessOpen] = useState(false)
  const [azPush, setAzPush] = useState(true)
  const [sharing, setSharing] = useState<AgentSharingValue>({
    visibility: 'org',
    sharedWith: [],
    chatAccess: 'conversation'
  })
  // The org default seeds both directions; this form can still override either one.
  const [callPolicy, setCallPolicy] = useState<AgentCallPolicy>(defaultAgentVisibility)
  const [allowedCallers, setAllowedCallers] = useState<string[]>([])
  const [outboundPolicy, setOutboundPolicy] = useState<AgentCallPolicy>(defaultAgentVisibility)
  const [allowedTargets, setAllowedTargets] = useState<string[]>([])
  // Optional env vars + write-only secrets to seed at create (createAgent accepts
  // both). Shared "Secrets and variables" editor with the Edit-agent modal.
  const [envRows, setEnvRows] = useState<EnvVarDraft[]>([])
  const [secretRows, setSecretRows] = useState<SecretDraft[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  // An agent created whose In chat setting did not save yet; submitting again retries only that.
  const [created, setCreated] = useState<string | null>(null)
  const [activeSection, setActiveSection] = useState<SectionId>('basics')
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const sectionRefs = useRef(new Map<SectionId, HTMLElement>())

  const sectionRef = (id: SectionId) => (node: HTMLElement | null) => {
    if (node) sectionRefs.current.set(id, node)
    else sectionRefs.current.delete(id)
  }

  // A clicked section keeps the highlight until the reader actually scrolls
  // away. The trailing sections are shorter than the pane, so they cannot reach
  // its top: jumping to one bottoms the scroller out, and a purely
  // position-derived highlight would answer a click on Workspace with "Memory".
  // Latching the position we scrolled to distinguishes our own scroll from the
  // reader's without a timer.
  const pinnedScrollTop = useRef<number | null>(null)

  const goToSection = (id: SectionId) => {
    setActiveSection(id)
    const pane = scrollRef.current
    const node = sectionRefs.current.get(id)
    if (!pane || !node) return
    // Move the pane by measured delta and assign `scrollTop` outright. Both
    // `scrollIntoView` and `scrollTo` resolve to a no-op inside the dialog's
    // nested overflow containers once a smooth behavior is requested, so the
    // jump is instant — which is what the macOS/Stripe settings panes this
    // pattern comes from do anyway.
    pane.scrollTop = pane.scrollTop + node.getBoundingClientRect().top - pane.getBoundingClientRect().top - 20
    pinnedScrollTop.current = pane.scrollTop // read back: the browser clamps it
  }

  // Scroll-spy: highlight the last section whose heading has crossed the top of
  // the scroller. The final section is shorter than the pane and could never
  // reach the top on its own, so reaching the bottom always selects it.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const sync = () => {
      if (pinnedScrollTop.current !== null) {
        // Still parked where a rail click put us — this is our own scroll.
        if (Math.abs(el.scrollTop - pinnedScrollTop.current) < 2) return
        pinnedScrollTop.current = null
      }
      const scrollable = el.scrollHeight - el.clientHeight > 8
      if (scrollable && el.scrollTop + el.clientHeight >= el.scrollHeight - 4) {
        setActiveSection(SECTIONS[SECTIONS.length - 1]!.id)
        return
      }
      const paneTop = el.getBoundingClientRect().top
      let current = SECTIONS[0]!.id
      for (const s of SECTIONS) {
        const node = sectionRefs.current.get(s.id)
        if (node && node.getBoundingClientRect().top - paneTop <= 24) current = s.id
      }
      setActiveSection(current)
    }
    sync()
    el.addEventListener('scroll', sync, { passive: true })
    return () => el.removeEventListener('scroll', sync)
  }, [])

  // Cloud is one UI choice AND one server-side placement: the pool, named as itself.
  // Flagged: with the pool hidden the choice is computed WITHOUT its members, so an
  // untouched form defaults to the first machine rather than submitting a pool placement.
  const placementDaemons = featureFlagEnabled('daemon-pool') ? daemons : daemons.filter((d) => !d.pool)
  const daemonChoice = addAgentDaemonChoice(placementDaemons, daemonId, memberSets)
  const {
    poolAvailable,
    availableGroups,
    offeredGroups,
    daemon: fleetDaemon,
    localDaemons,
    placement,
    value: effectiveDaemonId
  } = daemonChoice
  // The model catalogs live on the single-daemon read; until it lands this is the fleet row.
  const daemon = useDaemonDetail(fleetDaemon)
  // The filter is offered for the chosen placement once its daemon screens messages (auto-session-mode.md §4.7).
  const filterProviders = useCoordinatorFilterProviders(placement ?? undefined)
  const filterOffered = !!placement && coordinatorFilterSupported(daemon?.caps?.features)
  // A filter picked before the placement changed is sent only where that model is still offered.
  const submittedFilter =
    coordinatorFilter &&
    filterOffered &&
    !coordinatorDisabled &&
    filterProviders.some(
      (option) =>
        option.id === coordinatorFilter.providerId &&
        option.models.some((model) => model.id === coordinatorFilter.model)
    )
      ? coordinatorFilter
      : null
  const daemonOptions: DaemonSelectOption[] = [
    ...(poolAvailable
      ? [
          {
            value: '',
            label: poolLabel(),
            title: poolTagline(),
            kind: 'pool' as const
          }
        ]
      : []),
    // Groups are placement targets whose serving member is selected by the server.
    ...offeredGroups.map((group) => ({
      value: groupPlacementValue(group.setId),
      label: group.name,
      meta: t('daemonSelect.groupMeta', { count: group.memberDaemonIds.length }),
      title: availableGroups.includes(group)
        ? t('daemonSelect.groupAvailable')
        : group.memberDaemonIds.length === 0
          ? t('daemonSelect.groupEmpty')
          : t('daemonSelect.groupOffline'),
      kind: 'group' as const,
      disabled: !availableGroups.includes(group)
    })),
    ...localDaemons.map((candidate) => ({
      value: candidate.daemonId,
      label: candidate.name,
      disabled: !!candidate.approval && candidate.approval.status !== 'approved',
      ...(candidate.status === 'online' ? {} : { meta: candidate.status }),
      title:
        candidate.approval && candidate.approval.status !== 'approved'
          ? t('daemonSelect.approvalRequired')
          : candidate.status === 'online'
            ? t('daemonSelect.localOnline')
            : t('daemonSelect.localOffline')
    }))
  ]
  // A group offers what one serving member offers, as the Control Plane checks it; the pool's boundary is its pod.
  const selectedGroup = placement?.kind === 'set' ? memberSets.find((g) => g.setId === placement.setId) : undefined
  const placementStrategies: PlacementStrategies =
    placement?.kind === 'pool'
      ? { kind: 'pool' }
      : selectedGroup
        ? groupStrategies(
            placementDaemons
              .filter((d) => d.status === 'online' && selectedGroup.memberDaemonIds.includes(d.daemonId))
              .map((d) => d.caps)
          )
        : daemonStrategies(daemon?.caps)
  const executionOptions = strategyOptions(placementStrategies)
  // An explicit pick survives a placement change only where it can still run.
  const effectiveExecution =
    executionOptions.find((option) => option.value === execution && option.available)?.value ??
    defaultStrategy(executionOptions) ??
    ''
  // Only a strategy that starts the image's install reads its image-binary warning.
  const readsImage = placementStrategies.kind !== 'pool' && strategyUsesImage(effectiveExecution)
  // Models come from the chosen strategy's catalog: the host install's for host and srt, the image's for a VM.
  const strategySource =
    daemon && strategyModelSource(daemon, placementStrategies.kind === 'pool' ? undefined : effectiveExecution)
  const savedCredentials = placement?.kind !== 'pool' && modelProvider !== null
  const {
    source: modelSource,
    status: modelSourceStatus,
    retry: retryModelSource
  } = useSavedModelSource(strategySource, savedCredentials)
  // The pool's pod, not the strategy, is what encloses a session there.
  const isolationLabel = sessionIsolationLabel({ pool: placement?.kind === 'pool', execution: effectiveExecution })
  const isolationMode = isolationLabel.mode === 'Session isolation' ? t('sessionIsolation') : t('worktree')
  // A selected daemon's reported profiles are authoritative, including an empty list.
  const runtimeIds = savedCredentials
    ? selectableRuntimeIds(modelSource ?? { runtimeModels: [] }, runtime)
    : daemon
      ? selectableRuntimeIds(daemon, runtime)
      : FALLBACK_RUNTIME_IDS
  // Runtimes the daemon reports as logged out. Marked in the picker, never blocked —
  // creating on one is a supported state (docs/designs/preset-agents.md §3.2).
  const runtimesNeedingLogin = loginRequiredRuntimeIds(modelSource)
  const runtimesMissingImageBinary = readsImage ? imageBinaryMissingRuntimeIds(daemon) : []
  // …but the DEFAULT prefers a signed-in one, mirroring how auto-placement picks a
  // preset's runtime. Falls through to the first reported id when all are logged out.
  const defaultRuntime =
    runtimeIds.find((id) => !runtimesNeedingLogin.includes(id) && !runtimesMissingImageBinary.includes(id)) ??
    runtimeIds[0] ??
    ''
  // `runtime` is '' until the user picks one, so the default above applies to a fresh
  // form while an explicit choice — logged out or not — always survives.
  const effectiveRuntime = runtime && runtimeIds.includes(runtime) ? runtime : defaultRuntime
  // Models come from the chosen daemon's reported capabilities for this runtime.
  // There is no separate "Default" entry: with real models known, the picker
  // preselects the runtime's resolved default (else the first model) and the
  // agent stores that concrete id. '' survives only when nothing is advertised.
  const runtimeProfile = modelSource?.runtimeModels.find((r) => r.runtime === effectiveRuntime)
  const models = runtimeProfile?.models ?? []
  const modelCatalog = runtimeProfile?.modelCatalog ?? undefined
  const selectedModel = models.includes(model) ? model : newAgentModelFor(modelSource, effectiveRuntime)
  const runtimeSupportsModes = supportsModes(effectiveRuntime)
  // Dynamic-first vocabularies (runtime-model-catalog.md §7): the SELECTED
  // model's discovered capability drives the effort/fast controls, the catalog's
  // runtime-level list the permission modes; the static tables stay the fallback
  // when the catalog is absent. Discovered efforts decide visibility themselves
  // ([] ⇒ the model has no effort selector); the static fallback keeps the
  // legacy per-runtime supportsModes gate.
  const capability = modelCapability(daemon, effectiveRuntime, selectedModel)
  const effortChoices = effortChoicesFor(effectiveRuntime, capability)
  const showEffort = capability?.efforts ? effortChoices.length > 0 : runtimeSupportsModes
  // '' lights the vocabulary's Default pill when it has one, else the model's
  // own observed default level (and new agents then store the lit value
  // explicitly, mirroring the model treatment).
  const selectedEffort = showEffort ? displayedEffort(effort, effortChoices, capability?.defaultEffort) : ''
  const fastModeAvailable = fastModeAvailableFor(effectiveRuntime, capability)
  const permissionChoices = permissionModeChoicesFor(effectiveRuntime, modelCatalog)
  // A new agent starts in the runtime's auto mode, else its full-access one, so work nobody watches does not wait; else its own default.
  const selectedPermissionMode = !permissionMode
    ? preselectedPermissionMode(effectiveRuntime, permissionChoices, modelCatalog)
    : resolvedPermissionMode(permissionMode, permissionChoices, modelCatalog)

  // Probe on open: App enabled on this deployment? Any installations? Refetch on
  // window focus too — "Install GitHub app" finishes in another tab, and coming
  // back should light the picker up without reopening the modal.
  useEffect(() => {
    let alive = true
    const probe = () =>
      fetchGithubInstallations()
        .then(({ enabled, installations }) => {
          if (!alive) return
          setGhEnabled(enabled)
          setGhInstalls(installations)
        })
        .catch(() => alive && setGhEnabled(false))
    void probe()
    const onFocus = () => void probe()
    window.addEventListener('focus', onFocus)
    return () => {
      alive = false
      window.removeEventListener('focus', onFocus)
    }
  }, [])

  const usingPicker = wsMode === 'github' && ghEnabled === true && ghInstalls.length > 0

  // Only the GitLab pane asks for projects; every other source issues no request.
  const gl = useGitlabProjects(wsMode === 'gitlab', glQ)
  const glNoProjects = wsMode === 'gitlab' && gl.empty
  const glPicked = gl.choices.find((choice) => choice.projectId === glProject)
  const glMatches = matchGitlabProjects(gl.choices, glQ)

  // Only the Gitea pane asks for repositories; every other source issues no request.
  const gt = useGiteaRepositories(wsMode === 'gitea')
  const gtNoRepositories = wsMode === 'gitea' && gt.empty
  const gtPicked = gt.choices.find((choice) => choice.repoId === gtRepo)
  const gtMatches = matchGiteaRepositories(gt.choices, gtQ)

  // Only the Azure DevOps pane asks for repositories.
  const az = useAzureDevOpsRepositories(wsMode === 'azure-devops')
  const azNoRepositories = wsMode === 'azure-devops' && az.empty
  const azPicked = az.choices.find((choice) => choice.repositoryId === azRepo)
  const azMatches = matchAzureDevOpsRepositories(az.choices, azQ)
  const pickAzRepository = (choice: AzureDevOpsRepositoryChoice) => {
    setAzRepo(choice.repositoryId)
    setAzOpen(false)
    setBranch(choice.defaultBranch ?? '')
    setErr(null)
  }

  // An unadded repository is bound by the create itself, so the pick is only a pick.
  const pickGtRepository = (choice: GiteaRepositoryChoice) => {
    setGtRepo(choice.repoId)
    setGtOpen(false)
    setBranch(choice.defaultBranch ?? '')
    setErr(null)
  }

  // Picking an unadded project provisions it first; a failed setup picks nothing.
  const pickGlProject = async (choice: GitlabProjectChoice) => {
    if (!choice.binding && !(await gl.provision(choice.projectId))) return
    setGlPublicPath(null)
    setGlProject(choice.projectId)
    setGlOpen(false)
    setBranch(choice.defaultBranch ?? '')
    setErr(null)
  }

  // Installations loaded or refreshed → merge repository pages as they arrive.
  // GitHub has no server-side search here, so the dropdown filters locally.
  // Refreshing this roster must not reset an in-progress agent setup.
  useEffect(() => {
    if (!usingPicker) return
    let alive = true
    const ctrl = new AbortController()
    setGhLoading(true)
    setGhPrivateReposHidden(false)
    setGhReposFailed(false)
    const applyRoster = (refreshed: Array<GithubRepoDto & { installationId: string }>) => {
      if (!alive) return
      setGhRepos((current) => {
        // Keep an exact App-backed selection through a failed or stale
        // metadata refresh so it remains associated with the installation
        // for later branch and access checks.
        const selected = current.find((repo) => repo.fullName === ghRepo)
        if (
          !selected ||
          !ghInstalls.some((installation) => installation.id === selected.installationId) ||
          refreshed.some(
            (repo) =>
              repo.installationId === selected.installationId &&
              repo.fullName.toLowerCase() === selected.fullName.toLowerCase()
          )
        ) {
          return refreshed
        }
        return [...refreshed, selected]
      })
    }
    void fetchGithubRepoRoster(ghInstalls, ctrl.signal, applyRoster)
      .then(({ repos, privateReposHidden, failed }) => {
        if (!alive) return
        setGhPrivateReposHidden(privateReposHidden)
        // A failed roster read (GitHub outage) must not render as an empty
        // list — keep the pages that loaded and surface the gap with a retry.
        setGhReposFailed(failed)
        applyRoster(repos)
      })
      .finally(() => {
        if (!alive) return
        setGhLoading(false)
        setGhRosterSettled(true)
      })
    return () => {
      alive = false
      ctrl.abort()
    }
  }, [usingPicker, ghInstalls, ghReposNonce])

  // Which repositories the picker may offer, and on what credentials (shared
  // with the workspace editor): the synced roster, one exact owner/repo past it,
  // and public GitHub for anything no installation grants.
  const lookup = useGithubRepoPicker({
    enabled: usingPicker && ghRepoOpen,
    query: ghQ,
    installations: ghInstalls,
    repos: ghRepos
  })

  const picked = ghRepos.find((r) => r.fullName === ghRepo)
  const manualPublicRepo = !!ghManualPublicRepo && ghManualPublicRepo.fullName === ghRepo && !picked
  const publicRepo = manualPublicRepo ? ghManualPublicRepo.fullName : null

  // The gate's two UI shapes: an outright denial (no read → block create with a
  // note), and read-but-not-write (pin the agent to read-only).
  const ghDenied = ghAccess?.gated && !ghAccess.canRead ? ghAccess : null
  const ghReadOnly = !!ghAccess?.gated && ghAccess.canRead && !ghAccess.canWrite
  const ghPushDisabled = ghReadOnly || manualPublicRepo
  const ghPushChecked = manualPublicRepo ? false : ghPush

  // A read-only user must not submit gitAccess=write — clamp the toggle state
  // itself so the request body follows.
  useEffect(() => {
    if (ghReadOnly) setGhPush(false)
  }, [ghReadOnly])

  // A drafted branch survives the picker resolving the repository it was drafted FOR; picking any
  // other repository takes that repository's default, the way an ordinary pick does.
  const draftedBranch = useRef(draft?.workspace?.gitBranch ?? '')
  const applyPickedBranch = (fullName: string, defaultBranch: string) => {
    const drafted = draftedBranch.current
    draftedBranch.current = ''
    setBranch(drafted && fullName === seed.repo ? drafted : defaultBranch)
  }

  const pickSyncedGithubRepo = (r: GithubRepoDto & { installationId: string }) => {
    // Keep an exact App-backed result in the local roster after the popover
    // closes, so the selected private repository retains its installation id.
    setGhRepos((repos) =>
      repos.some(
        (repo) => repo.installationId === r.installationId && repo.fullName.toLowerCase() === r.fullName.toLowerCase()
      )
        ? repos
        : [...repos, r]
    )
    setGhManualPublicRepo(null)
    setGhRepo(r.fullName)
    applyPickedBranch(r.fullName, r.defaultBranch)
    setGhRepoOpen(false)
  }

  const pickPublicGithubRepo = (r: GithubRepoDto) => {
    const label = githubRepoLabelFromInput(r.fullName)
    if (!label) return
    setGhRepo(label)
    setGhManualPublicRepo({ ...r, fullName: label })
    applyPickedBranch(label, r.defaultBranch)
    setGhAccess(null)
    setGhBranches(null)
    setGhBranchOpen(false)
    setGhRepoOpen(false)
  }

  const submitGithubRepoSearch = () => {
    const choice = lookup.exactChoice
    if (!choice) return
    if (choice.kind === 'installed') pickSyncedGithubRepo(choice.repo)
    else pickPublicGithubRepo(choice.repo)
  }

  // A drafted repository no installation carries is resolved once against public GitHub — the same
  // answer typing it into the picker and pressing enter would give, so the card's value is visible.
  const draftRepoToResolve = useRef(seed.repo)
  useEffect(() => {
    const label = draftRepoToResolve.current
    if (!usingPicker || !label || !ghRosterSettled || picked) return
    draftRepoToResolve.current = ''
    let alive = true
    const ctrl = new AbortController()
    void fetchPublicGithubRepo(label, ctrl.signal)
      .then((repo) => {
        if (alive && repo) pickPublicGithubRepo(repo)
      })
      .catch(() => {})
    return () => {
      alive = false
      ctrl.abort()
    }
    // `pickPublicGithubRepo` is rebuilt every render and carries no state of its own, so it is not
    // a dependency: re-running this on its identity would re-resolve the same address every render.
  }, [usingPicker, ghRosterSettled, picked])

  // Repo picked → branch to its real default (never assume 'main' for synced
  // repos); a failed listing degrades to a free-text branch input. Manually
  // typed public repos use anonymous GitHub reads only as a UX enhancement.
  useEffect(() => {
    if (!usingPicker) return
    if (!ghRepo) {
      setBranch('')
      setGhBranches([])
      setGhBranchOpen(false)
      setGhAccess(null)
      setGhManualPublicRepo(null)
      return
    }
    if (!picked) {
      setGhAccess(null)
      setGhBranchOpen(false)
      setGhBranches(null)
      const manualRepo = manualPublicRepo ? ghManualPublicRepo : null
      if (!manualRepo) {
        setBranch('')
        setGhManualPublicRepo(null)
        return
      }
      const label = manualRepo.fullName
      let alive = true
      const ctrl = new AbortController()
      void fetchPublicGithubRepo(label, ctrl.signal)
        .then((repo) => {
          if (alive && repo?.defaultBranch)
            setBranch((cur) => (!cur.trim() || cur === 'main' ? repo.defaultBranch : cur))
        })
        .catch(() => {})
      void fetchPublicGithubBranches(label, ctrl.signal)
        .then((names) => {
          if (alive && names?.length) setGhBranches(names)
        })
        .catch(() => {})
      return () => {
        alive = false
        ctrl.abort()
      }
    }
    applyPickedBranch(picked.fullName, picked.defaultBranch)
    const [owner, repo] = picked.fullName.split('/')
    if (!owner || !repo) return
    let alive = true
    setGhBranches(null)
    setGhAccess(null)
    fetchGithubBranches(picked.installationId, owner, repo)
      .then((names) => alive && setGhBranches(names))
      .catch(() => alive && setGhBranches(null))
    fetchGithubRepoAccess(picked.installationId, owner, repo)
      .then((a) => alive && setGhAccess(a))
      .catch(() => alive && setGhAccess(null)) // unknown — don't block; the CP enforces at create
    return () => {
      alive = false
    }
  }, [
    usingPicker,
    ghRepo,
    manualPublicRepo,
    ghManualPublicRepo?.fullName,
    picked?.defaultBranch,
    picked?.fullName,
    picked?.installationId
  ])

  // In chat is set on the sharing endpoint, after the create.
  const saveChatAccess = (id: string) =>
    saveAgentSharing(id, {
      visibility: sharing.visibility,
      sharedWith: sharing.sharedWith,
      chatAccess: sharing.chatAccess
    })

  const submit = async () => {
    if (created) {
      if (busy) return
      setBusy(true)
      setErr(null)
      try {
        await saveChatAccess(created)
        onClose()
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e))
        setBusy(false)
      }
      return
    }
    // The name input sanitizes as you type, so finalize only trims a trailing
    // hyphen. An empty name falls back to a slug derived from the display name
    // ("Deploy Bot" → deploy-bot) — a non-latin display name derives nothing,
    // so the explicit name stays required then.
    const slug = agentSlugFinalize(name) || agentSlugFinalize(displayName)
    if (busy || !modelSelectionValid) return
    if (!slug) {
      setErr(t('errors.nameRequired'))
      return
    }
    if (!daemon) {
      setErr(t('errors.noDaemon'))
      return
    }
    if (!effectiveRuntime) {
      setErr(t('errors.noRuntime'))
      return
    }
    if (usingPicker && !ghRepo) {
      setErr(t('errors.pickGithubRepository'))
      return
    }
    if (usingPicker && !picked && !publicRepo) {
      setErr(t('errors.authorizedGithubRepository'))
      return
    }
    if (usingPicker && ghDenied) {
      setErr(ghDenied.denied === 'GITHUB_IDENTITY_REQUIRED' ? t('errors.linkGithub') : t('errors.noGithubAccess'))
      return
    }
    if (wsMode === 'github' && !usingPicker && !repo.trim()) {
      setErr(t('errors.pickGithubRepository'))
      return
    }
    if (wsMode === 'gitlab' && !glProject && !glPublicPath) {
      setErr(t('errors.pickGitlabProject'))
      return
    }
    if (wsMode === 'gitea' && !gtRepo) {
      setErr(t('errors.pickGiteaRepository'))
      return
    }
    if (wsMode === 'azure-devops' && !azPicked) {
      setErr(t('errors.pickAzureDevOpsRepository'))
      return
    }
    if (wsMode === 'giturl' && (!urlInput.trim() || urlTileHint !== null)) {
      setErr(t('errors.cloneUrl'))
      return
    }
    if (memoryProvider === 'external' && !externalMemory.connectionId) {
      setErr(t('errors.externalMemoryConnection'))
      return
    }
    if (envSecretError) {
      setErr(t(`errors.${envSecretError.key}`, envSecretError.values))
      return
    }
    const envRecord = envRecordFromRows(envRows)
    const secretsRecord = secretsRecordFromRows(secretRows)
    let normalizedAgentDir: string | undefined
    if (wsMode !== 'scratch') {
      try {
        normalizedAgentDir = normalizeAgentDir(agentDir)
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e))
        return
      }
    }
    setBusy(true)
    setErr(null)
    // Every tile produces the same payload (git-workspace-model.md §5/§7): one
    // gitRepo address; the server derives who vouches for it.
    // A drafted RESTRICTION survives every tile, including the free-text ones that carry no access
    // control of their own: a proposal for read-only must not silently inherit the highest tier the
    // target can carry. A drafted `write` is dropped there instead — those tiles show no write
    // affordance, so nothing the reader saw agreed to it.
    const draftedReadOnly = draft?.workspace?.access === 'read' ? { access: 'read' as const } : {}

    const workspace: AgentWorkspaceInput =
      wsMode === 'gitlab'
        ? {
            mode: 'git',
            gitRepo: `${gl.instanceUrl.replace(/\/+$/, '')}/${glPublicPath ?? glPicked?.projectPath ?? ''}`,
            worktree,
            ...(branch.trim() ? { gitBranch: branch.trim() } : {}),
            ...(normalizedAgentDir ? { agentDir: normalizedAgentDir } : {}),
            ...(glPublicPath === null ? { access: glPush ? ('write' as const) : ('read' as const) } : {})
          }
        : wsMode === 'gitea'
          ? {
              mode: 'git',
              gitRepo: `${gt.instanceUrl.replace(/\/+$/, '')}/${gtPicked?.repoPath ?? ''}`,
              worktree,
              ...(branch.trim() ? { gitBranch: branch.trim() } : {}),
              ...(normalizedAgentDir ? { agentDir: normalizedAgentDir } : {}),
              access: gtPush ? ('write' as const) : ('read' as const)
            }
          : wsMode === 'azure-devops'
            ? {
                mode: 'git',
                gitRepo: azPicked?.cloneUrl ?? '',
                worktree,
                ...(branch.trim() ? { gitBranch: branch.trim() } : {}),
                ...(normalizedAgentDir ? { agentDir: normalizedAgentDir } : {}),
                access: azPush ? ('write' as const) : ('read' as const)
              }
            : wsMode === 'giturl'
              ? {
                  mode: 'git',
                  gitRepo: urlInput.trim(),
                  worktree,
                  ...(branch.trim() ? { gitBranch: branch.trim() } : {}),
                  ...(normalizedAgentDir ? { agentDir: normalizedAgentDir } : {}),
                  ...draftedReadOnly
                }
              : wsMode === 'github'
                ? usingPicker
                  ? picked
                    ? {
                        mode: 'git',
                        gitRepo: picked.fullName, // owner/repo — GitHub-only sugar the CP normalizes
                        worktree,
                        ...(branch.trim() ? { gitBranch: branch.trim() } : {}),
                        ...(normalizedAgentDir ? { agentDir: normalizedAgentDir } : {}),
                        access: ghPush ? ('write' as const) : ('read' as const)
                      }
                    : {
                        mode: 'git',
                        gitRepo: publicRepo ?? ghRepo.trim(),
                        worktree,
                        ...(branch.trim() ? { gitBranch: branch.trim() } : {}),
                        ...(normalizedAgentDir ? { agentDir: normalizedAgentDir } : {}),
                        ...draftedReadOnly
                      }
                  : {
                      mode: 'git',
                      gitRepo: repo.trim(),
                      worktree,
                      ...(branch.trim() ? { gitBranch: branch.trim() } : {}),
                      ...(normalizedAgentDir ? { agentDir: normalizedAgentDir } : {}),
                      ...draftedReadOnly
                    }
                : { mode: 'scratch' }
    try {
      const id = await createAgent({
        name: slug,
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
        icon,
        runtime: effectiveRuntime,
        ...(selectedModel ? { model: selectedModel } : {}),
        ...(modelSelection ? { modelSelection } : {}),
        ...(coordinatorModel ? { coordinatorModel } : {}),
        ...(coordinatorDisabled ? { coordinatorDisabled } : {}),
        ...(submittedFilter ? { coordinatorFilter: submittedFilter } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(placement?.kind === 'pool'
          ? { placementKind: 'pool' as const }
          : placement?.kind === 'set'
            ? { placementKind: 'set' as const, setId: placement.setId }
            : placement
              ? { daemonId: placement.daemonId }
              : {}),
        outputMode,
        showFooter,
        showStatusBar,
        ...(placement?.kind !== 'pool' && modelProvider ? { modelProvider } : {}),
        ...(selectedEffort ? { reasoningEffort: selectedEffort } : {}),
        fastMode: fastModeAvailable || modelSelection ? fastMode : false,
        ...(memoryProvider === 'external'
          ? {
              memory: {
                provider: 'external' as const,
                connectionId: externalMemory.connectionId,
                recall: externalMemory.recall,
                capture: { mode: externalMemory.captureMode }
              }
            }
          : memoryProvider !== 'managed'
            ? { memory: { provider: memoryProvider as 'native' | 'none' } }
            : {}),
        ...(effectiveExecution ? executionAsk(placementStrategies, effectiveExecution) : {}),
        ...(Object.keys(envRecord).length ? { env: envRecord } : {}),
        ...(Object.keys(secretsRecord).length ? { secrets: secretsRecord } : {}),
        permissionMode: selectedPermissionMode,
        chatActions,
        workspace,
        // Atomic sharing on create: the CP intersects sharedWith with org members.
        ...(sharing.visibility === 'restricted' || sharing.sharedWith.length > 0
          ? { visibility: sharing.visibility, sharedWith: sharing.sharedWith }
          : {}),
        // Preserve the choices shown in this form even if the organization default
        // changes concurrently. The CP intersects selected lists with visible peers.
        callPolicy,
        allowedCallerAgentIds: callPolicy === 'selected' ? allowedCallers : [],
        outboundPolicy,
        allowedTargetAgentIds: outboundPolicy === 'selected' ? allowedTargets : []
      })
      onCreated?.({ id, name: slug })
      if (sharing.chatAccess !== 'conversation') {
        try {
          await saveChatAccess(id)
        } catch (e) {
          setCreated(id)
          setErr(e instanceof Error ? e.message : String(e))
          setBusy(false)
          return
        }
      }
      onClose()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      // The CP replies 409 when (org, name) is already taken.
      const reason = msg.includes('409') ? t('errors.nameExists', { name: slug }) : msg
      setErr(reason)
      onFailed?.(reason)
      setBusy(false)
    }
  }

  // Fresh link per click — the install URL carries a ONE-SHOT signed state.
  const installGithubApp = async () => {
    try {
      const url = await fetchGithubInstallUrl()
      if (url) window.open(url, '_blank', 'noopener')
      else setErr(t('errors.installLink'))
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    }
  }

  // "Manage access" lands on the App's ACCOUNT CHOOSER (installations/new): every
  // account is listed — already-installed ones open their repo-selection config,
  // and a fresh org can be installed from the same page. The signed setup callback
  // binds each new installation to this AgentConnect org. Same one-shot link as
  // the install button.
  const manageGithubAccess = installGithubApp

  // Each code host says what it calls the thing being cloned; the two host-free tiles word themselves.
  const modeHint = isCodeHostProvider(wsMode)
    ? t('workspace.codeHostHint')
    : wsMode === 'giturl'
      ? t('workspace.gitUrlHint')
      : t('workspace.scratchHint')
  const urlTileHint = wsMode === 'giturl' ? gitRepoUrlTileHint(urlInput) : null

  // What still blocks Create, per section — an amber dot on the rail item plus,
  // in the footer, the first one you have to go fix. These mirror `submit`'s
  // guards, so the dots clear exactly when the button starts working. Access
  // never appears: visibility always carries a value (org by default).
  const envSecretError = envSecretsError(envRows, secretRows)
  // What the agent-visibility copy calls this not-yet-created agent.
  const callVisibilityTarget =
    agentSlugFinalize(name) || agentSlugFinalize(displayName) ? (
      <span className="font-mono text-[12.5px]">{agentSlugFinalize(name) || agentSlugFinalize(displayName)}</span>
    ) : (
      'this agent'
    )

  const blockers: Partial<Record<SectionId, string>> = {}
  if (!(agentSlugFinalize(name) || agentSlugFinalize(displayName))) blockers.basics = t('blockers.nameRequired')
  else if (!daemon) blockers.basics = t('blockers.noDaemon')
  if (usingPicker && !ghRepo) blockers.workspace = t('blockers.pickRepository')
  else if (usingPicker && ghDenied) blockers.workspace = t('blockers.noRepositoryAccess')
  else if (usingPicker && !picked && !publicRepo) blockers.workspace = t('blockers.pickRepository')
  else if (wsMode === 'github' && !usingPicker && !repo.trim()) blockers.workspace = t('blockers.addRepository')
  else if (wsMode === 'gitlab' && glNoProjects) blockers.workspace = t('blockers.noGitlabProjects')
  else if (wsMode === 'gitlab' && !glProject && !glPublicPath) blockers.workspace = t('blockers.pickProject')
  else if (wsMode === 'gitea' && gtNoRepositories) blockers.workspace = t('blockers.noGiteaRepositories')
  else if (wsMode === 'gitea' && !gtRepo) blockers.workspace = t('blockers.pickRepository')
  else if (wsMode === 'azure-devops' && azNoRepositories) blockers.workspace = t('blockers.noAzureDevOpsRepositories')
  else if (wsMode === 'azure-devops' && !azPicked) blockers.workspace = t('blockers.pickRepository')
  else if (wsMode === 'giturl' && (!urlInput.trim() || urlTileHint !== null))
    blockers.workspace = t('blockers.enterCloneUrl')
  if (envSecretError) blockers.secrets = t(`errors.${envSecretError.key}`, envSecretError.values)
  if (memoryProvider === 'external' && !externalMemory.connectionId) blockers.memory = t('blockers.selectConnection')
  const firstBlocker = SECTIONS.find((s) => blockers[s.id])
  const blockerHint = firstBlocker ? `${t(`sections.${firstBlocker.id}`)}: ${blockers[firstBlocker.id]}` : null

  return (
    <>
      <DialogHeader
        leading={<AgentIconPicker value={icon} runtime={effectiveRuntime} onChange={setIcon} size={30} />}
        onClose={onClose}
      >
        {t('addAgent')}
      </DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col desktop:min-h-[420px] desktop:flex-row">
        {/* Section rail: a column beside the form on desktop, a scrollable strip
            above it on phones (a 172px rail would eat a bottom sheet). */}
        <nav className="flex flex-none items-center gap-1 overflow-x-auto border-b border-(--border-subtle) bg-(--surface-sunken) p-2 desktop:w-[200px] desktop:flex-col desktop:items-stretch desktop:gap-[2px] desktop:overflow-x-visible desktop:overflow-y-auto desktop:border-r desktop:border-b-0 desktop:py-[10px]">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              className={activeSection === s.id ? RAIL_ITEM_ON : RAIL_ITEM_OFF}
              onClick={() => goToSection(s.id)}
            >
              <Icon
                name={s.icon}
                size={14}
                color={activeSection === s.id ? 'var(--brand)' : 'var(--text-tertiary)'}
                className="flex-none"
              />
              <span className="truncate">{t(`sections.${s.id}`)}</span>
              {blockers[s.id] ? (
                <span
                  className="h-[6px] w-[6px] flex-none rounded-full bg-(--amber-500) desktop:ml-auto"
                  title={blockers[s.id]}
                />
              ) : null}
            </button>
          ))}
        </nav>
        <div ref={scrollRef} className="min-w-0 flex-1 overflow-y-auto p-5">
          <section ref={sectionRef('basics')}>
            <div className="font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">
              {t('sections.basics')}
            </div>
            <div className="mt-[13px] grid grid-cols-1 gap-[14px] desktop:grid-cols-2">
              <div className="fld">
                <label className="fldlbl" htmlFor={`${fid}-name`}>
                  {t('name')}
                </label>
                <input
                  id={`${fid}-name`}
                  className="inp mn"
                  placeholder={t('namePlaceholder')}
                  value={name}
                  onChange={(e) => setName(agentSlugSanitize(e.target.value))}
                  autoFocus
                />
              </div>
              <div className="fld">
                <label className="fldlbl" htmlFor={`${fid}-display-name`}>
                  {t('displayName')}
                </label>
                <input
                  id={`${fid}-display-name`}
                  className="inp"
                  placeholder={t('displayNamePlaceholder')}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </div>
              <div className="fld desktop:col-span-2">
                <label className="fldlbl" htmlFor={`${fid}-description`}>
                  {t('description')}
                </label>
                <textarea
                  id={`${fid}-description`}
                  className="inp resize-y px-3 py-[8px] leading-[1.5]"
                  rows={2}
                  placeholder={t('descriptionPlaceholder')}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
              {/* Placement belongs to Basics; runtime and model are configured together below. */}
              <div
                className={`desktop:col-span-2 grid grid-cols-1 gap-[14px] ${placement?.kind !== 'pool' ? 'desktop:grid-cols-2' : ''}`}
              >
                <div className="fld min-w-0">
                  <span className="fldlbl">{t('runsOn')}</span>
                  <DaemonSelect value={effectiveDaemonId} options={daemonOptions} onChange={setDaemonId} />
                </div>
                {placement?.kind !== 'pool' && <ModelProviderField value={modelProvider} onChange={setModelProvider} />}
              </div>
            </div>
          </section>

          <section ref={sectionRef('runtime')} className="mt-5 border-t border-(--border-subtle) pt-5">
            <ModelSelectionField
              value={modelSelection}
              onChange={setModelSelection}
              onValidityChange={setModelSelectionValid}
              fallback={{
                runtime: effectiveRuntime,
                model: selectedModel,
                effort: selectedEffort,
                permissionMode: selectedPermissionMode,
                fastMode
              }}
              source={modelSource}
              sourceStatus={modelSourceStatus}
              onRetrySource={retryModelSource}
              runtimes={runtimeIds}
              readsImage={readsImage}
              requireAvailableModel={savedCredentials}
              aside={<ChatActionsField value={chatActions} onChange={setChatActions} />}
              coordinator={{
                value: coordinatorModelOf(
                  { runtime: effectiveRuntime, model: selectedModel, coordinatorModel },
                  modelSource
                ),
                onChange: setCoordinatorModel,
                disabled: coordinatorDisabled,
                onDisabledChange: setCoordinatorDisabled,
                ...(filterOffered
                  ? { filter: { value: coordinatorFilter, providers: filterProviders, onChange: setCoordinatorFilter } }
                  : {})
              }}
              onFallbackChange={(target) => {
                const switched = target.runtime !== effectiveRuntime
                setRuntime(target.runtime)
                setModel(target.model)
                setEffort(
                  (current) =>
                    target.effort ??
                    resolveEffortForModel(
                      target.runtime,
                      modelCapability(daemon, target.runtime, target.model),
                      current
                    )
                )
                // Another runtime takes its own preselection; the same one keeps the mode picked.
                if (switched) setPermissionMode(null)
                else if (target.permissionMode !== undefined) setPermissionMode(target.permissionMode)
                if (target.fastMode !== undefined) setFastMode(target.fastMode)
              }}
            />
            <div className="mt-[13px] grid grid-cols-1 gap-[14px] desktop:grid-cols-2">
              {placementStrategies.kind !== 'pool' && (
                <ExecutionStrategyField options={executionOptions} value={effectiveExecution} onChange={setExecution} />
              )}
              <OutputModeField
                className="desktop:col-span-2"
                value={outputMode}
                onChange={setOutputMode}
                showFooter={showFooter}
                onShowFooterChange={setShowFooter}
                showStatusBar={showStatusBar}
                onShowStatusBarChange={setShowStatusBar}
              />
            </div>
          </section>

          <section ref={sectionRef('workspace')} className="mt-5 border-t border-(--border-subtle) pt-5">
            <div className="font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">
              {t('sections.workspace')}
            </div>
            <div className="mt-[13px] grid grid-cols-1 gap-[14px] desktop:grid-cols-2">
              <WorkspaceModeField className="desktop:col-span-2" label={null} value={wsMode} onChange={setWsMode} />

              {wsMode === 'github' && ghEnabled === true && ghInstalls.length === 0 && (
                <GithubInstallPrompt onInstall={installGithubApp} />
              )}

              {usingPicker && (
                <div className="desktop:col-span-2 grid grid-cols-1 gap-[14px] desktop:grid-cols-2 desktop:gap-x-7">
                  <GithubConnectedBanner onManage={manageGithubAccess} />

                  <GithubRepositoryField
                    value={picked?.fullName ?? publicRepo ?? ''}
                    icon={picked?.private ? 'lock' : 'book-bookmark'}
                    badge={manualPublicRepo ? 'public' : undefined}
                    loading={ghLoading}
                    open={ghRepoOpen}
                    query={ghQ}
                    onToggle={() => {
                      setGhQ('')
                      setGhBranchOpen(false)
                      setGhAccessOpen(false)
                      setGhRepoOpen((value) => !value)
                    }}
                    onClose={() => setGhRepoOpen(false)}
                    onQueryChange={setGhQ}
                    onSearchKeyDown={(event) => {
                      if (event.key === 'Enter' && !isImeKey(event)) {
                        event.preventDefault()
                        submitGithubRepoSearch()
                      }
                    }}
                    error={ghReposFailed && !ghLoading ? t('errors.githubRepositories') : undefined}
                    onRetry={() => {
                      invalidateGithubRepoRosterCache()
                      setGhReposNonce((value) => value + 1)
                    }}
                    note={
                      <>
                        {ghDenied && (
                          <span className="mt-[6px] inline-flex items-start gap-[6px] font-sans text-[11.5px] font-medium leading-normal text-(--red-500)">
                            <Icon name="triangle-exclamation-point" size={13} className="mt-[1px] flex-none" />
                            {ghDenied.denied === 'GITHUB_IDENTITY_REQUIRED'
                              ? t('errors.linkGithub')
                              : t('errors.githubRepositoryUnavailable')}
                          </span>
                        )}
                        {ghPrivateReposHidden && (
                          <GithubPrivateReposNotice profileHref={orgPath('/profile#sign-in-methods')} />
                        )}
                      </>
                    }
                  >
                    <GithubRepoPickerOptions
                      lookup={lookup}
                      query={ghQ}
                      loading={ghLoading}
                      failed={ghReposFailed}
                      selected={ghRepo}
                      onPickInstalled={pickSyncedGithubRepo}
                      onPickPublic={pickPublicGithubRepo}
                    />
                  </GithubRepositoryField>

                  <RepositoryAccessField
                    repositorySelected={!!picked || manualPublicRepo}
                    value={ghPushChecked ? 'write' : 'read'}
                    open={ghAccessOpen}
                    readOnly={ghPushDisabled}
                    readOnlyNote={
                      ghPushDisabled ? (
                        <span className="mt-[6px] inline-flex items-start gap-[6px] font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
                          <Icon name="info" size={13} className="mt-[1px] flex-none" />
                          {manualPublicRepo
                            ? t('workspace.publicReadOnly')
                            : ghAccess?.identityRequired
                              ? t('errors.linkGithubWrite')
                              : t('workspace.githubReadOnly')}
                        </span>
                      ) : undefined
                    }
                    onToggle={() => {
                      setGhRepoOpen(false)
                      setGhBranchOpen(false)
                      setGhAccessOpen((value) => !value)
                    }}
                    onClose={() => setGhAccessOpen(false)}
                    onChange={(value) => {
                      setGhPush(value === 'write')
                      setGhAccessOpen(false)
                    }}
                  />

                  <div className="grid grid-cols-1 gap-[14px] desktop:col-span-2 desktop:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_96px] desktop:gap-x-[14px]">
                    <WorkspaceBranchField
                      repositorySelected={!!ghRepo}
                      value={branch}
                      branches={ghBranches}
                      defaultBranch={picked?.defaultBranch}
                      open={ghBranchOpen}
                      query={ghQ}
                      onToggle={() => {
                        setGhQ('')
                        setGhRepoOpen(false)
                        setGhAccessOpen(false)
                        setGhBranchOpen((value) => !value)
                      }}
                      onClose={() => setGhBranchOpen(false)}
                      onQueryChange={setGhQ}
                      onChange={(value) => {
                        setBranch(value)
                        if (ghBranchOpen) setGhBranchOpen(false)
                      }}
                    />

                    <WorkingSubdirectoryField value={agentDir} onChange={setAgentDir} />
                    <WorktreeField label={isolationMode} checked={worktree} onChange={setWorktree} />
                  </div>
                </div>
              )}

              {wsMode === 'github' && ghEnabled === false && (
                <>
                  <div className="fld desktop:col-span-2">
                    <label className="fldlbl" htmlFor={`${fid}-github-repository`}>
                      {t('githubRepository')}
                    </label>
                    <div className="inp relative min-w-0 pl-[10px]">
                      <span className="inline-flex min-w-0 flex-1 items-center gap-2">
                        <span className="imark h-4 w-4 border-0 bg-transparent">
                          <GithubMark color="var(--text-secondary)" />
                        </span>
                        <input
                          id={`${fid}-github-repository`}
                          className="mn min-w-0 flex-1 border-0 bg-transparent font-mono text-[12.5px] font-medium leading-normal text-(--text-primary) outline-none"
                          placeholder={t('repositoryPlaceholder')}
                          value={repo}
                          onChange={(e) => setRepo(e.target.value)}
                        />
                      </span>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-[14px] desktop:col-span-2 desktop:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_96px] desktop:gap-x-[14px]">
                    <WorkspaceBranchField
                      repositorySelected
                      value={branch}
                      branches={null}
                      open={false}
                      query=""
                      onToggle={() => undefined}
                      onClose={() => undefined}
                      onQueryChange={() => undefined}
                      onChange={setBranch}
                    />
                    <WorkingSubdirectoryField value={agentDir} onChange={setAgentDir} />
                    <WorktreeField label={isolationMode} checked={worktree} onChange={setWorktree} />
                  </div>
                </>
              )}

              {wsMode === 'gitlab' &&
                (gl.error ? (
                  <div className="font-sans text-[12px] font-normal leading-[1.5] text-(--status-error) desktop:col-span-2">
                    {t('errors.gitlabProjects', { error: gl.error })}
                  </div>
                ) : gl.loading ? (
                  <div className="desktop:col-span-2">
                    <LoadingState size={20} padding={16} />
                  </div>
                ) : glNoProjects ? (
                  <GitlabNoProjectsNotice
                    connected={gl.connected}
                    enabled={gl.enabled}
                    onConnect={() => void gl.connect()}
                    onSync={gl.reload}
                    syncing={gl.reloading}
                  />
                ) : (
                  <div className="grid grid-cols-1 gap-[14px] desktop:col-span-2 desktop:grid-cols-2 desktop:gap-x-7">
                    <GitlabProjectField
                      value={glPublicPath ?? glPicked?.projectPath ?? ''}
                      icon="book-bookmark"
                      loading={false}
                      open={glOpen}
                      query={glQ}
                      onToggle={() => {
                        setGlQ('')
                        setGlAccessOpen(false)
                        setGlOpen((value) => !value)
                      }}
                      onClose={() => setGlOpen(false)}
                      onQueryChange={setGlQ}
                      error={gl.provisionError ? `Couldn’t set up that project — ${gl.provisionError}` : undefined}
                    >
                      {glMatches.map((choice) => (
                        <GitlabProjectOption
                          key={choice.projectId}
                          choice={choice}
                          selected={glProject === choice.projectId}
                          busy={gl.provisioning === choice.projectId}
                          onSelect={() => void pickGlProject(choice)}
                        />
                      ))}
                      {/* A public project outside the managed set rides the anonymous arm (§7). */}
                      <PublicGitlabProjectOption
                        query={glQ}
                        choices={gl.choices}
                        onSelect={(path) => {
                          setGlPublicPath(path)
                          setGlProject('')
                          setGlOpen(false)
                          setGlAccessOpen(false)
                          setGlPush(false)
                          setBranch('')
                          setAgentDir('')
                        }}
                      />
                      {glMatches.length === 0 && !glQ.trim().includes('/') && (
                        <div className="fnohit">{t('workspace.noProjectsMatch', { query: glQ })}</div>
                      )}
                    </GitlabProjectField>

                    <RepositoryAccessField
                      repositorySelected={!!glProject || !!glPublicPath}
                      label={t('workspace.projectAccess')}
                      unselectedLabel={t('workspace.selectProjectFirst')}
                      writeDescription={t('workspace.gitlabWriteAccess')}
                      value={glPublicPath !== null ? 'read' : glPush ? 'write' : 'read'}
                      readOnly={glPublicPath !== null}
                      readOnlyNote={
                        glPublicPath !== null ? (
                          <span className="mt-[6px] inline-flex items-start gap-[6px] font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
                            <Icon name="info" size={13} className="mt-[1px] flex-none" />
                            {t('workspace.publicProjectReadOnly')}
                          </span>
                        ) : undefined
                      }
                      open={glAccessOpen}
                      onToggle={() => {
                        setGlOpen(false)
                        setGlAccessOpen((value) => !value)
                      }}
                      onClose={() => setGlAccessOpen(false)}
                      onChange={(value) => {
                        setGlPush(value === 'write')
                        setGlAccessOpen(false)
                      }}
                    />

                    <div className="grid grid-cols-1 gap-[14px] desktop:col-span-2 desktop:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_96px] desktop:gap-x-[14px]">
                      <WorkspaceBranchField
                        repositorySelected={!!glProject || !!glPublicPath}
                        unselectedLabel={t('workspace.pickProjectFirst')}
                        defaultBranchLabel={t('workspace.gitlabDefaultBranch')}
                        value={branch}
                        branches={null}
                        open={false}
                        query=""
                        onToggle={() => undefined}
                        onClose={() => undefined}
                        onQueryChange={() => undefined}
                        onChange={setBranch}
                      />
                      <WorkingSubdirectoryField value={agentDir} onChange={setAgentDir} />
                      <WorktreeField label={isolationMode} checked={worktree} onChange={setWorktree} />
                    </div>
                  </div>
                ))}

              {wsMode === 'gitea' &&
                (gt.error ? (
                  <div className="font-sans text-[12px] font-normal leading-[1.5] text-(--status-error) desktop:col-span-2">
                    {t('errors.giteaRepositories', { error: gt.error })}
                  </div>
                ) : gt.loading ? (
                  <div className="desktop:col-span-2">
                    <LoadingState size={20} padding={16} />
                  </div>
                ) : gtNoRepositories ? (
                  <GiteaNoRepositoriesNotice
                    connected={gt.connected}
                    enabled={gt.enabled}
                    integrationsHref={orgPath('/integrations')}
                    onSync={gt.reload}
                    syncing={gt.reloading}
                  />
                ) : (
                  <div className="grid grid-cols-1 gap-[14px] desktop:col-span-2 desktop:grid-cols-2 desktop:gap-x-7">
                    <GiteaRepositoryField
                      value={gtPicked?.repoPath ?? ''}
                      icon="book-bookmark"
                      loading={false}
                      open={gtOpen}
                      query={gtQ}
                      onToggle={() => {
                        setGtQ('')
                        setGtAccessOpen(false)
                        setGtOpen((value) => !value)
                      }}
                      onClose={() => setGtOpen(false)}
                      onQueryChange={setGtQ}
                    >
                      {gtMatches.map((choice) => (
                        <GiteaRepositoryOption
                          key={choice.repoId}
                          choice={choice}
                          selected={gtRepo === choice.repoId}
                          onSelect={() => pickGtRepository(choice)}
                        />
                      ))}
                      {gtMatches.length === 0 && (
                        <div className="fnohit">{t('workspace.noRepositoriesMatch', { query: gtQ })}</div>
                      )}
                    </GiteaRepositoryField>

                    <RepositoryAccessField
                      repositorySelected={!!gtRepo}
                      writeDescription={t('workspace.giteaWriteAccess')}
                      value={gtPush ? 'write' : 'read'}
                      open={gtAccessOpen}
                      onToggle={() => {
                        setGtOpen(false)
                        setGtAccessOpen((value) => !value)
                      }}
                      onClose={() => setGtAccessOpen(false)}
                      onChange={(value) => {
                        setGtPush(value === 'write')
                        setGtAccessOpen(false)
                      }}
                    />

                    <div className="grid grid-cols-1 gap-[14px] desktop:col-span-2 desktop:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_96px] desktop:gap-x-[14px]">
                      <WorkspaceBranchField
                        repositorySelected={!!gtRepo}
                        defaultBranchLabel={t('workspace.giteaDefaultBranch')}
                        value={branch}
                        branches={null}
                        open={false}
                        query=""
                        onToggle={() => undefined}
                        onClose={() => undefined}
                        onQueryChange={() => undefined}
                        onChange={setBranch}
                      />
                      <WorkingSubdirectoryField value={agentDir} onChange={setAgentDir} />
                      <WorktreeField label={isolationMode} checked={worktree} onChange={setWorktree} />
                    </div>
                  </div>
                ))}

              {wsMode === 'azure-devops' &&
                (az.error ? (
                  <AzureDevOpsRepositoryError picker={az} />
                ) : az.loading ? (
                  <div className="desktop:col-span-2">
                    <LoadingState size={20} padding={16} />
                  </div>
                ) : azNoRepositories ? (
                  <AzureDevOpsNoRepositoriesNotice
                    connected={az.connected}
                    enabled={az.enabled}
                    integrationsHref={orgPath('/integrations')}
                    onSync={az.reload}
                    syncing={az.reloading}
                  />
                ) : (
                  <div className="grid grid-cols-1 gap-[14px] desktop:col-span-2 desktop:grid-cols-2 desktop:gap-x-7">
                    <AzureDevOpsRepositoryField
                      value={azPicked?.repoPath ?? ''}
                      icon="book-bookmark"
                      loading={false}
                      open={azOpen}
                      query={azQ}
                      onToggle={() => {
                        setAzQ('')
                        setAzAccessOpen(false)
                        setAzOpen((value) => !value)
                      }}
                      onClose={() => setAzOpen(false)}
                      onQueryChange={setAzQ}
                      error={az.listError ? t('errors.azureDevOpsRepositories', { error: az.listError }) : undefined}
                      onRetry={az.reload}
                    >
                      {azMatches.map((choice) => (
                        <AzureDevOpsRepositoryOption
                          key={choice.repositoryId}
                          choice={choice}
                          selected={azRepo === choice.repositoryId}
                          onSelect={() => pickAzRepository(choice)}
                        />
                      ))}
                      {azMatches.length === 0 && (
                        <div className="fnohit">{t('workspace.noRepositoriesMatch', { query: azQ })}</div>
                      )}
                    </AzureDevOpsRepositoryField>

                    <RepositoryAccessField
                      repositorySelected={!!azRepo}
                      writeDescription={t('workspace.azureDevOpsWriteAccess')}
                      value={azPush ? 'write' : 'read'}
                      open={azAccessOpen}
                      onToggle={() => {
                        setAzOpen(false)
                        setAzAccessOpen((value) => !value)
                      }}
                      onClose={() => setAzAccessOpen(false)}
                      onChange={(value) => {
                        setAzPush(value === 'write')
                        setAzAccessOpen(false)
                      }}
                    />

                    <div className="grid grid-cols-1 gap-[14px] desktop:col-span-2 desktop:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_96px] desktop:gap-x-[14px]">
                      <WorkspaceBranchField
                        repositorySelected={!!azRepo}
                        defaultBranchLabel={t('workspace.azureDevOpsDefaultBranch')}
                        value={branch}
                        branches={null}
                        open={false}
                        query=""
                        onToggle={() => undefined}
                        onClose={() => undefined}
                        onQueryChange={() => undefined}
                        onChange={setBranch}
                      />
                      <WorkingSubdirectoryField value={agentDir} onChange={setAgentDir} />
                      <WorktreeField label={isolationMode} checked={worktree} onChange={setWorktree} />
                    </div>
                  </div>
                ))}

              {wsMode === 'giturl' && (
                <GitUrlTileFields
                  url={urlInput}
                  urlHint={urlTileHint}
                  branch={branch}
                  agentDir={agentDir}
                  worktree={worktree}
                  worktreeLabel={isolationMode}
                  onUrlChange={setUrlInput}
                  onBranchChange={setBranch}
                  onAgentDirChange={setAgentDir}
                  onWorktreeChange={setWorktree}
                />
              )}
            </div>
            <div className="mt-2 flex items-center gap-[6px] font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
              <Icon name="corner-down-right" size={13} />
              {modeHint}
            </div>
          </section>

          <section ref={sectionRef('access')} className="mt-5 border-t border-(--border-subtle) pt-5">
            <div className="font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">
              {t('sections.access')}
            </div>
            <div className="flex flex-col gap-[14px]">
              <div
                className="flex flex-col gap-5 rounded-lg border border-(--border-default) p-4"
                data-agent-sharing-fields=""
              >
                <AgentSharingFields value={sharing} editable onChange={setSharing} />
              </div>
              {/* Both directions, same cards as the Edit modal's Access section. */}
              <div className="fld">
                <span className="fldlbl">{t('agentVisibility')}</span>
                <div className="flex flex-col gap-3">
                  <AgentCallVisibility
                    variant="section"
                    direction="inbound"
                    mode={callPolicy}
                    selectedIds={allowedCallers}
                    peers={agents}
                    daemons={daemons}
                    groups={memberSets}
                    target={callVisibilityTarget}
                    onChange={(nextMode, nextSelected) => {
                      setCallPolicy(nextMode)
                      setAllowedCallers(nextSelected)
                    }}
                  />
                  <AgentCallVisibility
                    variant="section"
                    direction="outbound"
                    mode={outboundPolicy}
                    selectedIds={allowedTargets}
                    peers={agents}
                    daemons={daemons}
                    groups={memberSets}
                    target={callVisibilityTarget}
                    onChange={(nextMode, nextSelected) => {
                      setOutboundPolicy(nextMode)
                      setAllowedTargets(nextSelected)
                    }}
                  />
                </div>
              </div>
            </div>
            <div className="mt-[14px] flex items-center gap-2 rounded-md bg-(--surface-sunken) px-3 py-[11px] font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
              <Icon name="info" size={14} />
              {t('integrationAfterCreate')}
            </div>
          </section>

          <section ref={sectionRef('memory')} className="mt-5 border-t border-(--border-subtle) pt-5">
            <div className="font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">
              {t('sections.memory')}
            </div>
            <div className="mt-[13px] flex flex-col gap-[14px]">
              <div className="fld">
                <MemoryProviderPicker value={memoryProvider} onChange={setMemoryProvider} disabled={busy} />
              </div>
              {memoryProvider === 'external' && (
                <div className="flex flex-col gap-2">
                  <ExternalMemoryBindingFields value={externalMemory} onChange={setExternalMemory} disabled={busy} />
                  {!externalMemory.connectionId ? (
                    <div className="font-sans text-[12px] font-normal leading-normal text-(--red-600)" role="alert">
                      {t('externalMemoryRequired')}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </section>

          <section ref={sectionRef('secrets')} className="mt-5 border-t border-(--border-subtle) pt-5">
            {/* Org-wide "All agents" entries enroll at creation and win same-name collisions (organization-secrets-and-variables.md §3.4); the registry is owner-only, so state the rule rather than list entries. */}
            <div className="mb-[14px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
              {t('organizationSecretsHint')}
            </div>
            <EnvSecretsFields
              envRows={envRows}
              setEnvRows={setEnvRows}
              secretRows={secretRows}
              setSecretRows={setSecretRows}
            />
          </section>
        </div>
      </div>
      <div className="modalfoot">
        {err ? (
          <span className="mr-auto font-sans text-[12px] font-normal leading-normal text-(--status-error)">{err}</span>
        ) : blockerHint ? (
          <button
            type="button"
            className="mr-auto inline-flex cursor-pointer items-center gap-[6px] border-0 bg-transparent font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary) hover:text-(--text-secondary)"
            onClick={() => firstBlocker && goToSection(firstBlocker.id)}
          >
            <Icon name="circle-exclamation-point" size={13} color="var(--amber-500)" className="flex-none" />
            {blockerHint}
          </button>
        ) : null}
        <div className="flex-1" />
        <Button variant="ghost" onClick={onClose}>
          {t('cancel')}
        </Button>
        <Button
          disabled={
            busy ||
            !effectiveRuntime ||
            !modelSelectionValid ||
            (memoryProvider === 'external' && !externalMemory.connectionId)
          }
          onClick={submit}
        >
          <Icon name="bot" size={15} />
          {busy ? t('creating') : t('create')}
        </Button>
      </div>
    </>
  )
}
