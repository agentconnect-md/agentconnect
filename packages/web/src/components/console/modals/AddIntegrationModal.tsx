// No 'use client' here: rendered only by ModalProvider (the client boundary).

import { RadioGroup, RadioItem } from '@/components/ui/RadioGroup'
import { Field } from '@/components/ui/Field'
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import useSWR from 'swr'
import { useLocale, useTranslations } from 'next-intl'
import { isCodeHostProvider, type CodeHostProvider } from '@agentconnect.md/protocol/code-host'
import { MEETING_NOTICE_VERSION } from '@agentconnect.md/protocol/meetings'
import type { LarkFeishuTarget } from '@/components/LarkFeishuSwitcher'
import { ApiProtocolMark, GithubMark, LoadingState, MarkSlot, PlatformMark } from '@/components/marks'
import { Button, Icon } from '@/components/ui'
import { CopyButton } from '@/components/ui/CopyButton'
import { AnchoredFlyout } from '@/components/ui/AnchoredFlyout'
import { roveSearchList } from '@/lib/menu-keys'
import { AgentPicker } from '@/components/console/AgentPicker'
import { useAgentGithubAppDialog } from '@/components/console/GithubAppDialog'
import { GithubReviewSettings } from '@/components/console/GithubReviewSettings'
import { GiteaReviewSettings } from '@/components/console/GiteaReviewSettings'
import { GitlabReviewSettings } from '@/components/console/GitlabReviewSettings'
import { AzureDevOpsReviewSettings } from '@/components/console/AzureDevOpsReviewSettings'
import { IntegrationPlatformGroups, PLATFORM_TILE_WIDTH } from '@/components/console/IntegrationPlatformGroups'
import { GoogleMeetingAddPane } from '@/components/console/GoogleMeetingIntegration'
import { GOOGLE_MEETING } from '@/lib/meeting-integration'
import {
  AzureDevOpsNoRepositoriesNotice,
  AzureDevOpsRepositoryField,
  AzureDevOpsRepositoryOption,
  GithubConnectedBanner,
  GithubPrivateReposNotice,
  GiteaNoRepositoriesNotice,
  GiteaRepositoryField,
  GiteaRepositoryOption,
  GitlabNoProjectMatch,
  GitlabNoProjectsNotice,
  GitlabProjectField,
  GitlabProjectOption,
  REPOSITORY_ACCESS_BADGE
} from '@/components/console/WorkspaceFormFields'
import type {
  WebWizardTransport,
  WizardFooterState,
  WizardHost,
  WizardIdentityChromeState,
  WizardReuseContext
} from '@/components/console/platforms/contract'
import { useDeploymentConfig } from '@/components/console/platforms/deployment-config'
import {
  footerView as toFooterView,
  identityChromeView as toIdentityChromeView,
  sameFooterView,
  sameIdentityChromeView,
  type FooterView,
  type IdentityChromeView
} from '@/components/console/platforms/publish'
import { platformRegistry, platformSharingChoosable } from '@/components/console/platforms/registry'
import { BOT_PLATFORMS, isCoreTriggerKind } from '@/components/console/platforms/host-projections'
import { useOfferedPlatform } from '@/components/console/platforms/offered'
import { agentCapabilitySource, agentLabel, MOCK_MODE, workspaceSourceOf, type Agent } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { useOrgs } from '@/lib/org-context'
import { useProfile } from '@/lib/profile'
import { consoleKeys } from '@/lib/swr-keys'
import {
  addAgentApi,
  fetchAgentMeetingIntegration,
  putAgentMeetingIntegration,
  type MeetingJoinMode,
  creatorLabel,
  fetchAgentApiEntries,
  fetchAgentHooks,
  fetchAgentInstallations,
  fetchAgentRepos,
  repoAuthProvider,
  fetchGithubInstallationRepo,
  fetchGithubInstallations,
  githubInstallUrlFor,
  fetchGithubRepoRoster,
  invalidateGithubRepoRosterCache,
  syncGithubInstallations,
  updateAgentInstallation,
  updateAgentRepo,
  type AgentApiProtocol,
  type CreatedHookDto,
  type GithubInstallationDto,
  type GithubRepoDto,
  type RepoAccess
} from '@/lib/api'
import { availableApiProtocols, ahpDeploymentAccess, apiProtocolLabel } from '@/lib/agent-api'
import { CODE_HOST_PROJECTION } from '@/lib/code-hosts'
import { docsPageUrl } from '@/lib/help-links'
import EditWorkspaceModal from './EditWorkspaceModal'
import { LabelFilterField } from '@/components/console/LabelFilterField'
import { HEADLESS, targetInput, TargetChannelField, type Target } from '@/components/console/TargetChannelField'
import {
  GH_DEFAULT_FAMILIES,
  GH_FAMILIES,
  GH_TRIGGER_LABEL,
  famCovered,
  githubDefaultTriggerMode,
  githubFamilyCarriesReviews,
  githubFamilySubscription,
  githubMentionUsage,
  githubTriggerTooltip,
  type GhFamily,
  type GhTriggerMode
} from '@/lib/github-events'
import {
  GL_DEFAULT_FAMILIES,
  GL_FAMILIES,
  GL_TRIGGER_LABEL,
  gitlabDefaultTriggerMode,
  gitlabFamCovered,
  gitlabFamilyCarriesReviews,
  gitlabFamilySubscription,
  gitlabMentionUsage,
  gitlabTriggerTooltip,
  type GlFamily,
  type GlTriggerMode
} from '@/lib/gitlab-events'
import {
  GT_DEFAULT_FAMILIES,
  GT_FAMILIES,
  GT_TRIGGER_LABEL,
  giteaDefaultTriggerMode,
  giteaFamCovered,
  giteaFamilyCarriesReviews,
  giteaFamilySubscription,
  giteaMentionUsage,
  giteaTriggerTooltip,
  type GtFamily,
  type GtTriggerMode
} from '@/lib/gitea-events'
import { matchGiteaRepositories, type GiteaRepositoryChoice } from '@/lib/gitea-repositories'
import {
  AZ_DEFAULT_FAMILIES,
  AZ_FAMILIES,
  AZ_TRIGGER_LABEL,
  azureDevOpsDefaultTriggerMode,
  azureDevOpsFamCovered,
  azureDevOpsFamilyCarriesReviews,
  azureDevOpsFamilySubscription,
  azureDevOpsMentionUsage,
  azureDevOpsTriggerTooltip,
  type AzFamily,
  type AzTriggerMode
} from '@/lib/azure-devops-events'
import { matchAzureDevOpsRepositories, type AzureDevOpsRepositoryChoice } from '@/lib/azure-devops-repositories'
import { useAzureDevOpsRepositories } from '@/lib/use-azure-devops-repositories'
import { AzureDevOpsRepositoryError } from '../AzureDevOpsRepositoryError'
import { matchGitlabProjects, type GitlabProjectChoice } from '@/lib/gitlab-projects'
import { useGiteaRepositories } from '@/lib/use-gitea-repositories'
import { useGitlabProjects } from '@/lib/use-gitlab-projects'
import {
  effectiveRepoAccess,
  findGithubRepoAuthorization,
  hasChecksWritePermission,
  hasPullRequestsReadPermission,
  hasPullRequestsWritePermission,
  installationForRepo,
  installationGrantAccess,
  isWorkspaceRepo,
  repoAccessSatisfies,
  requiredRepoAccess,
  type HookReportingMode,
  type HookReviewPolicy
} from '@/lib/github-review-settings'
import { githubHookScopeKey, installationScopeAccount, installationScopeKey } from '@/lib/github-hook-scope'
import { DialogHeader } from '@/components/ui/Dialog'

// THE HOST CHASSIS (integration-plugin-architecture.md §10). What lives here is
// everything a platform CANNOT own: the picker tiles and their daemon-capability
// gate, the existing/create mode cards, the generic free-bot reuse list, the
// share toggle, the error banner, the footer, and the two CORE trigger
// sections — webhook and github, which mint an inbound hook rather than a bot
// identity and are therefore fragments of the chassis, not platform modules.
//
// Each chat platform's create pane is a fragment behind `WizardHost`
// (`components/console/platforms/<id>/`). The chassis knows no platform name
// except where §5 manifest data has nowhere else to live yet (the picker labels
// and the Lark/Feishu region switcher — see D2 in the contract); the tile lists
// themselves are registry projections in `platforms/host-projections.ts`.

/**
 * One picker choice: a chat-platform id the registry knows, or one of the two
 * CORE trigger kinds. `webhook` and `github` are not bot platforms — picking
 * either mints an inbound trigger (a hook) instead of installing a bot
 * identity: webhook is agent-fired-by-URL, github subscribes a repo's
 * issue/PR/commit events. Both live on the relay pool, so neither is gated by
 * the daemon's adapter capabilities.
 *
 * OPEN by design (audit §10.6 F15). This was a closed union of the four chat
 * ids plus the two trigger kinds, and the registry-derived tile list was CAST
 * into it — a type asserting a platform set the runtime no longer has, which is
 * the one thing the registry was made the single authority for. It is widened
 * rather than GENERATED from the registry because generating it would mean
 * re-closing an axis the contract deliberately keeps open: `platformId` is a
 * `string` that is "never parsed", `WebPlatformRegistry.ids()` answers
 * `readonly string[]`, and every host lookup over it is total by construction.
 * A literal union would additionally have to survive the registry's erasure of
 * its modules to one homogeneous array — the same erasure that already defeated
 * the `TCardState` parameter (see `WebBotSettingsFragments` in the contract).
 * Nothing reads this type to DECIDE anything; every consumer compares to a
 * literal or asks the registry, and both still work on a string.
 */
export type Platform = string
export type FeishuRegion = LarkFeishuTarget

// What a subscription on each code host does, in that host's own subject vocabulary.
const CODE_HOST_SUBSCRIPTION_HINT: Record<CodeHostProvider, string> = {
  github: 'Matching events run the agent in a session and reply on the same PR, issue or commit thread.',
  gitlab: 'Matching events run the agent in a session and reply on the same issue, merge request or push thread.',
  gitea: 'Matching events run the agent in a session and reply on the same issue, pull request or push thread.',
  'azure-devops': 'Matching events run the agent in a session and reply on the same pull request.'
}

const WEBHOOK_DOCS_PATH = 'connect-automate/triggers-automation/webhooks'

type GithubRepoChoice = GithubRepoDto & { installationId: string }

/** One cadence choice offered inside a family card. */
interface TriggerTile<M extends string> {
  mode: M
  label: string
  desc: string
}

/** The cadences each GitHub subject offers, worded for that subject — the same three on every
 *  thread family; a triaging agent narrows an any-update row with the label filter beneath. */
const GH_TRIGGER_TILES: Partial<Record<GhFamily, TriggerTile<GhTriggerMode>[]>> = {
  pull_request: [
    // Subtitles promise only what the ingress admits: ready-for-review and
    // submitted formal reviews are deliberately silent there.
    { mode: 'first', label: GH_TRIGGER_LABEL.first, desc: 'A new PR is opened' },
    { mode: 'every', label: GH_TRIGGER_LABEL.every, desc: 'Every new commit or reply' },
    { mode: 'mention', label: GH_TRIGGER_LABEL.mention, desc: 'Only when the agent is @-mentioned' }
  ],
  issues: [
    { mode: 'first', label: GH_TRIGGER_LABEL.first, desc: 'A new issue is filed' },
    { mode: 'every', label: GH_TRIGGER_LABEL.every, desc: 'Every update or reply' },
    { mode: 'mention', label: GH_TRIGGER_LABEL.mention, desc: 'Only when the agent is @-mentioned' }
  ],
  // A deployment has no thread: nobody opens or @-mentions in it, so two cadences, worded for it.
  deployment: [
    { mode: 'first', label: 'created', desc: 'A deployment is created' },
    { mode: 'every', label: 'any status', desc: 'Every status it reports — in progress, success, failure' }
  ],
  release: [
    { mode: 'first', label: 'published', desc: 'A release or prerelease is published' },
    { mode: 'every', label: GH_TRIGGER_LABEL.every, desc: 'Every publish, edit or unpublish' }
  ]
}

/** The GitLab cadences — the same three, worded for a merge request. */
const GL_TRIGGER_TILES: Partial<Record<GlFamily, TriggerTile<GlTriggerMode>[]>> = {
  merge_request: [
    // Same honesty rule: draft/ready flips are dropped by ingress normalization.
    { mode: 'first', label: GL_TRIGGER_LABEL.first, desc: 'A new MR is opened' },
    { mode: 'every', label: GL_TRIGGER_LABEL.every, desc: 'Every new commit or reply' },
    { mode: 'mention', label: GL_TRIGGER_LABEL.mention, desc: 'Only when the agent is @-mentioned' }
  ],
  issues: [
    { mode: 'first', label: GL_TRIGGER_LABEL.first, desc: 'A new issue is filed' },
    { mode: 'every', label: GL_TRIGGER_LABEL.every, desc: 'Every update or comment' },
    { mode: 'mention', label: GL_TRIGGER_LABEL.mention, desc: 'Only when the agent is @-mentioned' }
  ],
  // GitLab names no actor on a release, so its publish is the one cadence the console offers.
  release: [{ mode: 'first', label: 'published', desc: 'A release is published' }]
}

/** Gitea's cadences — the same three, worded for a pull request. */
const GT_TRIGGER_TILES: Partial<Record<GtFamily, TriggerTile<GtTriggerMode>[]>> = {
  merge_request: [
    // Same honesty rule: draft/ready flips are dropped by ingress normalization.
    { mode: 'first', label: GT_TRIGGER_LABEL.first, desc: 'A new PR is opened' },
    { mode: 'every', label: GT_TRIGGER_LABEL.every, desc: 'Every new commit, reply or review' },
    { mode: 'mention', label: GT_TRIGGER_LABEL.mention, desc: 'Only when the agent is @-mentioned' }
  ],
  issues: [
    { mode: 'first', label: GT_TRIGGER_LABEL.first, desc: 'A new issue is filed' },
    { mode: 'every', label: GT_TRIGGER_LABEL.every, desc: 'Every update or comment' },
    { mode: 'mention', label: GT_TRIGGER_LABEL.mention, desc: 'Only when the agent is @-mentioned' }
  ],
  release: [
    { mode: 'first', label: 'published', desc: 'A release or prerelease is published' },
    { mode: 'every', label: GT_TRIGGER_LABEL.every, desc: 'Every publish or edit' }
  ]
}

/** Azure DevOps's cadences — the same three, worded for a pull request (azure-devops-integration.md §11.4). */
const AZ_TRIGGER_TILES: Partial<Record<AzFamily, TriggerTile<AzTriggerMode>[]>> = {
  merge_request: [
    { mode: 'first', label: AZ_TRIGGER_LABEL.first, desc: 'A new PR is opened' },
    { mode: 'every', label: AZ_TRIGGER_LABEL.every, desc: 'Every new commit, reviewer request or comment' },
    { mode: 'mention', label: AZ_TRIGGER_LABEL.mention, desc: 'Only when the agent is @-mentioned' }
  ]
}

/**
 * "Listen for": one full-width card per subject family. Unchecked it is a slim
 * row — glyph, name, checkbox. Checked, that row becomes the card's tinted
 * header band and the body opens beneath it with the subject's own "Trigger
 * when" tiles, plus whatever else rides that subject (the review format, on the
 * change-proposal family). A code-host hook row is (agent, repo, family) and
 * carries its own cadence, so one wizard pass can watch PRs on every update and
 * issues on a label. A family the picked repository already watches is not on
 * offer — its row is inert and says so.
 */
function FamilyCards<F extends string, M extends string>({
  families,
  tilesOf,
  takenOf,
  onOf,
  onToggle,
  modeOf,
  onPick,
  familyAttr,
  triggerAttr,
  titleOf,
  bodyExtra
}: {
  families: readonly { fam: F; pill: string; icon: string; label: string }[]
  tilesOf: (fam: F) => readonly TriggerTile<M>[]
  takenOf: (fam: F) => boolean
  onOf: (fam: F) => boolean
  onToggle: (fam: F) => void
  modeOf: (fam: F) => M
  onPick: (fam: F, mode: M) => void
  familyAttr: 'data-github-family' | 'data-gitlab-family' | 'data-gitea-family' | 'data-azure-devops-family'
  triggerAttr: 'data-github-trigger' | 'data-gitlab-trigger' | 'data-gitea-trigger' | 'data-azure-devops-trigger'
  /** Hover copy that goes BEYOND the tile's own subtitle, which the user can already read. */
  titleOf: (mode: M, fam: F) => string
  bodyExtra?: (fam: F) => ReactNode
}) {
  const t = useTranslations('Integrations.dialog')
  return (
    <>
      <div className="fldlbl mb-2">{t('listenFor')}</div>
      <div className="mb-4 flex flex-col gap-[9px]">
        {families.map((row) => {
          const taken = takenOf(row.fam)
          const on = !taken && onOf(row.fam)
          const active = modeOf(row.fam)
          const extra = on ? bodyExtra?.(row.fam) : null
          return (
            <div
              key={row.fam}
              className={`overflow-hidden rounded-[9px] border ${
                on ? 'border-(--border-strong) bg-(--surface-hover)' : 'border-(--border-default)'
              }`}
            >
              <div
                {...{ [familyAttr]: row.fam }}
                aria-disabled={taken}
                title={taken ? 'Already watched — change its trigger on the agent page' : undefined}
                className={`flex min-w-0 items-center gap-[9px] px-3 py-[10px] ${
                  taken ? 'cursor-default opacity-55' : 'cursor-pointer'
                } ${on ? 'bg-(--surface-hover)' : 'bg-(--surface-card)'}`}
                onClick={() => {
                  if (!taken) onToggle(row.fam)
                }}
              >
                <Icon
                  name={row.icon}
                  size={16}
                  color={on ? 'var(--brand)' : 'var(--text-tertiary)'}
                  className="flex-none"
                />
                <span className="min-w-0 flex-1 truncate font-sans text-[12.5px] font-semibold leading-normal">
                  {row.label}
                </span>
                {taken && (
                  <span className="flex-none font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
                    {t('alreadyWatched')}
                  </span>
                )}
                <span
                  className={`flex h-[18px] w-[18px] flex-none items-center justify-center rounded-[5px] border-[1.5px] ${
                    on ? 'border-(--brand) bg-(--brand)' : 'border-(--border-default) bg-(--surface-card)'
                  }`}
                >
                  {on && <Icon name="check" size={12} color="#fff" />}
                </span>
              </div>
              {on && (
                <div className="flex flex-col gap-3 border-t border-(--border-strong) bg-(--surface-card) px-3 py-3">
                  <div>
                    <div className="fldlbl mb-2">{t('triggerWhen')}</div>
                    <RadioGroup
                      value={active ?? null}
                      // One column per tile: a one- or two-cadence subject must not leave a hole in a 3-up grid.
                      className={`grid grid-cols-1 gap-2 ${
                        tilesOf(row.fam).length === 1
                          ? ''
                          : tilesOf(row.fam).length === 2
                            ? 'desktop:grid-cols-2'
                            : 'desktop:grid-cols-3'
                      }`}
                      aria-label={t('triggerFor', { subject: row.pill })}
                    >
                      {tilesOf(row.fam).map((tile) => {
                        const picked = tile.mode === active
                        return (
                          <RadioItem
                            value={tile.mode}
                            key={tile.mode}
                            {...{ [triggerAttr]: `${row.fam}:${tile.mode}` }}
                            title={titleOf(tile.mode, row.fam)}
                            className={`flex min-w-0 cursor-pointer items-start gap-[9px] rounded-[9px] border px-3 py-[10px] text-left ${
                              picked
                                ? 'border-(--border-strong) bg-(--surface-hover)'
                                : 'border-(--border-default) bg-(--surface-card)'
                            }`}
                            onClick={() => onPick(row.fam, tile.mode)}
                          >
                            <span
                              className={`mt-[1px] flex h-4 w-4 flex-none items-center justify-center rounded-full border-[1.5px] bg-(--surface-card) ${
                                picked ? 'border-(--border-strong) bg-(--surface-hover)' : 'border-(--border-default)'
                              }`}
                            >
                              {picked && <span className="h-2 w-2 rounded-full bg-(--brand)" />}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block font-sans text-[12.5px] font-semibold leading-normal">
                                {tile.label}
                              </span>
                              <span className="mt-[2px] block font-sans text-[11.5px] font-normal leading-[1.4] text-(--text-tertiary)">
                                {tile.desc}
                              </span>
                            </span>
                          </RadioItem>
                        )
                      })}
                    </RadioGroup>
                  </div>
                  {extra && <div className="border-t border-(--border-subtle) pt-3">{extra}</div>}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </>
  )
}

// "12d ago" for the freed-bot sub-line; null ⇒ the bot was never installed.
function fmtAgo(iso: string | null): string {
  if (!iso) return 'never used'
  const ms = Date.now() - new Date(iso).getTime()
  const min = Math.max(1, Math.round(ms / 60_000))
  if (min < 60) return `last used ${min}m ago`
  const h = Math.round(min / 60)
  if (h < 24) return `last used ${h}h ago`
  return `last used ${Math.round(h / 24)}d ago`
}

// The copy-paste test delivery shown once a webhook is created. The body follows
// the payload-is-the-message convention (a `message` field speaks for the caller);
// the X-AC-Signature is the REAL HMAC of exactly this body, so the command runs
// as-is.
const DEFAULT_HOOK_TEST_MESSAGE = 'Reply with a one-line hello. This is a test delivery.'

function hookTestBody(message: string): string {
  return JSON.stringify({ message })
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

/** HMAC-SHA256 hex via WebCrypto (available on https + localhost, where the console runs). */
async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign'
  ])
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(body))
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('')
}

function hookTestCurl(url: string, sig: string | null, body: string, requiresSignature: boolean): string {
  return [
    `curl -X POST ${url} \\`,
    `  -H 'Content-Type: application/json' \\`,
    ...(requiresSignature ? [`  -H 'X-AC-Signature: sha256=${sig ?? '<calculating>'}' \\`] : []),
    `  -d ${shellSingleQuote(body)}`
  ].join('\n')
}

// The integration is owned by one agent; that agent's daemon opens the connection.
// Reached from an agent (its row / detail page) the agent is FIXED and no picker
// renders — `agentChoices` is undefined there, and that arm must stay that way.
// Reached from the Integrations page there is no implied agent, so the caller
// (`AddIntegrationForOrgModal`) passes the roster and owns the selection.
// `initialPlatform` lets a caller land on a specific pane (the GitHub group
// card's "Add repository" — adding a repo, not a bot).
export default function AddIntegrationModal({
  agent,
  agentChoices,
  onPickAgent,
  initialPlatform,
  initialFeishuRegion,
  onCompleted,
  onFailed,
  onClose
}: {
  agent: Agent
  /** Present ONLY when the dialog was opened without an agent in hand. */
  agentChoices?: Agent[]
  onPickAgent?: (agentId: string) => void
  initialPlatform?: Platform
  initialFeishuRegion?: FeishuRegion
  onCompleted?: (summary: string) => void
  /** Why a submitted create did not land — a native card must report a failure as well as a save. */
  onFailed?: (message: string) => void
  onClose: () => void
}) {
  const fid = useId()
  const t = useTranslations('Integrations.dialog')
  const meetT = useTranslations('Integrations.googleMeeting')
  const tWorkspaceEdit = useTranslations('Agents.workspaceEdit')
  // The platform-module hints name their key in full (`Integrations.dialog.platformHints.*`),
  // so they resolve through an unscoped translator rather than the one above.
  const hintsT = useTranslations()
  const {
    createIntegration,
    bots,
    createHook,
    createGithubHook,
    createGiteaHook,
    createGitlabHook,
    createAzureDevOpsHook,
    daemons,
    daemonsLoading,
    memberSets,
    refresh,
    updateAgent
  } = useConsoleData()
  const { me } = useProfile()
  const [platform, setPlatform] = useState<Platform>(initialPlatform ?? 'slack')
  // The caller's platform until the member picks one: its offer may be read after the first render fell back to another.
  const preselect = useRef(initialPlatform)
  // Each regional platform's pick, host state because its PICKER TILE hosts the switch and callers preselect Feishu's.
  const [regionPicks, setRegionPicks] = useState<Record<string, string>>(
    initialFeishuRegion ? { feishu: initialFeishuRegion } : {}
  )
  const locale = useLocale()
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  // Synchronous re-entry guard for the chassis's own async actions (webhook,
  // github, reuse). `saving` state can't do this — it commits on the NEXT
  // render, so a fast double-click fires two calls in the same tick. Each
  // platform fragment keeps its own guard for its own flows.
  const busyRef = useRef(false)

  // Webhook path: the form, then the created row. HMAC is an optional second
  // factor; when selected, the row carries the ONE-TIME signing-secret echo.
  // Once created the platform is locked so the completed hook is not orphaned.
  const [hookName, setHookName] = useState('')
  const [hookSessionMode, setHookSessionMode] = useState<'perDelivery' | 'perSubject' | 'shared'>('perDelivery')
  const [hookHmac, setHookHmac] = useState(false)
  const [hookInstructions, setHookInstructions] = useState('')
  const [hookTarget, setHookTarget] = useState<Target>(HEADLESS)
  const [createdHook, setCreatedHook] = useState<CreatedHookDto | null>(null)
  const [hookTestMessage, setHookTestMessage] = useState(DEFAULT_HOOK_TEST_MESSAGE)
  const hookMessageRef = useRef<HTMLTextAreaElement | null>(null)
  // The real signature for the test-delivery snippet, computed client-side from
  // the one-time secret (WebCrypto is async — null until it lands / unavailable).
  const [testSig, setTestSig] = useState<{ body: string; hex: string } | null>(null)

  // GitHub path (design: repo selector + "Listen for" event rows). The
  // installations probe doubles as the enabled-probe; repository pages render
  // progressively and filter client-side (same contract as Add-agent).
  const [gh, setGh] = useState<{ enabled: boolean; installations: GithubInstallationDto[] } | null>(null)
  // The App the agent works through; a switch from this modal reloads the picker with that App's installations.
  const [githubAppId, setGithubAppId] = useState<string | null>(agent.githubAppId ?? null)
  // Editors opened from here act through the App the agent works through now, even after a switch made here.
  const appAgent = useMemo(() => ({ ...agent, githubAppId }), [agent, githubAppId])
  const [ghRepos, setGhRepos] = useState<GithubRepoChoice[] | null>(null)
  const [ghReposNonce, setGhReposNonce] = useState(0)
  // At least one installation's roster failed to load — the list may be
  // incomplete, which must not read as "no repositories".
  const [ghReposError, setGhReposError] = useState<'failed' | null>(null)
  const [ghPrivateReposHidden, setGhPrivateReposHidden] = useState(false)
  const [ghRepoPick, setGhRepoPick] = useState<string | null>(
    agent.workspace.mode === 'git' && workspaceSourceOf(agent.workspace) === 'github' ? agent.workspace.repo : null
  )
  const [ghRepoOpen, setGhRepoOpen] = useState(false)
  const [ghQ, setGhQ] = useState('')
  const toggleGhRepo = () => {
    setGhQ('')
    setGhRepoOpen((v) => !v)
  }
  const [ghExactRepoLoading, setGhExactRepoLoading] = useState(false)
  const [ghFams, setGhFams] = useState<Set<GhFamily>>(new Set(GH_DEFAULT_FAMILIES))
  // Cadence is per SUBJECT — one hook row per family, each with its own trigger.
  // Unset ⇒ that family's default, so a newly ticked family needs no seeding here.
  const [ghModes, setGhModes] = useState<Partial<Record<GhFamily, GhTriggerMode>>>({})
  const ghModeOf = (fam: GhFamily): GhTriggerMode => ghModes[fam] ?? githubDefaultTriggerMode(fam)
  // The label filter is per subject too; unset ⇒ any label.
  const [ghLabels, setGhLabels] = useState<Partial<Record<GhFamily, string[]>>>({})
  const [ghReviewPolicy, setGhReviewPolicy] = useState<HookReviewPolicy>('full')
  const [ghReportingMode, setGhReportingMode] = useState<HookReportingMode>('check')
  const [ghSyncing, setGhSyncing] = useState(false)
  const [ghAccessSaving, setGhAccessSaving] = useState(false)
  const [ghWorkspaceAccessOverride, setGhWorkspaceAccessOverride] = useState<'write' | null>(null)
  // What this agent ALREADY watches is per (repo, FAMILY) now — one row covers
  // one subject, so a repo may be watched for PRs and still free for issues.
  // Offered rows are disabled only once every offered family is taken (the CP
  // 409s a duplicate family as the backstop).
  const { activeOrg, orgPath, myRole } = useOrgs()
  // An installation-wide trigger needs the installation grant, which only an organization owner writes.
  const isOwner = myRole === 'owner'
  const agentHooksKey = consoleKeys.agentHooks(activeOrg?.id, agent.id)
  const { data: agentHooksData, mutate: mutateAgentHooks } = useSWR(agentHooksKey, ([, orgId, , agentId]) =>
    fetchAgentHooks(agentId, orgId)
  )
  // API path: the protocol picked, and the ones this agent already has.
  const [apiPick, setApiPick] = useState<AgentApiProtocol | null>(null)
  const { data: apiEntries, mutate: mutateApiEntries } = useSWR(
    platform === 'api' ? consoleKeys.agentApi(activeOrg?.id, agent.id) : null,
    ([, orgId, , agentId]) => fetchAgentApiEntries(agentId, orgId)
  )
  const apiAdded = new Set<string>((apiEntries ?? []).map((e) => e.protocol))
  // Google Meeting path: how the bot joins and the notice, confirmed in the pane before it is added.
  const [meetJoinMode, setMeetJoinMode] = useState<MeetingJoinMode>('account')
  const [meetAccepted, setMeetAccepted] = useState(false)
  const {
    data: meetIntegration,
    error: meetIntegrationError,
    mutate: mutateMeetIntegration
  } = useSWR(
    platform === GOOGLE_MEETING ? consoleKeys.agentMeetingIntegration(activeOrg?.id, agent.id) : null,
    ([, orgId, , agentId]) => fetchAgentMeetingIntegration(agentId, orgId)
  )
  // Add only once the lookup has confirmed there is none: PUT would otherwise change an existing join mode.
  const meetState: 'checking' | 'failed' | 'absent' | 'added' | 'notIncluded' = meetIntegrationError
    ? 'failed'
    : meetIntegration === undefined
      ? 'checking'
      : meetIntegration.integration !== null
        ? 'added'
        : meetIntegration.included === false
          ? 'notIncluded'
          : 'absent'
  // Until one is picked, the first available protocol the agent has not added yet is selected.
  const apiOffered = availableApiProtocols()
    .filter((p) => p.available)
    .map((p) => p.id as AgentApiProtocol)
  const apiProtocol =
    apiPick && !apiAdded.has(apiPick) ? apiPick : (apiOffered.find((id) => !apiAdded.has(id)) ?? apiOffered[0]!)
  const watchedGhFamilies = useMemo(() => {
    const byRepo = new Map<string, Set<GhFamily>>()
    for (const h of agentHooksData ?? []) {
      const scope = githubHookScopeKey(h)
      if (h.kind !== 'github' || !scope) continue
      const key = scope.toLowerCase()
      const taken = byRepo.get(key) ?? new Set<GhFamily>()
      // A null-family legacy row still blocks every family its events cover.
      for (const { fam } of GH_FAMILIES) {
        if (h.family ? h.family === fam : famCovered(h.events, fam)) taken.add(fam)
      }
      byRepo.set(key, taken)
    }
    return byRepo
  }, [agentHooksData])
  const repoFullyWatched = (repo: string) => {
    const taken = watchedGhFamilies.get(repo.toLowerCase())
    return !!taken && GH_FAMILIES.every(({ fam }) => taken.has(fam))
  }
  const ghPickedWatched = (ghRepoPick && watchedGhFamilies.get(ghRepoPick.toLowerCase())) || new Set<GhFamily>()
  const ghRepoAlreadyWatched = !!ghRepoPick && repoFullyWatched(ghRepoPick)
  // A family already watched on the picked repo is not selectable, so the
  // enablement, the review gating and the create loop all read this set.
  const ghSelectedFams = GH_FAMILIES.map(({ fam }) => fam).filter((fam) => ghFams.has(fam) && !ghPickedWatched.has(fam))
  // Reviews and Checks ride the pull-request row only; an issues-only pick drops them.
  const ghPrSelected = ghSelectedFams.includes('pull_request')
  const ghEffectiveReviewPolicy: HookReviewPolicy = ghPrSelected ? ghReviewPolicy : 'off'
  const ghEffectiveReportingMode: HookReportingMode = ghPrSelected ? ghReportingMode : 'off'
  // Multi-repo design decision 6 + issue #457 UX layer: a github hook may only
  // watch the agent's workspace repo or an explicitly authorized one (the CP
  // 409s anything else). The picker lists ALL App-visible repos and guides the
  // user to authorize an unpicked one inline. Scratch workspaces have no
  // implicit repo and use this explicit allowlist for every GitHub repo. A
  // manual GitHub workspace remains limited to its own repo.
  const wsRepo =
    agent.workspace.mode === 'git' && workspaceSourceOf(agent.workspace) === 'github' ? agent.workspace.repo : null
  const isGithubAppWs = agent.workspace.mode === 'git' && agent.workspace.provider === 'github'
  const canAuthorizeAdditionalRepos = isGithubAppWs || agent.workspace.mode === 'scratch'
  const agentReposKey = consoleKeys.agentRepos(activeOrg?.id, agent.id)
  const { data: agentReposData, mutate: mutateAgentRepos } = useSWR(agentReposKey, ([, orgId, , agentId]) =>
    fetchAgentRepos(agentId, orgId)
  )
  const authorizedRepos = useMemo(() => agentReposData ?? [], [agentReposData])
  // A repository its owner's installation grant covers is authorized too (decision 10); explicit rows keep their tier.
  const agentGrantsKey = consoleKeys.agentInstallations(activeOrg?.id, agent.id)
  const {
    data: agentGrantsData,
    error: agentGrantsError,
    mutate: mutateAgentGrants
  } = useSWR(agentGrantsKey, ([, orgId, , agentId]) => fetchAgentInstallations(agentId, orgId))
  const installationGrants = useMemo(() => agentGrantsData ?? [], [agentGrantsData])
  // An `owner/*` pick watches every repository of that account's installation.
  const ghPickAccount = installationScopeAccount(ghRepoPick)
  const ghPickGrant = ghPickAccount
    ? installationGrants.find(
        (grant) => grant.provider === 'github' && grant.accountLogin.toLowerCase() === ghPickAccount.toLowerCase()
      )
    : undefined
  const canEditAgent = agent.canEdit
  // Non-null ⇒ the unified workspace dialog is open at repository
  // authorization, prefilled with this owner/repo + minimum required tier.
  const [authRepoFor, setAuthRepoFor] = useState<{ repo?: string; installationId?: number; access: RepoAccess } | null>(
    null
  )
  const ghSelectedRepo = ghRepos?.find((repo) => repo.fullName.toLowerCase() === ghRepoPick?.toLowerCase())
  const ghSelectedAuthorization = findGithubRepoAuthorization(authorizedRepos, ghSelectedRepo?.repoId, ghRepoPick)
  const ghSelectedIsWorkspace = isWorkspaceRepo({
    repoId: ghSelectedRepo?.repoId,
    repoFullName: ghRepoPick,
    workspace: agent.workspace
  })
  const resolvedGhRepoAccess = effectiveRepoAccess({
    repoId: ghSelectedRepo?.repoId,
    repoFullName: ghRepoPick,
    workspace: agent.workspace,
    authorizations: authorizedRepos,
    installationGrants
  })
  const ghSelectedGrantCovered = installationGrantAccess(ghRepoPick, installationGrants) !== 'none'
  const ghRepoAccess =
    ghSelectedIsWorkspace && ghWorkspaceAccessOverride ? ghWorkspaceAccessOverride : resolvedGhRepoAccess
  const ghNeededAccess = requiredRepoAccess({
    reviewPolicy: ghEffectiveReviewPolicy,
    reportingMode: ghEffectiveReportingMode
  })
  const ghSelectedInstallation =
    gh?.installations.find((installation) => installation.id === ghSelectedRepo?.installationId) ??
    installationForRepo(ghRepoPick, gh?.installations ?? [])
  // Teams exist only under an organization, so a personal installation gets no team form.
  const ghTeamOwner =
    ghSelectedInstallation?.accountType === 'Organization' ? ghSelectedInstallation.accountLogin : null
  const ghReviewSettingsBlocked =
    !!ghRepoPick &&
    (!repoAccessSatisfies(ghRepoAccess, ghNeededAccess) ||
      (ghEffectiveReviewPolicy !== 'off' && !hasPullRequestsWritePermission(ghSelectedInstallation)) ||
      (ghEffectiveReportingMode === 'check' &&
        (!hasChecksWritePermission(ghSelectedInstallation) || !hasPullRequestsReadPermission(ghSelectedInstallation))))

  // GitLab path: one hook per project, picked here. A project the organization
  // has not added yet is set up as part of picking it (§18.1).
  const [glProject, setGlProject] = useState<string | null>(null)
  const [glOpen, setGlOpen] = useState(false)
  const [glQ, setGlQ] = useState('')
  const gl = useGitlabProjects(platform === 'gitlab', glQ)
  const [glFams, setGlFams] = useState<Set<GlFamily>>(new Set(GL_DEFAULT_FAMILIES))
  const [glModes, setGlModes] = useState<Partial<Record<GlFamily, GlTriggerMode>>>({})
  const glModeOf = (fam: GlFamily): GlTriggerMode => glModes[fam] ?? gitlabDefaultTriggerMode(fam)
  const [glLabels, setGlLabels] = useState<Partial<Record<GlFamily, string[]>>>({})
  const [glReviewPolicy, setGlReviewPolicy] = useState<HookReviewPolicy>('full')
  const [glReportingMode, setGlReportingMode] = useState<HookReportingMode>('check')

  // Gitea path: one hook per repository, picked here. A repository the organization has not
  // added yet is bound by the create itself (gitea-integration.md §6).
  const [gtRepo, setGtRepo] = useState<string | null>(null)
  const [gtOpen, setGtOpen] = useState(false)
  const [gtQ, setGtQ] = useState('')
  const gt = useGiteaRepositories(platform === 'gitea')
  const [gtFams, setGtFams] = useState<Set<GtFamily>>(new Set(GT_DEFAULT_FAMILIES))
  const [gtModes, setGtModes] = useState<Partial<Record<GtFamily, GtTriggerMode>>>({})
  const gtModeOf = (fam: GtFamily): GtTriggerMode => gtModes[fam] ?? giteaDefaultTriggerMode(fam)
  const [gtLabels, setGtLabels] = useState<Partial<Record<GtFamily, string[]>>>({})
  const [gtReviewPolicy, setGtReviewPolicy] = useState<HookReviewPolicy>('full')
  const [gtReportingMode, setGtReportingMode] = useState<HookReportingMode>('status')

  // Azure DevOps path: one hook per bound repository the agent is authorized for; a hook never binds or grants (§11.1).
  const [azRepo, setAzRepo] = useState<string | null>(null)
  const [azOpen, setAzOpen] = useState(false)
  const [azQ, setAzQ] = useState('')
  const az = useAzureDevOpsRepositories(platform === 'azure-devops')
  const [azFams, setAzFams] = useState<Set<AzFamily>>(new Set(AZ_DEFAULT_FAMILIES))
  const [azModes, setAzModes] = useState<Partial<Record<AzFamily, AzTriggerMode>>>({})
  const azModeOf = (fam: AzFamily): AzTriggerMode => azModes[fam] ?? azureDevOpsDefaultTriggerMode(fam)
  const [azReviewPolicy, setAzReviewPolicy] = useState<HookReviewPolicy>('full')
  const [azReportingMode, setAzReportingMode] = useState<HookReportingMode>('status')

  const [modePick, setModePick] = useState<'existing' | 'create' | null>(null)
  const [botPick, setBotPick] = useState<string | null>(null)
  // Shared-bot opt-in (shared-bot-relay.md §4.1): one bot, many agents, inbound via a
  // relay. Only platforms declaring the `share` affordance offer it; the CP rejects
  // a shared install anywhere else.
  const [shared, setShared] = useState(false)
  // Explicit transport pick; null ⇒ derive the active module's default rule.
  const [transportPick, setTransportPick] = useState<WebWizardTransport | null>(null)

  // ── The two publication channels a fragment drives (§10) ────────────────────
  // Both keep the CALLBACKS in a ref and only the RENDERED fields in state, so a
  // Body may republish on every commit (see `platforms/publish.ts`) without ever
  // looping the host: an unchanged publication returns the previous state and
  // React bails out of the re-render.
  const footerRef = useRef<WizardFooterState | null>(null)
  const [footerView, setFooterView] = useState<FooterView | null>(null)
  const setFooter = useCallback((state: WizardFooterState | null) => {
    footerRef.current = state
    const next = toFooterView(state)
    setFooterView((prev) => (sameFooterView(prev, next) ? prev : next))
  }, [])
  const identityRef = useRef<WizardIdentityChromeState | null>(null)
  const [identityView, setIdentityView] = useState<IdentityChromeView | null>(null)
  const setIdentityChrome = useCallback((state: WizardIdentityChromeState | null) => {
    identityRef.current = state
    const next = toIdentityChromeView(state)
    setIdentityView((prev) => (sameIdentityChromeView(prev, next) ? prev : next))
  }, [])
  // The third publication channel: a fragment with a started, region-bound flow
  // freezes the region switcher on the picker tile (Feishu's pending device
  // registration — see `WizardHost.setRegionLocked`).
  const [regionLocked, setRegionLocked] = useState(false)
  const setError = useCallback((message: string | null) => setErr(message), [])
  // A SUBMITTED create that the server refused is news a native card must carry back, exactly like a
  // save: the caller hears the reason instead of waiting on an integration that was never made.
  // Validation the dialog catches on its own stays in the dialog — nothing was attempted yet.
  const failSubmit = (e: unknown) => {
    const message = e instanceof Error ? e.message : String(e)
    setErr(message)
    onFailed?.(message)
  }

  // Bot platforms need the placement's advertised adapter; with no caps source every offered one stays selectable.
  const daemon = agentCapabilitySource(agent, daemons, memberSets)
  const capsUnknown = !daemon
  const platformOffered = useOfferedPlatform()
  const offeredBotPlatforms = BOT_PLATFORMS.filter((p) => platformOffered(p.key))
  const supportedBotPlatforms =
    daemonsLoading || capsUnknown
      ? offeredBotPlatforms
      : offeredBotPlatforms.filter((p) => daemon.caps.platforms.includes(p.key))
  const firstSupportedBotPlatform = supportedBotPlatforms[0]?.key
  // webhook + github are relay/CP-backed triggers — always available, never
  // gated by the daemon's adapter capabilities.
  const isPlatformAvailable = (candidate: Platform) =>
    isCoreTriggerKind(candidate) || supportedBotPlatforms.some((supported) => supported.key === candidate)
  const selectedBotPlatformSupported = isPlatformAvailable(platform)

  // The active platform module — undefined for the core trigger sections.
  const activeModule = platformRegistry.get(platform)
  const wizard = activeModule?.wizard
  const docsPath =
    platform === 'webhook'
      ? WEBHOOK_DOCS_PATH
      : isCodeHostProvider(platform)
        ? CODE_HOST_PROJECTION[platform].docsPath
        : activeModule?.docsPath
  // A platform's region: the member's pick, else where its module starts a new install.
  const regionOf = (candidate: Platform): string | undefined => {
    const regions = platformRegistry.get(candidate)?.wizard?.regions
    return regions ? (regionPicks[candidate] ?? regions.initial(locale)) : undefined
  }
  const region = regionOf(platform)

  // Switching platform resets the shared bot-identity axes. The platform's OWN
  // sub-form needs no reset list any more: a different platform is a different
  // Body component, so React unmounts the old fragment and its state goes with
  // it (§10's reset seam).
  const pickPlatform = (candidate: Platform) => {
    if (createdHook || !isPlatformAvailable(candidate)) return
    preselect.current = undefined
    setPlatform(candidate)
    setModePick(null)
    setBotPick(null)
    setShared(false)
    setTransportPick(null)
    setErr(null)
    setFooter(null)
    setIdentityChrome(null)
    setRegionLocked(false)
  }

  // A preselected platform that was not offered yet when the modal opened is selected once it is.
  const preselectAvailable = preselect.current !== undefined && isPlatformAvailable(preselect.current)
  useEffect(() => {
    const wanted = preselect.current
    if (!wanted || !preselectAvailable || createdHook) return
    preselect.current = undefined
    setPlatform(wanted)
  }, [preselectAvailable, createdHook])

  // Daemon data arrives asynchronously and can change after the modal opens. If
  // the current bot platform disappears, reset its form and choose the first
  // reported adapter; fall back to the separate relay-backed webhook trigger.
  useEffect(() => {
    if (daemonsLoading || createdHook || selectedBotPlatformSupported) return
    setPlatform(firstSupportedBotPlatform ?? 'webhook')
    setModePick(null)
    setBotPick(null)
    setShared(false)
    setTransportPick(null)
    setErr(null)
    setFooter(null)
    setIdentityChrome(null)
    setRegionLocked(false)
  }, [
    createdHook,
    daemonsLoading,
    firstSupportedBotPlatform,
    selectedBotPlatformSupported,
    setFooter,
    setIdentityChrome
  ])

  // Deployment-level public-callback capability, probed for every platform module.
  // It used to be gated on a transport CHOICE, which left `relayCapability` reading
  // false for a platform whose single fixed transport is the relay-backed one — the
  // opposite of the answer that platform needs most.
  const probe = useDeploymentConfig(wizard !== undefined)
  const relayCapability = useMemo(
    () => ({ available: probe.config?.relayAvailable ?? false, publicUrl: probe.config?.relayPublicUrl ?? null }),
    [probe.config]
  )

  const mode: 'create' | 'existing' = modePick ?? 'create'
  // A bot serves one agent at a time; freed (or prebuilt, never-installed) bots of
  // THIS platform are offered for reuse instead of forcing a re-create. Two kinds
  // look "free" (`inUseByAgentId` clears with the last install) but are not, and the
  // server rejects both — don't offer what cannot be picked:
  //   • revoked — the workspace uninstalled the app, so its token is dead;
  //   • whatever the platform itself disqualifies (`freeBotFilter`) — Slack's
  //     not-yet-shared workspace install, Feishu's other-region bot.
  // The predicate is evaluated before the EFFECTIVE shared opt-in is known (that
  // needs the selection this list produces), so it sees the raw toggle; no
  // platform's eligibility rule reads it.
  const reuseContext = (sharedOptIn: boolean): WizardReuseContext => ({
    agentId: agent.id,
    ...(region !== undefined ? { region } : {}),
    shared: sharedOptIn
  })
  const freeBots = bots.filter(
    (b) =>
      b.platform === platform &&
      !b.inUseByAgentId &&
      !b.revokedAt &&
      (wizard?.freeBotFilter(b, reuseContext(shared)) ?? false)
  )
  const selectedBotId = freeBots.some((b) => b.id === botPick) ? botPick : (freeBots[0]?.id ?? null)
  const selectedBot = freeBots.find((b) => b.id === selectedBotId) ?? null

  // The effective callback-capable transport for the CREATE path: an explicit pick,
  // else the module's default rule (Slack prefers HTTP when relay delivery is
  // available; Feishu starts on Long Connection and offers HTTP as an explicit choice).
  const transport: WebWizardTransport =
    transportPick ??
    (wizard?.affordances.transport?.httpByDefaultWhenRelayAvailable && relayCapability.available ? 'http' : 'socket')
  // Picking the transport drops the shared opt-in when moving to socket: shared
  // bots are relay-backed and therefore http-only.
  const setTransport = useCallback((next: WebWizardTransport) => {
    setTransportPick(next)
    if (next === 'socket') setShared(false)
  }, [])
  // Shared mode needs a platform with multi-agent bots at all, and is http-only
  // on top of that — a socket bot can never be shared. Create: gate on the chosen
  // transport. Existing: gate on the reused bot's own transport (the selector
  // isn't shown for reuse), so a socket bot never offers it. The platform half
  // goes through `platformSharingChoosable` (registry.ts), the same lookup the
  // Settings → Bots cell makes, so the two surfaces cannot disagree — including
  // on a `share: 'fixed'` platform, where the provider stamps the flag and there
  // is no opt-in to offer on either surface.
  const shareToggleAvailable =
    platformSharingChoosable(platform) &&
    (mode === 'existing' ? (selectedBot?.transport ?? 'socket') === 'http' : transport === 'http')
  // Reusing an already-shared bot is implicitly a shared install.
  const wantShared = shareToggleAvailable && (shared || (mode === 'existing' && !!selectedBot?.shareable))

  const host: WizardHost = {
    createIntegration,
    relayCapability,
    mode,
    selectedBot,
    ...(region !== undefined ? { region } : {}),
    transport,
    setTransport,
    shared: wantShared,
    mockMode: MOCK_MODE,
    setFooter,
    setIdentityChrome,
    setRegionLocked,
    setError,
    close: () => {
      onCompleted?.(`Created ${platform} integration for ${agent.name}.`)
      onClose()
    },
    invalidate: refresh
  }

  // Reuse needs no fragment participation: the host builds the input from the
  // module's pure `buildReuseInput` and commits it.
  const submitReuse = async () => {
    if (busyRef.current || !wizard || !selectedBot) return
    busyRef.current = true
    setSaving(true)
    setErr(null)
    try {
      await createIntegration(wizard.buildReuseInput(selectedBot, reuseContext(wantShared)))
      onCompleted?.(`Created ${platform} integration for ${agent.name}.`)
      onClose()
    } catch (e) {
      failSubmit(e)
      setSaving(false)
      busyRef.current = false
    }
  }

  // Webhook path: create the capability URL, optionally minting an HMAC secret,
  // then flip to the endpoint/reveal step. Without instructions the delivery payload speaks.
  const submitHook = async () => {
    if (busyRef.current || createdHook) return
    busyRef.current = true
    setSaving(true)
    setErr(null)
    try {
      const created = await createHook({
        agentId: agent.id,
        name: hookName.trim() || `${agent.name}-webhook`,
        sessionMode: hookSessionMode,
        ...(hookInstructions.trim() ? { instructions: hookInstructions.trim() } : {}),
        ...targetInput(hookTarget), // a new hook's target always comes from a listed channel
        hmac: hookHmac
      })
      setCreatedHook(created)
      onCompleted?.(`Created webhook integration for ${agent.name}.`)
    } catch (e) {
      failSubmit(e)
    } finally {
      setSaving(false)
      busyRef.current = false
    }
  }

  // API path: one entry per protocol; adding one the agent already has is refused before the call.
  const submitApi = async () => {
    if (busyRef.current || apiAdded.has(apiProtocol)) return
    busyRef.current = true
    setSaving(true)
    setErr(null)
    try {
      await addAgentApi(agent.id, apiProtocol)
      await mutateApiEntries()
      void refresh()
      onCompleted?.(`Added the ${apiProtocolLabel(apiProtocol)} API to ${agent.name}.`)
      onClose()
    } catch (e) {
      failSubmit(e)
    } finally {
      setSaving(false)
      busyRef.current = false
    }
  }

  // Google Meeting path: the notice was confirmed in the pane, so the add sends it.
  const submitMeeting = async () => {
    if (busyRef.current || meetState !== 'absent' || !meetAccepted) return
    busyRef.current = true
    setSaving(true)
    setErr(null)
    try {
      await mutateMeetIntegration(
        await putAgentMeetingIntegration(agent.id, {
          joinMode: meetJoinMode,
          acceptNotice: true,
          noticeVersion: MEETING_NOTICE_VERSION
        }),
        { revalidate: false }
      )
      void refresh()
      onCompleted?.(`Added Google Meeting to ${agent.name}.`)
      onClose()
    } catch (e) {
      failSubmit(e)
    } finally {
      setSaving(false)
      busyRef.current = false
    }
  }

  // Keep the inline message editor fitted to its wrapped content inside the curl block.
  useEffect(() => {
    const el = hookMessageRef.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${el.scrollHeight}px`
  }, [hookTestMessage, createdHook])

  // Sign the test body with the just-minted secret so the snippet is
  // runnable verbatim. Failure (no WebCrypto) degrades to a placeholder header.
  useEffect(() => {
    const secret = createdHook?.hmacSecret
    if (!secret) return
    let alive = true
    const body = hookTestBody(hookTestMessage)
    setTestSig(null)
    hmacSha256Hex(secret, body).then(
      (hex) => alive && setTestSig({ body, hex }),
      () => alive && setTestSig(null)
    )
    return () => {
      alive = false
    }
  }, [createdHook, hookTestMessage])

  // GitHub: probe installations on first pick (doubles as the enabled-probe).
  useEffect(() => {
    if (platform !== 'github' || gh !== null) return
    let alive = true
    fetchGithubInstallations(undefined, githubAppId).then(
      (r) => alive && setGh(r),
      () => alive && setGh({ enabled: false, installations: [] })
    )
    return () => {
      alive = false
    }
  }, [platform, gh, githubAppId])

  // Repo pick list: merge pages from every installation as soon as they arrive.
  // GitHub offers no server-side search for App installations, so the dropdown
  // filters the progressively loaded App-visible roster client-side.
  useEffect(() => {
    if (platform !== 'github' || !gh?.enabled || gh.installations.length === 0) return
    let alive = true
    const ctrl = new AbortController()
    setGhPrivateReposHidden(false)
    const applyRoster = (incoming: GithubRepoChoice[]) => {
      if (!alive) return
      setGhRepos((current) => {
        const merged = new Map(incoming.map((repo) => [repo.fullName.toLowerCase(), repo]))
        for (const repo of current ?? []) {
          const key = repo.fullName.toLowerCase()
          if (!merged.has(key)) merged.set(key, repo)
        }
        return [...merged.values()]
      })
    }
    void fetchGithubRepoRoster(gh.installations, ctrl.signal, applyRoster).then(
      ({ repos, privateReposHidden, failed }) => {
        if (!alive) return
        // A failed roster read (GitHub outage) must not render as an empty
        // list — keep the pages that loaded and surface the gap with a retry.
        setGhReposError(failed ? 'failed' : null)
        setGhPrivateReposHidden(privateReposHidden)
        applyRoster(repos)
      }
    )
    return () => {
      alive = false
      ctrl.abort()
    }
  }, [platform, gh, ghReposNonce])

  // Resolve a complete owner/repo input directly as a fallback if a paged
  // roster request failed or the repository appeared after the roster loaded.
  const ghTypedRepo = /^[^/\s]+\/[^/\s]+$/.test(ghQ.trim()) ? ghQ.trim() : null
  const ghExactAlreadyLoaded =
    !!ghTypedRepo && ghRepos?.some((repo) => repo.fullName.toLowerCase() === ghTypedRepo.toLowerCase())
  useEffect(() => {
    if (
      platform !== 'github' ||
      !ghRepoOpen ||
      !gh?.enabled ||
      gh.installations.length === 0 ||
      !ghTypedRepo ||
      ghExactAlreadyLoaded
    ) {
      setGhExactRepoLoading(false)
      return
    }

    const [owner, repo] = ghTypedRepo.split('/')
    if (!owner || !repo) {
      setGhExactRepoLoading(false)
      return
    }

    let alive = true
    const ctrl = new AbortController()
    setGhExactRepoLoading(true)
    const timer = window.setTimeout(() => {
      const matchingInstallations = gh.installations.filter(
        (installation) => installation.accountLogin.toLowerCase() === owner.toLowerCase()
      )
      const candidates = matchingInstallations.length > 0 ? matchingInstallations : gh.installations
      void Promise.all(
        candidates.map(async (installation) => {
          const found = await fetchGithubInstallationRepo(installation.id, owner, repo, ctrl.signal).catch(() => null)
          return found ? { ...found, installationId: installation.id } : null
        })
      )
        .then((matches) => {
          if (!alive || ctrl.signal.aborted) return
          const found = matches.find((match): match is GithubRepoChoice => match !== null)
          if (!found) return
          setGhRepos((current) => {
            const repos = current ?? []
            return repos.some(
              (candidate) =>
                candidate.installationId === found.installationId &&
                candidate.fullName.toLowerCase() === found.fullName.toLowerCase()
            )
              ? repos
              : [...repos, found]
          })
        })
        .finally(() => {
          if (alive && !ctrl.signal.aborted) setGhExactRepoLoading(false)
        })
    }, 250)

    return () => {
      alive = false
      ctrl.abort()
      window.clearTimeout(timer)
    }
  }, [platform, ghRepoOpen, gh, ghTypedRepo, ghExactAlreadyLoaded])

  // Install deep link is minted fresh per click (one-shot signed state).
  const githubApp = useAgentGithubAppDialog({ id: agent.id, githubAppId }, undefined, (next) => {
    setGithubAppId(next)
    setGh(null)
    setGhRepos(null)
  })
  const openGhInstall = async () => {
    const url = await githubInstallUrlFor(githubAppId).catch(() => null)
    if (url) window.open(url, '_blank', 'noopener,noreferrer')
  }

  const syncGh = async () => {
    if (ghSyncing) return
    setGhSyncing(true)
    setErr(null)
    try {
      const installations = await syncGithubInstallations(githubAppId)
      setGh({ enabled: true, installations })
      setGhReposError(null)
      setGhPrivateReposHidden(false)
      setGhRepos(null) // fresh install set ⇒ re-pull the repo list
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setGhSyncing(false)
    }
  }

  const toggleGhFam = (fam: GhFamily) => {
    setGhFams((prev) => {
      const next = new Set(prev)
      if (next.has(fam)) next.delete(fam)
      else next.add(fam)
      return next
    })
  }

  const toggleGlFam = (fam: GlFamily) => {
    setGlFams((prev) => {
      const next = new Set(prev)
      if (next.has(fam)) next.delete(fam)
      else next.add(fam)
      return next
    })
  }

  const authorizeSelectedRepo = async () => {
    if (!ghRepoPick || ghAccessSaving) return
    if (ghPickAccount) {
      if (!isOwner) {
        setErr('Ask an organization owner to authorize all repositories in ' + ghPickAccount + ' for this agent.')
        return
      }
      if (!ghPickGrant) {
        const installationId = ghSelectedInstallation?.installationId
        setAuthRepoFor({
          ...(installationId !== undefined ? { installationId } : {}),
          access: ghNeededAccess === 'none' ? 'read' : ghNeededAccess
        })
        return
      }
      if (ghNeededAccess === 'none' || repoAccessSatisfies(ghPickGrant.access, ghNeededAccess)) return
      setGhAccessSaving(true)
      setErr(null)
      try {
        const updated = await updateAgentInstallation(agent.id, ghPickGrant.id, { access: ghNeededAccess })
        void mutateAgentGrants((rows) => rows?.map((row) => (row.id === updated.id ? updated : row)), {
          revalidate: false
        })
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e))
      } finally {
        setGhAccessSaving(false)
      }
      return
    }
    if (ghSelectedIsWorkspace) {
      if (ghNeededAccess === 'none' || repoAccessSatisfies(ghRepoAccess, ghNeededAccess)) return
      setGhAccessSaving(true)
      setErr(null)
      try {
        await updateAgent(agent.id, { gitAccess: 'write' })
        setGhWorkspaceAccessOverride('write')
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e))
      } finally {
        setGhAccessSaving(false)
      }
      return
    }
    if (!ghSelectedAuthorization) {
      setAuthRepoFor({ repo: ghRepoPick, access: ghNeededAccess === 'none' ? 'read' : ghNeededAccess })
      return
    }
    if (ghNeededAccess === 'none' || repoAccessSatisfies(ghSelectedAuthorization.access, ghNeededAccess)) return
    setGhAccessSaving(true)
    setErr(null)
    try {
      const updated = await updateAgentRepo(agent.id, ghSelectedAuthorization.id, { access: ghNeededAccess })
      void mutateAgentRepos((rows) => rows?.map((row) => (row.id === updated.id ? updated : row)), {
        revalidate: false
      })
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setGhAccessSaving(false)
    }
  }

  const glPicked = gl.choices.find((choice) => choice.projectId === glProject)
  const glMatches = matchGitlabProjects(gl.choices, glQ)

  // Picking an unadded project provisions it first; the pick lands on the
  // binding the saga produced, so a failed setup selects nothing.
  const pickGlProject = async (choice: GitlabProjectChoice) => {
    if (!choice.binding && !(await gl.provision(choice.projectId))) return
    setGlProject(choice.projectId)
    setGlOpen(false)
    setErr(null)
  }
  // One hook per (agent, project, FAMILY) — the CP 409s a duplicate family, so
  // the picker takes the taken families out of the offer first.
  const glWatchedFamilies = useMemo(() => {
    const byProject = new Map<string, Set<GlFamily>>()
    for (const h of agentHooksData ?? []) {
      if (h.kind !== 'gitlab' || !h.repoId) continue
      const key = h.repoId.toString()
      const taken = byProject.get(key) ?? new Set<GlFamily>()
      // A null-family legacy row still blocks every family its events cover.
      for (const { fam } of GL_FAMILIES) {
        if (h.family ? h.family === fam : gitlabFamCovered(h.events, fam)) taken.add(fam)
      }
      byProject.set(key, taken)
    }
    return byProject
  }, [agentHooksData])
  const glPickedWatched = (glProject && glWatchedFamilies.get(glProject)) || new Set<GlFamily>()
  const glAlreadyWatched = !!glProject && GL_FAMILIES.every(({ fam }) => glPickedWatched.has(fam))
  const glSelectedFams = GL_FAMILIES.map(({ fam }) => fam).filter((fam) => glFams.has(fam) && !glPickedWatched.has(fam))
  // Reviews and the run note ride the merge-request row only.
  const glMrSelected = glSelectedFams.includes('merge_request')
  const glEffectiveReviewPolicy: HookReviewPolicy = glMrSelected ? glReviewPolicy : 'off'
  const glEffectiveReportingMode: HookReportingMode = glMrSelected ? glReportingMode : 'off'
  // §8.3: a trigger never creates a grant, so the watched project must already be the
  // agent's workspace project or an authorized additional one — the CP 409s anything
  // else, and saying so here beats letting the user reach a refusal at the last click.
  const glProjectAuthorized =
    !glProject ||
    (agent.workspace.mode === 'git' && agent.workspace.provider === 'gitlab' && agent.workspace.repoId === glProject) ||
    authorizedRepos.some((r) => repoAuthProvider(r) === 'gitlab' && r.repoId === glProject)

  const gtPicked = gt.choices.find((choice) => choice.repoId === gtRepo)
  // The owner segment of the picked repository's path — the only owner the console holds for Gitea.
  const gtTeamOwner = gtPicked?.repoPath?.split('/')[0] ?? null
  const gtMatches = matchGiteaRepositories(gt.choices, gtQ)

  // An unadded repository is bound by the create below, so the pick is only a pick.
  const pickGtRepository = (choice: GiteaRepositoryChoice) => {
    setGtRepo(choice.repoId)
    setGtOpen(false)
    setErr(null)
  }
  // One hook per (agent, repository, FAMILY) — the CP 409s a duplicate family, so the picker
  // takes the taken families out of the offer first.
  const gtWatchedFamilies = useMemo(() => {
    const byRepository = new Map<string, Set<GtFamily>>()
    for (const h of agentHooksData ?? []) {
      if (h.kind !== 'gitea' || !h.repoId) continue
      const key = h.repoId.toString()
      const taken = byRepository.get(key) ?? new Set<GtFamily>()
      // A null-family legacy row still blocks every family its events cover.
      for (const { fam } of GT_FAMILIES) {
        if (h.family ? h.family === fam : giteaFamCovered(h.events, fam)) taken.add(fam)
      }
      byRepository.set(key, taken)
    }
    return byRepository
  }, [agentHooksData])
  const gtPickedWatched = (gtRepo && gtWatchedFamilies.get(gtRepo)) || new Set<GtFamily>()
  const gtAlreadyWatched = !!gtRepo && GT_FAMILIES.every(({ fam }) => gtPickedWatched.has(fam))
  const gtSelectedFams = GT_FAMILIES.map(({ fam }) => fam).filter((fam) => gtFams.has(fam) && !gtPickedWatched.has(fam))
  // Reviews and the commit status ride the pull-request row only.
  const gtPrSelected = gtSelectedFams.includes('merge_request')
  const gtEffectiveReviewPolicy: HookReviewPolicy = gtPrSelected ? gtReviewPolicy : 'off'
  const gtEffectiveReportingMode: HookReportingMode = gtPrSelected ? gtReportingMode : 'off'
  // §8.3 again: a trigger never creates a grant, so the watched repository must already be the
  // agent's workspace repository or an authorized additional one.
  const gtRepoAuthorized =
    !gtRepo ||
    (agent.workspace.mode === 'git' && agent.workspace.provider === 'gitea' && agent.workspace.repoId === gtRepo) ||
    authorizedRepos.some((r) => repoAuthProvider(r) === 'gitea' && r.repoId === gtRepo)

  // One subscription = one hook row PER SELECTED FAMILY on this agent, each with its OWN
  // cadence, all named after the repository — the GitLab submit's shape.
  const submitGitea = async () => {
    if (busyRef.current || !gtRepo || gtSelectedFams.length === 0) return
    if (gtAlreadyWatched) {
      setErr(
        `This agent already watches ${gtPicked?.repoPath ?? 'this repository'} — edit its events on the agent page instead.`
      )
      return
    }
    if (!gtRepoAuthorized) {
      setErr(
        `This agent isn’t authorized for ${gtPicked?.repoPath ?? 'this repository'} — authorize the repository on the agent’s Workspace tab, or make it the agent’s workspace repository, then create the trigger.`
      )
      return
    }
    busyRef.current = true
    setSaving(true)
    setErr(null)
    try {
      for (const fam of gtSelectedFams) {
        const reviews = giteaFamilyCarriesReviews(fam)
        await createGiteaHook({
          agentId: agent.id,
          name: gtPicked?.repoPath ?? gtRepo,
          repoId: gtRepo,
          family: fam,
          ...giteaFamilySubscription(fam, gtModeOf(fam)),
          labelFilter: gtLabels[fam] ?? [],
          reviewPolicy: reviews ? gtEffectiveReviewPolicy : 'off',
          reportingMode: reviews ? gtEffectiveReportingMode : 'off'
        })
      }
      onCompleted?.(`Created Gitea subscriptions for ${agent.name}.`)
      onClose()
    } catch (e) {
      failSubmit(e)
      void mutateAgentHooks()
      setSaving(false)
      busyRef.current = false
    }
  }

  // Only a bound repository can carry a trigger: a workspace or a grant binds it.
  const azChoices = az.choices.filter((choice) => choice.binding !== null && choice.repoId !== null)
  const azPicked = azChoices.find((choice) => choice.repoId === azRepo)
  const azMatches = matchAzureDevOpsRepositories(azChoices, azQ)
  const pickAzRepository = (choice: AzureDevOpsRepositoryChoice) => {
    setAzRepo(choice.repoId)
    setAzOpen(false)
    setErr(null)
  }
  const azWatchedFamilies = useMemo(() => {
    const byRepository = new Map<string, Set<AzFamily>>()
    for (const h of agentHooksData ?? []) {
      if (h.kind !== 'azure-devops' || !h.repoId) continue
      const taken = byRepository.get(h.repoId) ?? new Set<AzFamily>()
      for (const { fam } of AZ_FAMILIES) {
        if (h.family ? h.family === fam : azureDevOpsFamCovered(h.events, fam)) taken.add(fam)
      }
      byRepository.set(h.repoId, taken)
    }
    return byRepository
  }, [agentHooksData])
  const azPickedWatched = (azRepo && azWatchedFamilies.get(azRepo)) || new Set<AzFamily>()
  const azAlreadyWatched = !!azRepo && AZ_FAMILIES.every(({ fam }) => azPickedWatched.has(fam))
  const azSelectedFams = AZ_FAMILIES.map(({ fam }) => fam).filter((fam) => azFams.has(fam) && !azPickedWatched.has(fam))
  const azRepoAuthorized =
    !azRepo ||
    (agent.workspace.mode === 'git' &&
      agent.workspace.provider === 'azure-devops' &&
      agent.workspace.repoId === azRepo) ||
    authorizedRepos.some((r) => repoAuthProvider(r) === 'azure-devops' && r.repoId === azRepo)

  const submitAzureDevOps = async () => {
    if (busyRef.current || !azRepo || azSelectedFams.length === 0) return
    if (azAlreadyWatched) {
      setErr(
        `This agent already watches ${azPicked?.repoPath ?? 'this repository'} — edit its events on the agent page instead.`
      )
      return
    }
    if (!azRepoAuthorized) {
      setErr(
        t('azureDevOpsNotAuthorized', { agent: agentLabel(agent), repo: azPicked?.repoPath ?? t('thisRepository') })
      )
      return
    }
    busyRef.current = true
    setSaving(true)
    setErr(null)
    try {
      for (const fam of azSelectedFams) {
        const reviews = azureDevOpsFamilyCarriesReviews(fam)
        await createAzureDevOpsHook({
          agentId: agent.id,
          name: azPicked?.repoPath ?? azRepo,
          repoId: azRepo,
          family: fam,
          ...azureDevOpsFamilySubscription(fam, azModeOf(fam)),
          reviewPolicy: reviews ? azReviewPolicy : 'off',
          reportingMode: reviews ? azReportingMode : 'off'
        })
      }
      onCompleted?.(`Created Azure DevOps subscriptions for ${agent.name}.`)
      onClose()
    } catch (e) {
      failSubmit(e)
      void mutateAgentHooks()
      setSaving(false)
      busyRef.current = false
    }
  }

  // One subscription = one hook row PER SELECTED FAMILY on this agent, each with
  // its OWN cadence, all named after the project. The creates run in order; a
  // failure part-way leaves the earlier families created, which the refreshed
  // picker then shows as watched.
  const submitGitlab = async () => {
    if (busyRef.current || !glProject || glSelectedFams.length === 0) return
    if (glAlreadyWatched) {
      setErr(
        `This agent already watches ${glPicked?.projectPath ?? 'this project'} — edit its events on the agent page instead.`
      )
      return
    }
    // §8.3, the same refusal the CP would return — said here instead of after a round trip.
    if (!glProjectAuthorized) {
      setErr(
        `This agent isn’t authorized for ${glPicked?.projectPath ?? 'this project'} — authorize the project on the agent’s Workspace tab, or make it the agent’s workspace project, then create the trigger.`
      )
      return
    }
    busyRef.current = true
    setSaving(true)
    setErr(null)
    try {
      for (const fam of glSelectedFams) {
        const reviews = gitlabFamilyCarriesReviews(fam)
        await createGitlabHook({
          agentId: agent.id,
          name: glPicked?.projectPath ?? glProject,
          projectId: glProject,
          family: fam,
          ...gitlabFamilySubscription(fam, glModeOf(fam)),
          labelFilter: glLabels[fam] ?? [],
          reviewPolicy: reviews ? glEffectiveReviewPolicy : 'off',
          reportingMode: reviews ? glEffectiveReportingMode : 'off'
        })
      }
      onCompleted?.(`Created GitLab subscriptions for ${agent.name} on ${glPicked?.projectPath ?? glProject}.`)
      onClose()
    } catch (e) {
      failSubmit(e)
      void mutateAgentHooks()
      setSaving(false)
      busyRef.current = false
    }
  }

  // One subscription = one hook row PER SELECTED FAMILY on this agent, each with
  // its OWN cadence, all named after the repo. The CP resolves owner/repo to the
  // numeric id, 400s anything outside the grant, and 409s a (repo, family) this
  // agent already watches.
  const submitGithub = async () => {
    if (busyRef.current || !ghRepoPick || ghSelectedFams.length === 0) return
    if (repoFullyWatched(ghRepoPick)) {
      setErr(`This agent already watches ${ghRepoPick} — edit its events on the agent page instead.`)
      return
    }
    const needsAdditionalGrant = ghRepoAccess === 'none'
    if (needsAdditionalGrant && ghPickAccount) {
      await authorizeSelectedRepo()
      return
    }
    if (needsAdditionalGrant) {
      if (!canEditAgent) {
        setErr(`Ask an editor to authorize ${ghRepoPick} for this agent first.`)
        return
      }
      setAuthRepoFor({ repo: ghRepoPick, access: ghNeededAccess === 'none' ? 'read' : ghNeededAccess })
      return
    }
    if (!repoAccessSatisfies(ghRepoAccess, ghNeededAccess)) {
      setErr(`This review/check configuration needs write access to ${ghRepoPick}. Use Upgrade access above first.`)
      return
    }
    if (ghEffectiveReviewPolicy !== 'off' && !hasPullRequestsWritePermission(ghSelectedInstallation)) {
      setErr(
        ghSelectedInstallation?.pullRequestsPermission === 'missing'
          ? 'The repository’s GitHub App installation must grant Pull requests write permission first.'
          : ghSelectedInstallation?.pullRequestsPermission === 'read'
            ? 'The repository’s GitHub App installation must upgrade Pull requests permission from read to write first.'
            : 'The repository’s Pull requests write permission could not be confirmed. Sync the installation first.'
      )
      return
    }
    if (
      ghEffectiveReportingMode === 'check' &&
      (!hasChecksWritePermission(ghSelectedInstallation) || !hasPullRequestsReadPermission(ghSelectedInstallation))
    ) {
      setErr(
        !hasChecksWritePermission(ghSelectedInstallation)
          ? ghSelectedInstallation?.checksPermission === 'missing'
            ? 'The repository’s GitHub App installation must accept the updated Checks permission first.'
            : 'The repository’s Checks write permission could not be confirmed. Sync or update the installation first.'
          : ghSelectedInstallation?.pullRequestsPermission === 'missing'
            ? 'The repository’s GitHub App installation must grant Pull requests read permission first.'
            : 'The repository’s Pull requests read permission could not be confirmed. Sync the installation first.'
      )
      return
    }
    busyRef.current = true
    setSaving(true)
    setErr(null)
    try {
      for (const fam of ghSelectedFams) {
        const reviews = githubFamilyCarriesReviews(fam)
        await createGithubHook({
          agentId: agent.id,
          name: ghRepoPick,
          ...(ghPickAccount ? { githubAccount: ghPickAccount } : { repoFullName: ghRepoPick }),
          family: fam,
          ...githubFamilySubscription(fam, ghModeOf(fam)),
          labelFilter: ghLabels[fam] ?? [],
          reviewPolicy: reviews ? ghEffectiveReviewPolicy : 'off',
          reportingMode: reviews ? ghEffectiveReportingMode : 'off',
          gateMode: 'informational'
        })
      }
      onCompleted?.(`Created GitHub subscriptions for ${agent.name} on ${ghRepoPick}.`)
      onClose()
    } catch (e) {
      failSubmit(e)
      void mutateAgentHooks()
      setSaving(false)
      busyRef.current = false
    }
  }

  // The footer primary. The webhook path is two-step: create (mints a URL and
  // optional secret) → reveal → Done. Reuse is platform-free — the label and the
  // "a bot is selected" enablement are the same everywhere. Everything else is
  // whatever the active fragment published (`WizardHost.setFooter`), and the
  // fragment bakes its own busy label / disabled state into that publication.
  const identityHidden = identityView?.hidden === true
  // Each code host's pane has its own footer; total, so a new host cannot inherit GitHub's submit.
  const codeHostFooter: Record<
    CodeHostProvider,
    { label: string; act: () => void; enabled: boolean; hidden: boolean }
  > = {
    github: {
      label: 'Connect',
      act: () => void submitGithub(),
      enabled: !!ghRepoPick && !ghRepoAlreadyWatched && ghSelectedFams.length > 0 && !ghReviewSettingsBlocked,
      hidden: false
    },
    gitlab: {
      label: 'Connect',
      act: () => void submitGitlab(),
      enabled: !!glProject && !glAlreadyWatched && glProjectAuthorized && glSelectedFams.length > 0,
      hidden: false
    },
    gitea: {
      label: 'Connect',
      act: () => void submitGitea(),
      enabled: !!gtRepo && !gtAlreadyWatched && gtRepoAuthorized && gtSelectedFams.length > 0,
      hidden: false
    },
    'azure-devops': {
      label: 'Connect',
      act: () => void submitAzureDevOps(),
      enabled: !!azRepo && !azAlreadyWatched && azRepoAuthorized && azSelectedFams.length > 0,
      hidden: false
    }
  }
  const footer =
    platform === 'webhook'
      ? createdHook
        ? { label: 'Done', act: onClose, enabled: true, hidden: false }
        : { label: 'Create webhook', act: () => void submitHook(), enabled: true, hidden: false }
      : platform === 'api'
        ? {
            label: t('api.add'),
            act: () => void submitApi(),
            enabled: apiEntries !== undefined && !apiAdded.has(apiProtocol),
            hidden: false
          }
        : platform === GOOGLE_MEETING
          ? {
              label: meetT('add'),
              act: () => void submitMeeting(),
              enabled: meetState === 'absent' && meetAccepted,
              hidden: meetState === 'notIncluded'
            }
          : isCodeHostProvider(platform)
            ? codeHostFooter[platform]
            : mode === 'existing'
              ? {
                  label: 'Connect & authorize',
                  act: () => void submitReuse(),
                  enabled: selectedBotId !== null,
                  hidden: false
                }
              : {
                  label: footerView?.label ?? 'Connect & authorize',
                  act: () => footerRef.current?.onSubmit(),
                  enabled: footerView?.enabled === true,
                  hidden: footerView?.hidden === true,
                  done: footerView?.done === true
                }
  // A module's pane that has finished its own work: the footer closes the dialog and offers no Cancel.
  const footerDone = 'done' in footer && footer.done

  // Rendered inside a regional platform's tile on desktop and below the grid on mobile, where tiles are icon-only.
  const regionSwitcher = (candidate: Platform) => {
    const regions = platformRegistry.get(candidate)?.wizard?.regions
    const value = regionOf(candidate)
    if (!regions || value === undefined) return null
    const Switcher = regions.Switcher
    return (
      <Switcher
        value={value}
        // A pending registration locks the region so the picker cannot relabel its cloud.
        disabled={!isPlatformAvailable(candidate) || !!createdHook || regionLocked}
        onSwitch={(next) => {
          if (platform !== candidate) pickPlatform(candidate)
          setRegionPicks((picks) => ({ ...picks, [candidate]: next }))
        }}
      />
    )
  }
  const activeRegionSwitcher = regionSwitcher(platform)

  return (
    <>
      <DialogHeader
        icon="plug"
        tone="neutral"
        // With a picker the Agent field names the target; repeating it here would read as fixed.
        subtitle={agentChoices ? t('connectDescription') : agentLabel(agent)}
        onClose={onClose}
      >
        {t('addIntegration')}
      </DialogHeader>
      <div className="modalbody">
        {agentChoices && onPickAgent && (
          <div className="mb-[18px]">
            <div className="fldlbl mb-2">{t('agent')}</div>
            <AgentPicker agents={agentChoices} value={agent.id} onPick={onPickAgent} />
            <div className="mt-[7px] font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
              {t('agentHandles', { agent: agentLabel(agent) })}
            </div>
          </div>
        )}
        <div className="mb-[18px]">
          <IntegrationPlatformGroups
            selectedPlatform={platform}
            renderTile={(candidate) => {
              const available = isPlatformAvailable(candidate.key)
              const on = available && platform === candidate.key
              return (
                <div
                  key={candidate.key}
                  className={`${on ? 'ptile on' : 'ptile'} ${PLATFORM_TILE_WIDTH} flex-none flex-col justify-center gap-[5px] px-1.5 py-[9px] text-center ${
                    available ? 'cursor-pointer' : 'cursor-not-allowed opacity-50'
                  }`}
                  aria-disabled={!available}
                  title={available ? undefined : t('notSupportedByDaemon')}
                  onClick={available ? () => pickPlatform(candidate.key) : undefined}
                >
                  <span className="flex h-[22px] w-[22px] flex-none items-center justify-center">
                    <PlatformMark platform={candidate.key} fillPct={100} />
                  </span>
                  {/* Mobile tiles are icon-only (the name stays for screen readers); a label area a line and a half tall keeps a two-line name from lifting its icon much. */}
                  <span className="flex items-center justify-center desktop:min-h-[27px]">
                    {regionSwitcher(candidate.key) ? (
                      <>
                        <span className="flex max-desktop:hidden">{regionSwitcher(candidate.key)}</span>
                        <span className="sr-only desktop:hidden">{candidate.label}</span>
                      </>
                    ) : (
                      <span className="font-sans text-[12px] font-semibold leading-normal max-desktop:sr-only">
                        {candidate.label}
                      </span>
                    )}
                  </span>
                </div>
              )
            }}
          />
          {activeRegionSwitcher && <div className="mt-2 desktop:hidden">{activeRegionSwitcher}</div>}
        </div>
        {platform === 'webhook' && !createdHook && (
          <div className="mb-4 rounded-[9px] border border-(--border-subtle) bg-(--surface-app) p-[14px]">
            <div className="fld">
              <label className="fldlbl" htmlFor={`${fid}-name`}>
                {t('name')}
              </label>
              <input
                id={`${fid}-name`}
                className="inp mn"
                placeholder={`${agent.name}-webhook`}
                value={hookName}
                onChange={(e) => setHookName(e.target.value)}
              />
            </div>
            <Field
              label={t('sessionContinuity')}
              hint={hookSessionMode === 'perSubject' && t('sameSessionKey', { header: 'X-AC-Session-Key' })}
              className="mt-3"
            >
              {(control) => (
                <select
                  {...control}
                  className="inp mn"
                  value={hookSessionMode}
                  onChange={(e) => setHookSessionMode(e.target.value as 'perDelivery' | 'perSubject' | 'shared')}
                >
                  <option value="perDelivery">{t('newSessionPerDelivery')}</option>
                  <option value="perSubject">{t('sessionPerSubject')}</option>
                  <option value="shared">{t('sharedSession')}</option>
                </select>
              )}
            </Field>
            <div className="fld mt-3">
              <label className="fldlbl" htmlFor={`${fid}-webhook-instructions`}>
                {t('webhookInstructions')}
              </label>
              <textarea
                id={`${fid}-webhook-instructions`}
                className="inp min-h-15 resize-y px-3 py-2 leading-[1.5]"
                rows={3}
                maxLength={8000}
                placeholder={t('webhookInstructionsPlaceholder')}
                value={hookInstructions}
                onChange={(e) => setHookInstructions(e.target.value)}
              />
            </div>
            <TargetChannelField
              agentId={agent.id}
              value={hookTarget}
              onChange={setHookTarget}
              hint={t('webhookTargetHint')}
              className="mt-3"
            />
            <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-md border border-(--border-default) bg-(--surface-card) px-3 py-[10px]">
              <input
                type="checkbox"
                className="mt-[2px] flex-none accent-(--brand)"
                checked={hookHmac}
                onChange={(e) => setHookHmac(e.target.checked)}
              />
              <span className="font-sans text-[12px] font-medium leading-[1.5] text-(--text-secondary)">
                {t('requireHmac')}
              </span>
            </label>
            <div className="mt-3 flex items-start gap-2 font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
              <Icon name="info" size={13} className="mt-[1px] flex-none" />
              <span>{hookInstructions.trim() ? t('postAnyJson') : t('postJson', { field: 'message' })}</span>
            </div>
          </div>
        )}
        {platform === 'webhook' && createdHook && (
          <div className="mb-4 rounded-[9px] border border-(--border-subtle) bg-(--surface-app) p-[14px]">
            <div className="fldlbl mb-2">{t('inboundEndpoint')}</div>
            <div className="flex items-center gap-2 rounded-[9px] border border-(--border-default) bg-(--surface-card) py-[6px] pr-[6px] pl-3">
              <span className="mono flex-none rounded bg-(--surface-active) px-[7px] py-[2px] text-[11px] font-semibold text-(--text-secondary)">
                {t('methodPost')}
              </span>
              <span className="mono min-w-0 flex-1 truncate text-[12.5px]">{createdHook.url ?? '—'}</span>
              <CopyButton text={createdHook.url} ariaLabel={t('copyUrl')} />
            </div>
            <div className="mt-2 font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
              {t('postJson', { field: 'message' })}
            </div>
            {createdHook.hmacSecret && (
              <div className="mt-[14px] border-t border-dashed border-(--border-default) pt-[13px]">
                <div className="mb-2 flex items-center gap-2 font-sans text-[12.5px] font-medium leading-normal text-(--text-secondary)">
                  <Icon name="shield-check" size={14} color="var(--brand)" className="flex-none" />
                  {t('signingSecret')}
                </div>
                <div className="flex items-center gap-2 rounded-[9px] border border-(--border-default) bg-(--surface-card) py-[6px] pr-[6px] pl-3">
                  <span className="mono min-w-0 flex-1 truncate text-[12.5px]">{createdHook.hmacSecret}</span>
                  <CopyButton text={createdHook.hmacSecret} ariaLabel={t('copySecret')} />
                </div>
                <div className="mt-2 font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
                  {t('hmacDescription', { header: 'X-AC-Signature: sha256=&lt;hmac&gt;' })}{' '}
                  <span className="font-medium text-(--text-secondary)">{t('shownOnlyOnce')}</span>
                </div>
              </div>
            )}
            {createdHook.url && (
              <div className="mt-[14px] border-t border-dashed border-(--border-default) pt-[13px]">
                <div className="mb-2 flex items-center gap-2 font-sans text-[12.5px] font-medium leading-normal text-(--text-secondary)">
                  <Icon name="terminal" size={14} className="flex-none" />
                  {t('sendTestDelivery')}
                </div>
                {(() => {
                  const body = hookTestBody(hookTestMessage)
                  const requiresSignature = !!createdHook.hmacSecret
                  const currentSig = testSig?.body === body ? testSig.hex : null
                  const curl = hookTestCurl(
                    createdHook.url,
                    createdHook.hmacSecret ? currentSig : null,
                    body,
                    requiresSignature
                  )
                  const canCopyCurl = !requiresSignature || !!currentSig
                  return (
                    <div className="relative">
                      <div className="codedark pr-11">
                        <div>{`curl -X POST ${createdHook.url} \\`}</div>
                        <div>{"  -H 'Content-Type: application/json' \\"}</div>
                        {requiresSignature && (
                          <div>{`  -H 'X-AC-Signature: sha256=${currentSig ?? '<calculating>'}' \\`}</div>
                        )}
                        <div className="flex flex-wrap items-start">
                          <span>{'  -d \'{"message":"'}</span>
                          <textarea
                            ref={hookMessageRef}
                            className="mx-[2px] min-h-[20px] min-w-[18ch] flex-1 resize-none overflow-hidden rounded-xs border border-(--gray-800) bg-(--gray-900) px-[3px] py-0 font-mono text-[12px] leading-[1.65] text-[#cdd6e0] outline-none focus:border-(--gray-600)"
                            rows={1}
                            spellCheck={false}
                            aria-label={t('webhookTestMessage')}
                            value={hookTestMessage}
                            onChange={(e) => setHookTestMessage(e.target.value)}
                          />
                          <span>{'"}\''}</span>
                        </div>
                      </div>
                      <CopyButton
                        text={curl}
                        disabled={!canCopyCurl}
                        ariaLabel={t('copyCommand')}
                        iconSize={13}
                        iconColor="#cdd6e0"
                        className={`absolute top-2 right-2 flex h-7 w-7 items-center justify-center rounded-md border border-white/15 bg-white/5 ${
                          canCopyCurl ? 'cursor-pointer' : 'cursor-default opacity-50'
                        }`}
                      />
                    </div>
                  )
                })()}
                <div className="mt-2 font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
                  {t('runTestDelivery')}
                </div>
              </div>
            )}
          </div>
        )}
        {platform === 'api' && (
          <div className="mb-4">
            <div className="fldlbl mb-2">{t('api.protocol')}</div>
            <RadioGroup
              value={apiAdded.has(apiProtocol) ? null : apiProtocol}
              className="flex flex-col gap-2"
              aria-label={t('api.protocol')}
            >
              {availableApiProtocols().map((p) => {
                const added = apiAdded.has(p.id)
                const selectable = p.available && !added
                const on = selectable && apiProtocol === p.id
                return (
                  <div key={p.id} className="relative">
                    <RadioItem
                      value={p.id}
                      disabled={!selectable}
                      onClick={selectable ? () => setApiPick(p.id as AgentApiProtocol) : undefined}
                      className={`flex w-full text-left items-start gap-[11px] rounded-md border pl-[13px] pr-20 py-[11px] ${
                        on
                          ? 'border-(--border-strong) bg-(--surface-hover)'
                          : 'border-(--border-default) bg-(--surface-card)'
                      } ${selectable ? 'cursor-pointer' : 'cursor-default opacity-55'}`}
                    >
                      <span
                        className={`mt-[2px] h-[14px] w-[14px] flex-none rounded-full bg-(--surface-card) ${
                          on ? 'border-4 border-(--brand)' : 'border-[1.5px] border-(--border-strong)'
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-[7px]">
                          <MarkSlot>
                            <ApiProtocolMark protocol={p.id} />
                          </MarkSlot>
                          <span className="font-sans text-[13px] font-semibold leading-normal">{p.label}</span>
                          {!p.available && (
                            <span className="badge bg-(--surface-active) text-(--text-tertiary)">
                              {p.id === 'ahp' ? t('api.ahpOff') : t('api.soon')}
                            </span>
                          )}
                          {p.id === 'ahp' && p.available && ahpDeploymentAccess() === 'pilot' && (
                            <span className="badge bg-(--surface-active) text-(--text-tertiary)">
                              {t('api.ahpPilot')}
                            </span>
                          )}
                          {added && (
                            <span className="badge bg-(--surface-active) text-(--text-tertiary)">{t('api.added')}</span>
                          )}
                        </div>
                        <div className="mt-[2px] font-sans text-[12px] font-normal leading-[1.45] text-(--text-tertiary)">
                          {t(`api.${p.descriptionKey}`)}
                        </div>
                      </div>
                    </RadioItem>
                    <a
                      className="lnk absolute top-[11px] right-[13px] text-[12px]"
                      href={p.docsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {t('api.docs')}
                      <Icon name="arrow-up-right" size={12} />
                    </a>
                  </div>
                )
              })}
            </RadioGroup>
          </div>
        )}
        {platform === GOOGLE_MEETING && (
          <GoogleMeetingAddPane
            state={meetState}
            joinMode={meetJoinMode}
            accepted={meetAccepted}
            onJoinMode={setMeetJoinMode}
            onAccepted={setMeetAccepted}
            onLeave={onClose}
          />
        )}
        {platform === 'github' && (
          <>
            {gh === null ? (
              <div className="mb-4 flex items-center gap-[10px] rounded-[9px] border border-(--border-subtle) bg-(--surface-app) p-[14px] font-sans text-[12.5px] font-normal leading-normal text-(--text-tertiary)">
                <Icon name="loader" size={15} className="flex-none animate-spin" />
                {t('checkingGithubSetup')}
              </div>
            ) : !gh.enabled ? (
              <div className="mb-4 flex items-start gap-[10px] rounded-[9px] border border-(--border-subtle) bg-(--surface-app) p-[14px] font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-tertiary)">
                <Icon name="info" size={15} className="mt-[1px] flex-none" />
                <span>{t('githubNotConfigured')}</span>
              </div>
            ) : gh.installations.length === 0 ? (
              <div className="mb-4 rounded-[9px] border border-(--border-subtle) bg-(--surface-app) p-[14px]">
                <div className="font-sans text-[13.5px] font-semibold leading-normal text-(--text-primary)">
                  {t('connectGithubTitle')}
                </div>
                <div className="mt-[3px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
                  {t('connectGithubDescription')}
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <Button size="sm" onClick={() => void openGhInstall()}>
                    <span className="flex h-4 w-4 items-center justify-center">
                      <GithubMark color="#fff" />
                    </span>
                    {t('workspaceFields.installGithubApp')}
                  </Button>
                  <button
                    type="button"
                    className="lnk inline-flex items-center gap-[6px]"
                    onClick={() => void syncGh()}
                  >
                    <Icon
                      name={ghSyncing ? 'loader' : 'refresh-cw'}
                      size={13}
                      className={ghSyncing ? 'animate-spin' : undefined}
                    />
                    {t('workspaceFields.installedSync')}
                  </button>
                  <span className="font-sans text-[11px] font-normal leading-normal text-(--text-tertiary)">
                    {t('workspaceFields.opensGithub')}
                  </span>
                </div>
              </div>
            ) : (
              <>
                <div className="mb-4">
                  <GithubConnectedBanner
                    onManage={() => void openGhInstall()}
                    appSlug={githubApp.appSlug}
                    onGithubApp={githubApp.openDialog}
                  />
                </div>
                {(() => {
                  // The picker lists EVERY repo the GitHub App can see (ghRepos).
                  // Workspace + already-authorized repos are directly watchable.
                  // An unauthorized row may be selected so the user can finish
                  // review/check settings first; the review panel then opens the
                  // grant dialog at the minimum required tier. The CP still 409s an
                  // unauthorized watch as the backstop.
                  const pickedRepo = ghRepos?.find((r) => r.fullName === ghRepoPick)
                  const q = ghQ.trim().toLowerCase()
                  const wsLc = wsRepo?.toLowerCase() ?? null
                  const tierOf = (fullName: string, repoId?: string) => {
                    const tier =
                      findGithubRepoAuthorization(authorizedRepos, repoId, fullName)?.access ??
                      installationGrantAccess(fullName, installationGrants)
                    return tier === 'none' ? undefined : tier
                  }
                  const reposLoading = ghRepos === null
                  const grantsLoading =
                    agentReposData === undefined || (agentGrantsData === undefined && agentGrantsError === undefined)
                  // Both must be in before rows render — otherwise grants-still-
                  // loading would paint every row as unauthorized.
                  const loading = reposLoading || grantsLoading
                  // Row source. GitHub-App and scratch workspaces list every
                  // App-visible repo; scratch simply has no implicit workspace
                  // row. A manual GitHub workspace remains fixed to its repo.
                  const wsMeta = wsLc ? ghRepos?.find((r) => r.fullName.toLowerCase() === wsLc) : undefined
                  const listSource: {
                    fullName: string
                    repoId?: string
                    private: boolean
                    description: string | null
                  }[] = canAuthorizeAdditionalRepos
                    ? (ghRepos ?? [])
                    : wsRepo
                      ? [
                          {
                            fullName: wsRepo,
                            private: wsMeta ? wsMeta.private : true,
                            description: wsMeta?.description ?? null
                          }
                        ]
                      : []
                  // Filtered by the query; workspace + authorized ones surface
                  // first (stable sort keeps GitHub's order within each rank).
                  const repoRows = listSource
                    .filter((r) => !q || r.fullName.toLowerCase().includes(q))
                    .map((r) => {
                      const lc = r.fullName.toLowerCase()
                      return {
                        repo: r,
                        watched: repoFullyWatched(lc),
                        isWorkspace: wsLc === lc,
                        authTier: tierOf(r.fullName, r.repoId)
                      }
                    })
                    .sort((a, b) => {
                      const ra = a.isWorkspace ? 0 : a.authTier ? 1 : 2
                      const rb = b.isWorkspace ? 0 : b.authTier ? 1 : 2
                      return ra - rb
                    })
                  // A typed owner/repo the current metadata roster doesn't
                  // cover — offer to authorize / pick it anyway; the CP
                  // re-validates against the installations either way.
                  const typedRepo = ghTypedRepo
                  const typedLc = typedRepo?.toLowerCase() ?? null
                  const typedInList = !!typedLc && listSource.some((r) => r.fullName.toLowerCase() === typedLc)
                  const typedWatched = !!typedLc && repoFullyWatched(typedLc)
                  const typedWorkspace = !!typedLc && wsLc === typedLc
                  const typedAuthorized = !!typedRepo && tierOf(typedRepo) !== undefined
                  return (
                    <div className="fld relative mb-[18px] min-w-0">
                      <span className="fldlbl">{t('repository')}</span>
                      <AnchoredFlyout
                        role="dialog"
                        ariaLabel={t('repository')}
                        width={240}
                        matchTriggerWidth
                        maxHeight={340}
                        align="start"
                        className="p-2!"
                        triggerClassName="flex min-w-0"
                        open={ghRepoOpen}
                        onOpenChange={(next) => (next ? toggleGhRepo() : setGhRepoOpen(false))}
                        trigger={({ toggle }) => {
                          const face = (
                            <span className="inline-flex min-w-0 flex-1 items-center gap-[7px]">
                              {ghPickAccount ? (
                                <>
                                  <Icon name="layers" size={16} color="var(--text-tertiary)" className="flex-none" />
                                  <span className="min-w-0 flex-1 truncate font-sans text-[12.5px] font-medium leading-normal">
                                    {tWorkspaceEdit.rich('allRepositoriesIn', {
                                      account: ghPickAccount,
                                      mono: (chunks) => <span className="mono">{chunks}</span>
                                    })}
                                  </span>
                                </>
                              ) : ghRepoPick ? (
                                <>
                                  <Icon
                                    name={pickedRepo && !pickedRepo.private ? 'book-bookmark' : 'lock'}
                                    size={16}
                                    color="var(--text-tertiary)"
                                    className="flex-none"
                                  />
                                  <span
                                    className="min-w-0 flex-1 truncate font-mono text-[12.5px] font-medium leading-normal"
                                    title={ghRepoPick}
                                  >
                                    {ghRepoPick}
                                  </span>
                                </>
                              ) : (
                                <>
                                  <span className="imark h-4 w-4 flex-none border-0 bg-transparent">
                                    <GithubMark color="var(--text-secondary)" />
                                  </span>
                                  <span className="truncate text-(--text-tertiary)">
                                    {loading ? t('loadingRepositories') : t('pickRepository')}
                                  </span>
                                </>
                              )}
                            </span>
                          )
                          return (
                            <button
                              type="button"
                              aria-haspopup="dialog"
                              aria-expanded={ghRepoOpen}
                              className="inp w-full min-w-0 cursor-pointer gap-2 text-left"
                              onClick={toggle}
                            >
                              {face}
                              <Icon name="chevron-down" size={15} color="var(--text-tertiary)" />
                            </button>
                          )
                        }}
                      >
                        {() => (
                          <div onKeyDown={roveSearchList}>
                            <input
                              aria-label={t('workspaceFields.searchOwnerRepo')}
                              className="fsearch h-10 rounded-md px-3 font-sans text-[13px] font-medium leading-normal"
                              value={ghQ}
                              onChange={(e) => setGhQ(e.target.value)}
                              placeholder={t('workspaceFields.searchOwnerRepo')}
                            />
                            {loading ? (
                              <div className="px-2 py-[7px] font-sans text-[11px] font-normal leading-normal text-(--text-tertiary)">
                                {t('loadingRepositories')}
                              </div>
                            ) : (
                              <>
                                {ghReposError === 'failed' && (
                                  <div className="flex items-center gap-2 px-2 py-[7px] font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">
                                    <span className="min-w-0 flex-1">{t('githubRepositoriesLoadError')}</span>
                                    <button
                                      type="button"
                                      className="lnk flex-none text-[12px]"
                                      onClick={() => {
                                        invalidateGithubRepoRosterCache()
                                        setGhReposError(null)
                                        setGhPrivateReposHidden(false)
                                        setGhRepos(null) // re-arms the roster effect
                                        setGhReposNonce((value) => value + 1)
                                      }}
                                    >
                                      {t('workspaceFields.retry')}
                                    </button>
                                  </div>
                                )}
                                {canAuthorizeAdditionalRepos &&
                                  (gh?.installations ?? [])
                                    .filter(
                                      (installation) =>
                                        !installation.suspended &&
                                        (!q || installation.accountLogin.toLowerCase().includes(q))
                                    )
                                    .map((installation) => {
                                      const key = installationScopeKey(installation.accountLogin)
                                      const watched = repoFullyWatched(key)
                                      const authTier = tierOf(key)
                                      // Only an organization owner authorizes a whole installation.
                                      const blocked = !authTier && !(isOwner && canEditAgent)
                                      const disabled = watched || blocked
                                      return (
                                        <button
                                          key={'installation:' + installation.installationId}
                                          data-installation={installation.installationId}
                                          className={`fopt min-h-[46px] items-center gap-3 px-2 py-2 ${disabled ? 'cursor-default opacity-55' : ''}`}
                                          disabled={disabled}
                                          onClick={() => {
                                            if (disabled) return
                                            setGhRepoPick(key)
                                            setGhRepoOpen(false)
                                          }}
                                        >
                                          <Icon
                                            name="layers"
                                            size={16}
                                            color="var(--text-secondary)"
                                            className="flex-none"
                                          />
                                          <span className="flex min-w-0 flex-1 flex-col items-start gap-[2px] overflow-hidden">
                                            <span className="block w-full min-w-0 truncate font-sans text-[12.5px] font-semibold leading-normal text-(--text-primary)">
                                              {tWorkspaceEdit.rich('allRepositoriesIn', {
                                                account: installation.accountLogin,
                                                mono: (chunks) => <span className="mono">{chunks}</span>
                                              })}
                                            </span>
                                            <span className="block w-full min-w-0 truncate font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                                              {watched
                                                ? t('alreadyWatchedByAgent')
                                                : authTier
                                                  ? t('authorizedForAgent')
                                                  : blocked
                                                    ? t('askOwnerToAuthorizeInstallation')
                                                    : t('notAuthorizedReviewAccess')}
                                            </span>
                                          </span>
                                          {watched ? (
                                            <span className="badge flex-none bg-(--surface-active) text-(--text-tertiary)">
                                              {t('added')}
                                            </span>
                                          ) : (
                                            <>
                                              {authTier ? (
                                                <span className={REPOSITORY_ACCESS_BADGE[authTier]}>{authTier}</span>
                                              ) : blocked ? null : (
                                                <span className="badge flex-none bg-(--surface-app) text-(--brand-soft-text)">
                                                  {t('authorize')}
                                                </span>
                                              )}
                                              {ghRepoPick === key && (
                                                <Icon name="check" size={17} color="var(--brand)" />
                                              )}
                                            </>
                                          )}
                                        </button>
                                      )
                                    })}
                                {repoRows.map(({ repo, watched, isWorkspace, authTier }) => {
                                  const unauthorized = !isWorkspace && !authTier
                                  const editable = canEditAgent && canAuthorizeAdditionalRepos
                                  // Unauthorized + no edit rights ⇒ dead row (an
                                  // editor must authorize it first).
                                  const blockedNoEdit = unauthorized && !editable
                                  const disabled = watched || blockedNoEdit
                                  return (
                                    <button
                                      key={repo.fullName}
                                      className={`fopt min-h-[46px] items-center gap-3 px-2 py-2 ${disabled ? 'cursor-default opacity-55' : ''}`}
                                      disabled={disabled}
                                      onClick={() => {
                                        if (disabled) return
                                        setGhRepoPick(repo.fullName)
                                        setGhRepoOpen(false)
                                      }}
                                    >
                                      <Icon
                                        name={repo.private ? 'lock' : 'book-bookmark'}
                                        size={16}
                                        color="var(--text-tertiary)"
                                        className="flex-none"
                                      />
                                      <span className="flex min-w-0 flex-1 flex-col items-start gap-[2px] overflow-hidden">
                                        <span
                                          className="block w-full min-w-0 truncate font-mono text-[12.5px] font-semibold leading-normal text-(--text-primary)"
                                          title={repo.fullName}
                                        >
                                          {repo.fullName}
                                        </span>
                                        <span className="block w-full min-w-0 truncate font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                                          {watched
                                            ? t('alreadyWatchedByAgent')
                                            : isWorkspace
                                              ? t('agentWorkspaceRepository')
                                              : authTier
                                                ? (repo.description ?? t('authorizedForAgent'))
                                                : blockedNoEdit
                                                  ? t('askEditorToAuthorize')
                                                  : (repo.description ?? t('notAuthorizedReviewAccess'))}
                                        </span>
                                      </span>
                                      {watched ? (
                                        <span className="badge flex-none bg-(--surface-active) text-(--text-tertiary)">
                                          {t('added')}
                                        </span>
                                      ) : (
                                        <>
                                          {isWorkspace ? (
                                            <span className="badge flex-none bg-(--surface-app) text-(--text-tertiary)">
                                              {t('workspaceFields.workspace')}
                                            </span>
                                          ) : authTier ? (
                                            <span className={REPOSITORY_ACCESS_BADGE[authTier]}>{authTier}</span>
                                          ) : blockedNoEdit ? null : (
                                            <span className="badge flex-none bg-(--surface-app) text-(--brand-soft-text)">
                                              {t('authorize')}
                                            </span>
                                          )}
                                          {ghRepoPick === repo.fullName && (
                                            <Icon name="check" size={17} color="var(--brand)" />
                                          )}
                                        </>
                                      )}
                                    </button>
                                  )
                                })}
                                {typedRepo && !typedInList && typedWatched && (
                                  <div className="fnohit">{t('agentAlreadyWatches', { repo: typedRepo })}</div>
                                )}
                                {typedRepo && !typedInList && !typedWatched && (typedWorkspace || typedAuthorized) && (
                                  <button
                                    key={`typed:${typedRepo}`}
                                    className="fopt min-h-[46px] items-center gap-3 px-2 py-2"
                                    onClick={() => {
                                      setGhRepoPick(typedRepo)
                                      setGhRepoOpen(false)
                                    }}
                                  >
                                    <Icon
                                      name="book-bookmark"
                                      size={16}
                                      color="var(--text-tertiary)"
                                      className="flex-none"
                                    />
                                    <span className="flex min-w-0 flex-1 flex-col items-start gap-[2px] overflow-hidden">
                                      <span className="block w-full min-w-0 truncate font-mono text-[12.5px] font-semibold leading-normal text-(--text-primary)">
                                        {typedRepo}
                                      </span>
                                      <span className="block w-full min-w-0 truncate font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                                        {typedWorkspace ? t('agentWorkspaceRepository') : t('authorizedForAgent')}
                                      </span>
                                    </span>
                                  </button>
                                )}
                                {typedRepo &&
                                  !typedInList &&
                                  !typedWatched &&
                                  !typedWorkspace &&
                                  !typedAuthorized &&
                                  ghExactRepoLoading && (
                                    <div className="px-2 py-[9px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
                                      {t('checkingGithubRepository')}
                                    </div>
                                  )}
                                {typedRepo &&
                                  !typedInList &&
                                  !typedWatched &&
                                  !typedWorkspace &&
                                  !typedAuthorized &&
                                  !ghExactRepoLoading && (
                                    <div className="flex min-h-[46px] items-center gap-3 px-2 py-2">
                                      <Icon name="lock" size={16} color="var(--text-tertiary)" className="flex-none" />
                                      <span className="flex min-w-0 flex-1 flex-col items-start gap-[2px] overflow-hidden">
                                        <span className="block w-full min-w-0 truncate font-mono text-[12.5px] font-semibold leading-normal text-(--text-primary)">
                                          {typedRepo}
                                        </span>
                                        <span className="block w-full min-w-0 font-sans text-[12px] font-normal leading-[1.4] text-(--text-tertiary)">
                                          {t('notInListAuthorize')}
                                        </span>
                                      </span>
                                      {canEditAgent && canAuthorizeAdditionalRepos && (
                                        <button
                                          type="button"
                                          className="lnk flex-none text-[12px]"
                                          onClick={() => {
                                            setAuthRepoFor({
                                              repo: typedRepo,
                                              access: ghNeededAccess === 'none' ? 'read' : ghNeededAccess
                                            })
                                            setGhRepoOpen(false)
                                          }}
                                        >
                                          {t('authorizeEllipsis')}
                                        </button>
                                      )}
                                    </div>
                                  )}
                                {repoRows.length === 0 && !typedRepo && !ghReposError && (
                                  <div className="px-2 py-[9px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
                                    {!canAuthorizeAdditionalRepos
                                      ? t('noWatchableRepositories', { query: ghQ })
                                      : (ghRepos ?? []).length === 0
                                        ? t('noGithubRepositoriesVisible')
                                        : t('noRepositoriesMatch', { query: ghQ })}
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        )}
                      </AnchoredFlyout>
                      {ghPrivateReposHidden ? (
                        <GithubPrivateReposNotice profileHref={orgPath('/profile#sign-in-methods')} />
                      ) : null}
                      <div className="font-sans text-[11.5px] font-normal leading-[1.4] text-(--text-tertiary)">
                        {isGithubAppWs
                          ? t('githubAppRepositoryList')
                          : agent.workspace.mode === 'scratch'
                            ? t('scratchGithubAccess')
                            : t('manualGithubAccess')}{' '}
                        {t('reviewSettingsAccess')}
                      </div>
                    </div>
                  )
                })()}
                <FamilyCards
                  families={GH_FAMILIES}
                  tilesOf={(fam) => GH_TRIGGER_TILES[fam] ?? []}
                  // A family the picked repo is already watched for is not a
                  // second trigger — it is edited on the agent page.
                  takenOf={(fam) => ghPickedWatched.has(fam)}
                  onOf={(fam) => ghFams.has(fam)}
                  onToggle={toggleGhFam}
                  modeOf={ghModeOf}
                  onPick={(fam, mode) => setGhModes((prev) => ({ ...prev, [fam]: mode }))}
                  familyAttr="data-github-family"
                  triggerAttr="data-github-trigger"
                  titleOf={(mode, fam) =>
                    mode === 'mention'
                      ? githubMentionUsage(agent.name, ghTeamOwner)
                      : githubTriggerTooltip(mode, agent.name, fam)
                  }
                  // Reviews and Checks ride the change-proposal subject, so the format section lives in
                  // that card's body and nowhere else; the label filter rides every thread subject.
                  bodyExtra={(fam) => (
                    <div className="flex flex-col gap-3">
                      {githubFamilyCarriesReviews(fam) && (
                        <GithubReviewSettings
                          layout="format"
                          value={{ reviewPolicy: ghReviewPolicy, reportingMode: ghReportingMode }}
                          onReviewPolicyChange={(policy) => {
                            setGhReviewPolicy(policy)
                            setErr(null)
                          }}
                          onReportingModeChange={(m) => {
                            setGhReportingMode(m)
                            setErr(null)
                          }}
                          repoAccess={ghRepoAccess}
                          installation={ghSelectedInstallation}
                          publicRepo={ghSelectedRepo ? !ghSelectedRepo.private : false}
                          repoSelected={Boolean(ghRepoPick)}
                          canAuthorizeRepo={
                            canEditAgent &&
                            (ghPickAccount
                              ? isOwner
                              : ghRepoAccess === 'none' ||
                                ghSelectedIsWorkspace ||
                                ghSelectedAuthorization !== undefined ||
                                ghSelectedGrantCovered)
                          }
                          authorizingRepo={ghAccessSaving}
                          onAuthorizeRepo={() => void authorizeSelectedRepo()}
                        />
                      )}
                      {(fam === 'pull_request' || fam === 'issues') && (
                        <LabelFilterField
                          collapsible
                          value={ghLabels[fam] ?? []}
                          onChange={(labels) => setGhLabels((prev) => ({ ...prev, [fam]: labels }))}
                        />
                      )}
                    </div>
                  )}
                />
              </>
            )}
          </>
        )}
        {platform === 'gitea' && (
          <>
            {gt.error ? (
              <div className="mb-4 font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">
                {t('giteaLoadError', { error: gt.error })}
              </div>
            ) : gt.loading ? (
              <LoadingState size={20} padding={16} />
            ) : gt.empty ? (
              <div className="mb-4">
                <GiteaNoRepositoriesNotice
                  connected={gt.connected}
                  enabled={gt.enabled}
                  integrationsHref={orgPath('/integrations')}
                  onSync={gt.reload}
                  syncing={gt.reloading}
                />
              </div>
            ) : (
              <>
                <div className="mb-[18px]">
                  <GiteaRepositoryField
                    value={gtPicked?.repoPath ?? ''}
                    icon="book-bookmark"
                    loading={false}
                    open={gtOpen}
                    query={gtQ}
                    onToggle={() => {
                      setGtQ('')
                      setGtOpen((value) => !value)
                    }}
                    onClose={() => setGtOpen(false)}
                    onQueryChange={setGtQ}
                    error={
                      gtAlreadyWatched
                        ? `This agent already watches ${gtPicked?.repoPath ?? 'this repository'}.`
                        : undefined
                    }
                  >
                    {gtMatches.map((choice) => (
                      <GiteaRepositoryOption
                        key={choice.repoId}
                        choice={choice}
                        selected={gtRepo === choice.repoId}
                        onSelect={() => pickGtRepository(choice)}
                      />
                    ))}
                    {gtMatches.length === 0 && <div className="fnohit">{t('noRepositoriesMatch', { query: gtQ })}</div>}
                  </GiteaRepositoryField>
                </div>

                {!gtRepoAuthorized && (
                  <div className="mb-4 flex items-start gap-2 rounded-[9px] border border-(--border-subtle) bg-(--surface-sunken) px-3 py-[11px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
                    <Icon name="shield-exclamation-point" size={14} className="mt-[1px] flex-none" />
                    <span>
                      {t('giteaNotAuthorized', {
                        agent: agentLabel(agent),
                        repo: gtPicked?.repoPath ?? t('thisRepository')
                      })}
                    </span>
                  </div>
                )}

                <FamilyCards
                  families={GT_FAMILIES}
                  tilesOf={(fam) => GT_TRIGGER_TILES[fam] ?? []}
                  takenOf={(fam) => gtPickedWatched.has(fam)}
                  onOf={(fam) => gtFams.has(fam)}
                  onToggle={(fam) =>
                    setGtFams((current) => {
                      const next = new Set(current)
                      if (next.has(fam)) next.delete(fam)
                      else next.add(fam)
                      return next
                    })
                  }
                  modeOf={gtModeOf}
                  onPick={(fam, mode) => setGtModes((current) => ({ ...current, [fam]: mode }))}
                  familyAttr="data-gitea-family"
                  triggerAttr="data-gitea-trigger"
                  titleOf={(mode, fam) =>
                    mode === 'mention'
                      ? giteaMentionUsage(agent.name, gtTeamOwner)
                      : giteaTriggerTooltip(mode, agent.name, fam)
                  }
                  bodyExtra={(fam) => (
                    <div className="flex flex-col gap-3">
                      {giteaFamilyCarriesReviews(fam) && (
                        <GiteaReviewSettings
                          value={{ reviewPolicy: gtReviewPolicy, reportingMode: gtReportingMode }}
                          onReviewPolicyChange={setGtReviewPolicy}
                          onReportingModeChange={setGtReportingMode}
                          repositoryReady={!gtPicked?.binding || gtPicked.binding.state !== 'provisioning'}
                          layout="format"
                        />
                      )}
                      {(fam === 'merge_request' || fam === 'issues') && (
                        <LabelFilterField
                          collapsible
                          value={gtLabels[fam] ?? []}
                          onChange={(labels) => setGtLabels((prev) => ({ ...prev, [fam]: labels }))}
                        />
                      )}
                    </div>
                  )}
                />
              </>
            )}
          </>
        )}

        {platform === 'azure-devops' && (
          <>
            {az.error ? (
              <AzureDevOpsRepositoryError picker={az} />
            ) : az.loading ? (
              <LoadingState size={20} padding={16} />
            ) : !az.enabled || !az.connected ? (
              <div className="mb-4">
                <AzureDevOpsNoRepositoriesNotice
                  connected={az.connected}
                  enabled={az.enabled}
                  integrationsHref={orgPath('/integrations')}
                  onSync={az.reload}
                  syncing={az.reloading}
                />
              </div>
            ) : azChoices.length === 0 ? (
              <div
                data-azure-devops-no-bound=""
                className="mb-4 flex items-start gap-2 rounded-[9px] border border-(--border-subtle) bg-(--surface-sunken) px-3 py-[11px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)"
              >
                <Icon name="folder-git-2" size={14} className="mt-[1px] flex-none" />
                <span>{t('azureDevOpsNoBoundRepository', { agent: agentLabel(agent) })}</span>
              </div>
            ) : (
              <>
                <div className="mb-[18px]">
                  <AzureDevOpsRepositoryField
                    value={azPicked?.repoPath ?? ''}
                    icon="book-bookmark"
                    loading={false}
                    open={azOpen}
                    query={azQ}
                    onToggle={() => {
                      setAzQ('')
                      setAzOpen((value) => !value)
                    }}
                    onClose={() => setAzOpen(false)}
                    onQueryChange={setAzQ}
                    error={
                      azAlreadyWatched
                        ? `This agent already watches ${azPicked?.repoPath ?? 'this repository'}.`
                        : az.listError
                          ? t('azureDevOpsLoadError', { error: az.listError })
                          : undefined
                    }
                  >
                    {azMatches.map((choice) => (
                      <AzureDevOpsRepositoryOption
                        key={choice.repositoryId}
                        choice={choice}
                        selected={azRepo === choice.repoId}
                        onSelect={() => pickAzRepository(choice)}
                      />
                    ))}
                    {azMatches.length === 0 && <div className="fnohit">{t('noRepositoriesMatch', { query: azQ })}</div>}
                  </AzureDevOpsRepositoryField>
                </div>

                {!azRepoAuthorized && (
                  <div className="mb-4 flex items-start gap-2 rounded-[9px] border border-(--border-subtle) bg-(--surface-sunken) px-3 py-[11px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
                    <Icon name="shield-exclamation-point" size={14} className="mt-[1px] flex-none" />
                    <span>
                      {t('azureDevOpsNotAuthorized', {
                        agent: agentLabel(agent),
                        repo: azPicked?.repoPath ?? t('thisRepository')
                      })}
                    </span>
                  </div>
                )}

                <FamilyCards
                  families={AZ_FAMILIES}
                  tilesOf={(fam) => AZ_TRIGGER_TILES[fam] ?? []}
                  takenOf={(fam) => azPickedWatched.has(fam)}
                  onOf={(fam) => azFams.has(fam)}
                  onToggle={(fam) =>
                    setAzFams((current) => {
                      const next = new Set(current)
                      if (next.has(fam)) next.delete(fam)
                      else next.add(fam)
                      return next
                    })
                  }
                  modeOf={azModeOf}
                  onPick={(fam, mode) => setAzModes((current) => ({ ...current, [fam]: mode }))}
                  familyAttr="data-azure-devops-family"
                  triggerAttr="data-azure-devops-trigger"
                  titleOf={(mode, fam) =>
                    mode === 'mention'
                      ? azureDevOpsMentionUsage(agent.name)
                      : azureDevOpsTriggerTooltip(mode, agent.name, fam)
                  }
                  bodyExtra={(fam) =>
                    azureDevOpsFamilyCarriesReviews(fam) ? (
                      <AzureDevOpsReviewSettings
                        value={{ reviewPolicy: azReviewPolicy, reportingMode: azReportingMode }}
                        onReviewPolicyChange={setAzReviewPolicy}
                        onReportingModeChange={setAzReportingMode}
                        layout="format"
                      />
                    ) : null
                  }
                />
              </>
            )}
          </>
        )}

        {platform === 'gitlab' && (
          <>
            {gl.error ? (
              <div className="mb-4 font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">
                {t('gitlabLoadError', { error: gl.error })}
              </div>
            ) : gl.loading ? (
              <LoadingState size={20} padding={16} />
            ) : gl.empty ? (
              <div className="mb-4">
                <GitlabNoProjectsNotice
                  connected={gl.connected}
                  enabled={gl.enabled}
                  onConnect={() => void gl.connect()}
                  onSync={gl.reload}
                  syncing={gl.reloading}
                />
              </div>
            ) : (
              <>
                <div className="mb-4">
                  <GitlabProjectField
                    value={glPicked?.projectPath ?? ''}
                    icon="book-bookmark"
                    loading={false}
                    open={glOpen}
                    query={glQ}
                    onToggle={() => {
                      setGlQ('')
                      setGlOpen((value) => !value)
                    }}
                    onClose={() => setGlOpen(false)}
                    onQueryChange={setGlQ}
                    error={
                      gl.provisionError
                        ? `Couldn’t set up that project — ${gl.provisionError}`
                        : glAlreadyWatched
                          ? `This agent already watches ${glPicked?.projectPath ?? 'this project'}.`
                          : undefined
                    }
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
                    {glMatches.length === 0 && (
                      <GitlabNoProjectMatch searching={gl.searching}>
                        {t('noProjectsMatch', { query: glQ })}
                      </GitlabNoProjectMatch>
                    )}
                  </GitlabProjectField>
                </div>
                {/* §8.3 — stated where the pick is, not only inside the closed dropdown. */}
                {!glProjectAuthorized && (
                  <div className="mb-4 flex items-start gap-2 rounded-[9px] border border-(--border-subtle) bg-(--surface-sunken) px-3 py-[11px] font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">
                    <Icon name="shield-exclamation-point" size={14} className="mt-[1px] flex-none" />
                    <span>{t('gitlabNotAuthorized', { project: glPicked?.projectPath ?? t('thisProject') })}</span>
                  </div>
                )}
                <FamilyCards
                  families={GL_FAMILIES}
                  tilesOf={(fam) => GL_TRIGGER_TILES[fam] ?? []}
                  // A family the picked project is already watched for is not a
                  // second trigger — it is edited on the agent page.
                  takenOf={(fam) => glPickedWatched.has(fam)}
                  onOf={(fam) => glFams.has(fam)}
                  onToggle={toggleGlFam}
                  modeOf={glModeOf}
                  onPick={(fam, mode) => setGlModes((prev) => ({ ...prev, [fam]: mode }))}
                  familyAttr="data-gitlab-family"
                  triggerAttr="data-gitlab-trigger"
                  titleOf={(mode, fam) =>
                    mode === 'mention' ? gitlabMentionUsage(agent.name) : gitlabTriggerTooltip(mode, agent.name, fam)
                  }
                  // Reviews and the run note ride the merge-request subject only; the label filter, every thread subject.
                  bodyExtra={(fam) => (
                    <div className="flex flex-col gap-3">
                      {gitlabFamilyCarriesReviews(fam) && (
                        <GitlabReviewSettings
                          layout="format"
                          value={{ reviewPolicy: glReviewPolicy, reportingMode: glReportingMode }}
                          onReviewPolicyChange={(policy) => {
                            setGlReviewPolicy(policy)
                            setErr(null)
                          }}
                          onReportingModeChange={(mode) => {
                            setGlReportingMode(mode)
                            setErr(null)
                          }}
                          projectBotReady={!glPicked?.binding || glPicked.binding.state !== 'provisioning'}
                        />
                      )}
                      {(fam === 'merge_request' || fam === 'issues') && (
                        <LabelFilterField
                          collapsible
                          value={glLabels[fam] ?? []}
                          onChange={(labels) => setGlLabels((prev) => ({ ...prev, [fam]: labels }))}
                        />
                      )}
                    </div>
                  )}
                />
              </>
            )}
          </>
        )}
        {wizard && !identityHidden && (
          <div className="mb-2 flex items-center justify-between gap-3">
            <div className="fldlbl">{t('botIdentity')}</div>
            {/* The fragment's way back to its own simpler pane (Slack's built-in
                app). Presentation is the chassis's; the action is the module's. */}
            {identityView?.actionLabel && (
              <button
                type="button"
                onClick={() => identityRef.current?.headerAction?.onSelect()}
                className="flex cursor-pointer items-center gap-[5px] border-0 bg-transparent p-0 font-sans text-[12px] font-semibold leading-normal text-(--brand)"
              >
                <Icon name="undo-2" size={13} />
                {identityView.actionLabel}
              </button>
            )}
          </div>
        )}
        {/* A bot is installed on one agent at a time and OUTLIVES its integration:
            reuse a freed / builtin one, or create a new bot for this platform.
            (Webhook and GitHub are bot-less — their bodies render above instead.) */}
        {wizard && !identityHidden && (
          <RadioGroup
            value={mode}
            aria-label={t('identityLabel')}
            className="mb-3 grid grid-cols-1 gap-[10px] desktop:grid-cols-2"
          >
            {(
              [
                {
                  key: 'create' as const,
                  icon: 'key-round',
                  title: t('createNewBot'),
                  desc: hintsT(wizard.identityCards(region).create)
                },
                {
                  key: 'existing' as const,
                  icon: 'bot',
                  title: t('useExistingBot'),
                  desc: hintsT(wizard.identityCards(region).existing)
                }
              ] as const
            ).map((t) => {
              const on = mode === t.key
              return (
                <RadioItem
                  value={t.key}
                  key={t.key}
                  className={`${on ? 'ptile on' : 'ptile'} cursor-pointer items-start text-left`}
                  onClick={() => setModePick(t.key)}
                >
                  <span
                    className={`flex h-[30px] w-[30px] flex-none items-center justify-center rounded-[7px] border bg-(--surface-card) ${
                      on ? 'border-(--border-strong) bg-(--surface-hover)' : 'border-(--border-default)'
                    }`}
                  >
                    <Icon name={t.icon} size={16} color={on ? 'var(--brand)' : 'var(--text-tertiary)'} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="font-sans text-[13px] font-semibold leading-normal">{t.title}</div>
                    <div className="mt-[3px] whitespace-nowrap font-sans text-[12px] font-normal leading-[1.4] text-(--text-tertiary)">
                      {t.desc}
                    </div>
                  </div>
                  <span
                    className={`mt-[3px] h-[14px] w-[14px] flex-none rounded-full bg-(--surface-card) ${
                      on ? 'border-4 border-(--brand)' : 'border-[1.5px] border-(--border-strong)'
                    }`}
                  />
                </RadioItem>
              )
            })}
          </RadioGroup>
        )}
        {wizard && mode === 'existing' && !identityHidden && (
          <div className="mb-4 overflow-hidden rounded-[9px] border border-(--border-subtle)">
            {freeBots.length === 0 && (
              <div className="px-[14px] py-[18px] text-center font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-tertiary)">
                {t('noFreeBots')}
              </div>
            )}
            {freeBots.map((b) => {
              const on = b.id === selectedBotId
              return (
                <div
                  key={b.id}
                  onClick={() => setBotPick(b.id)}
                  className={`flex cursor-pointer items-center gap-[10px] border-b border-(--border-subtle) px-[13px] py-[11px] ${
                    on ? 'bg-(--surface-hover)' : 'bg-(--surface-card)'
                  }`}
                >
                  <span className="flex h-7 w-7 flex-none items-center justify-center rounded-[7px] border border-(--border-default) bg-(--surface-card)">
                    <span className="imark h-4 w-4 border-0 bg-transparent">
                      <PlatformMark platform={platform} />
                    </span>
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-[7px]">
                      <span className="mono text-[13px] font-semibold">{b.name}</span>
                      {b.freedFromAgent && (
                        <span className="badge bg-(--surface-active) text-(--text-tertiary)">
                          {t('freedFrom', { agent: b.freedFromAgent })}
                        </span>
                      )}
                      {b.prebuilt && (
                        <span className="badge bg-(--surface-active) text-(--text-tertiary)">{t('builtin')}</span>
                      )}
                    </div>
                    <div className="mt-[2px] font-sans text-[12px] font-normal leading-[1.4] text-(--text-tertiary)">
                      {t('createdBy', {
                        creator: b.createdBy ? creatorLabel(b.createdBy, me) : b.prebuilt ? 'AgentConnect' : '—'
                      })}{' '}
                      · {fmtAgo(b.lastUsedAt)}
                    </div>
                  </div>
                  <span
                    className={`h-[14px] w-[14px] flex-none rounded-full bg-(--surface-card) ${
                      on ? 'border-4 border-(--brand)' : 'border-[1.5px] border-(--border-strong)'
                    }`}
                  />
                </div>
              )
            })}
          </div>
        )}
        {/* The active platform's fragment. Keyed by platform so its whole
            sub-form resets by construction on a platform switch. */}
        {wizard && <wizard.Body key={platform} agent={agent} host={host} />}
        <div
          className={`flex items-start gap-2 font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-tertiary) ${platform === 'api' || platform === GOOGLE_MEETING ? 'hidden' : ''}`}
        >
          <Icon name="hash" size={14} className="mt-[1px] flex-none" />
          <span>
            {platform === 'webhook'
              ? 'Each POST starts a session; retries are de-duplicated by the X-AC-Delivery-Key header.'
              : isCodeHostProvider(platform)
                ? CODE_HOST_SUBSCRIPTION_HINT[platform]
                : (() => {
                    const hint = wizard?.inviteHint(region)
                    return hint
                      ? hintsT(hint.key, {
                          target: hintsT(hint.values.target),
                          platform: hintsT(hint.values.platform)
                        })
                      : null
                  })()}
          </span>
          {docsPath && (
            <a
              className="lnk ml-auto flex-none text-[12px]"
              href={docsPageUrl(docsPath, locale)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t('setupGuide')}
              <Icon name="arrow-up-right" size={12} />
            </a>
          )}
        </div>
        {shareToggleAvailable && !identityHidden && (
          <label className="mt-[14px] flex cursor-pointer items-start gap-2.5 rounded-md border border-(--border) px-3 py-[11px]">
            <input
              type="checkbox"
              className="mt-[2px] flex-none"
              checked={wantShared}
              disabled={mode === 'existing' && !!selectedBot?.shareable}
              onChange={(e) => setShared(e.target.checked)}
            />
            <span className="font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-2)">
              <span className="font-medium text-(--text-1)">{t('sharedBot')}</span> — {t('sharedBotDescription')}
              {mode === 'existing' && selectedBot?.shareable ? ` ${t('alreadyShared')}` : ''}
            </span>
          </label>
        )}
        {err && (
          <div className="mt-[14px] flex items-start gap-2 rounded-md border border-(--status-error) bg-(--status-error-soft) px-3 py-[11px] font-sans text-[12.5px] font-normal leading-[1.5] text-(--status-error)">
            <Icon name="triangle-exclamation-point" size={15} className="mt-[1px] flex-none" />
            {err}
          </div>
        )}
      </div>
      <div className="modalfoot">
        <div className="flex-1" />
        {!footerDone && (
          <Button variant="ghost" onClick={onClose}>
            {t('cancel')}
          </Button>
        )}
        {/* A fragment whose commit is an inline button of its own (Slack's
            built-in pane, the Feishu deeplink) publishes the primary away. */}
        {!identityHidden && !footer.hidden && (
          <Button onClick={footer.act} className={footer.enabled && !saving ? undefined : 'cursor-default opacity-50'}>
            <Icon
              name={
                (platform === 'webhook' && createdHook) || footerDone
                  ? 'check'
                  : platform === 'api' || platform === GOOGLE_MEETING
                    ? 'plus'
                    : 'plug'
              }
              size={15}
            />
            {saving
              ? platform === 'api'
                ? t('api.adding')
                : platform === GOOGLE_MEETING
                  ? meetT('adding')
                  : 'Connecting…'
              : footer.label}
          </Button>
        )}
      </div>
      {/* Repository shortcuts share the Workspace card's editor, then return to
          hook creation with the new grant pre-picked. */}
      {authRepoFor !== null && (
        <EditWorkspaceModal
          agent={appAgent}
          authorized={authorizedRepos}
          installationGrants={installationGrants}
          initialRepositoryAuthorization={{
            access: authRepoFor.access,
            ...(authRepoFor.repo ? { repo: authRepoFor.repo } : {}),
            ...(authRepoFor.installationId !== undefined ? { installationId: authRepoFor.installationId } : {})
          }}
          onInstallationGrantsChange={(rows) => void mutateAgentGrants(rows, { revalidate: false })}
          onClose={() => setAuthRepoFor(null)}
          onChanged={() => {
            void refresh()
            setAuthRepoFor(null)
          }}
          onRepositoryCreated={(row) => {
            void mutateAgentRepos((rows) => (rows ? [...rows, row] : [row]), { revalidate: false })
            setGhRepoPick(row.repoFullName)
            setGhQ('')
            setErr(null)
            setAuthRepoFor(null)
          }}
        />
      )}
      {githubApp.dialog}
    </>
  )
}

// Org-level adds offer an agent picker and remount the form when that agent changes.
export function AddIntegrationForOrgModal({
  initialPlatform,
  initialFeishuRegion,
  initialAgentId,
  onCompleted,
  onFailed,
  onClose
}: {
  initialPlatform?: Platform
  initialFeishuRegion?: FeishuRegion
  initialAgentId?: string
  onCompleted?: (summary: string) => void
  onFailed?: (message: string) => void
  onClose: () => void
}) {
  const t = useTranslations('Integrations.dialog')
  const { agents } = useConsoleData()
  // Creating an integration writes the agent's spec, so only offer the ones this
  // viewer may edit — the CP would 403 the rest.
  const choices = useMemo(() => agents.filter((a) => a.canEdit), [agents])
  const [agentId, setAgentId] = useState<string | null>(initialAgentId ?? null)
  const agent = choices.find((a) => a.id === agentId) ?? choices[0]

  if (!agent) {
    return (
      <>
        <DialogHeader icon="plug" tone="neutral" onClose={onClose}>
          {t('addIntegration')}
        </DialogHeader>
        <div className="modalbody">
          <div className="rounded-[9px] border border-(--border-subtle) bg-(--surface-app) px-4 py-5 text-center font-sans text-[12.5px] font-normal leading-[1.6] text-(--text-tertiary)">
            {t('createAgentFirst')}
          </div>
        </div>
        <div className="modalfoot">
          <Button variant="secondary" onClick={onClose}>
            {t('close')}
          </Button>
        </div>
      </>
    )
  }

  return (
    <AddIntegrationModal
      key={agent.id}
      agent={agent}
      agentChoices={choices}
      onPickAgent={setAgentId}
      onCompleted={onCompleted}
      onFailed={onFailed}
      initialPlatform={initialPlatform}
      initialFeishuRegion={initialFeishuRegion}
      onClose={onClose}
    />
  )
}
