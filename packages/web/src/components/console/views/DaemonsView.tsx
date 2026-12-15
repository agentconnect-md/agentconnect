'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import {
  POOL_LABEL,
  daemonRuntimesBlocked,
  groupFleetStatus,
  isPoolPlacementKind,
  poolLabel,
  poolFleetStatus,
  presentedDaemonStatus,
  runtimeLabel,
  runtimeWarning,
  status,
  type DaemonRow,
  type MemberSetRow,
  type StatusInfo
} from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { featureFlagEnabled } from '@/lib/feature-flags'
import { useModal } from '@/components/console/ModalProvider'
import { RestrictedLock } from '@/components/console/VisibilityField'
import { DaemonUpgradeBadge } from '@/components/console/DaemonUpgradeBadge'
import { DaemonLifecycleBadge } from '@/components/console/DaemonLifecycleBadge'
import { DaemonApprovalBadge, DaemonApprovalAction } from '@/components/console/DaemonApproval'
import { KubernetesMark, LoadingState } from '@/components/marks'
import { Button, Icon } from '@/components/ui'
import { autoUpgradeBlockedKey } from '@/lib/daemon-auto-upgrade'
import { useOrgs } from '@/lib/org-context'
import { ComputersSection } from '../ComputersSection'
import { FLEET_GRID, FLEET_ROW } from '../fleet-grid'
import ProviderKeysSection from '../ProviderKeysSection'
import { SectionHeader } from '../SectionHeader'
import { useTranslations } from 'next-intl'
import { isImeKey } from '@/lib/ime'
import { useMenuKeys } from '@/lib/menu-keys'

export default function DaemonsView() {
  const t = useTranslations('Daemons')
  const { daemons, daemonsLoading, agents, memberSets, orgSetIds } = useConsoleData()
  const { openModal } = useModal()

  // Hosted-agent count per daemon — agents assigned to it (mirrors the detail
  // view's "Agents hosted"). NOT daemon.agents, which is the active-session count.
  const hostedByDaemon = useMemo(() => {
    const map = new Map<string, number>()
    for (const a of agents) map.set(a.daemon, (map.get(a.daemon) ?? 0) + 1)
    return map
  }, [agents])

  // The pool is ONE entry, not one card per Pod: its members are install-wide
  // infrastructure every org sees, replaced without notice, and nothing here is the
  // org's to rename or detach. Everything else is a machine someone connected.
  // Flagged: where the deployment did not ask for the pool, the page shows the
  // machines only — the CP still serves it, this is whether the console names it.
  const showPool = featureFlagEnabled('daemon-pool')
  // Whose infrastructure the pool IS decides how it reads: the managed install sells it as
  // AgentConnect Cloud, and a self-hosted one is looking at its own cluster.
  const managed = featureFlagEnabled('managed')
  const poolMembers = useMemo(() => (showPool ? daemons.filter((d) => d.pool) : []), [daemons, showPool])
  const ownDaemons = useMemo(
    () =>
      daemons
        .filter((d) => !d.pool)
        .sort((a, b) => Number(b.approval?.status === 'pending') - Number(a.approval?.status === 'pending')),
    [daemons]
  )
  const pending = ownDaemons.filter((d) => d.approval?.status === 'pending').length
  // Pool agents carry the POOL sentinel, never a member id: the Pod holding the duty is
  // ephemeral, so `agentFromDto` maps a set placement to `daemon: POOL_PLACEMENT`. Counting
  // member ids reported an empty pool however many agents were placed on it.
  const poolAgents = useMemo(
    () => (showPool ? agents.filter((a) => isPoolPlacementKind(a.placementKind, a.setId, orgSetIds)).length : 0),
    [agents, orgSetIds, showPool]
  )

  // The "Daemons" label and group section share the same visibility condition.
  const showGroups = ownDaemons.length > 0 || memberSets.length > 0

  // Fleet summary for the mobile-only strip below — counted over what the page SHOWS,
  // so the pool contributes one entry rather than one per member.
  const shownStatuses = [
    ...(poolMembers.length > 0 ? [poolFleetStatus(poolMembers)] : []),
    ...ownDaemons.map((d) => d.status)
  ]
  const online = shownStatuses.filter((s) => s === 'online').length
  const paused = shownStatuses.length - online

  return (
    <div className="wrap px-4 pt-[14px] pb-1 desktop:p-0">
      {/* Desktop-only header row — on mobile the Shell app bar supplies the
          title, search and "+", so nothing renders here below 769px. */}
      <div className="mb-4 hidden min-h-[34px] items-center gap-4 desktop:flex">
        <div className="flex-1">
          <p className="psub mt-0">{t('description')}</p>
        </div>
        <Button size="sm" onClick={() => openModal('daemon')}>
          <Icon name="plus" size={15} />
          {t('addDaemon')}
        </Button>
      </div>
      {daemonsLoading && daemons.length === 0 ? (
        <LoadingState fill />
      ) : (
        <>
          {poolMembers.length === 0 && ownDaemons.length === 0 ? (
            <div className="card flex flex-col items-center gap-3 px-6 py-[44px] text-center">
              <span className="flex h-[46px] w-[46px] items-center justify-center rounded-[11px] border border-(--border-subtle) bg-(--surface-sunken)">
                <Icon name="server" size={22} color="var(--text-tertiary)" />
              </span>
              <div className="font-sans text-[15px] font-semibold leading-normal">{t('empty.title')}</div>
              <div className="max-w-[380px] font-sans text-[13px] font-normal leading-[1.55] text-(--text-secondary)">
                {t('empty.description')}
              </div>
              <Button variant="secondary" size="sm" onClick={() => openModal('daemon')}>
                <Icon name="plus" size={15} />
                {t('addDaemon')}
              </Button>
            </div>
          ) : (
            <>
              {/* Mobile-only fleet summary strip. */}
              <div className="mb-3 flex items-center gap-2 desktop:hidden">
                <span className="inline-flex items-center gap-[6px] font-sans text-[12px] font-medium leading-normal text-(--text-secondary)">
                  <span className="h-2 w-2 rounded-full bg-(--status-online)" />
                  {t('online', { count: online })}
                </span>
                <span className="inline-flex items-center gap-[6px] font-sans text-[12px] font-medium leading-normal text-(--text-secondary)">
                  <span className="h-2 w-2 rounded-full bg-(--status-paused)" />
                  {t('paused', { count: paused })}
                </span>
              </div>
              {poolMembers.length > 0 &&
                (managed ? (
                  <PoolFleetCard members={poolMembers} hosted={poolAgents} />
                ) : (
                  <ClusterFleetCard members={poolMembers} hosted={poolAgents} />
                ))}
              {ownDaemons.length > 0 && (
                <>
                  {/* Earns its place only where something else shares the page: the Cloud entry, or the groups below. */}
                  {(poolMembers.length > 0 || showGroups) && (
                    <SectionHeader
                      label={t('sections.daemons')}
                      count={ownDaemons.length}
                      action={
                        pending > 0 ? (
                          <span className="text-[12px] text-(--brand)">{t('approval.count', { count: pending })}</span>
                        ) : undefined
                      }
                      first={poolMembers.length === 0}
                    />
                  )}
                  <div className={FLEET_GRID}>
                    {ownDaemons.map((m) => (
                      <DaemonCard key={m.daemonId} m={m} hosted={hostedByDaemon.get(m.daemonId) ?? 0} />
                    ))}
                  </div>
                </>
              )}
            </>
          )}
          {/* Last, as the design orders it: the machines are the inventory, a group is what you
              point an agent at once they exist. Outside the empty-fleet branch on purpose: an org
              whose only machines were pool members still manages the groups it already made. */}
          {showGroups && <GroupsSection groups={memberSets} daemons={daemons} />}
        </>
      )}
      {/* The desktops agents operate (computer-use.md §10), beside the machines agents run on. */}
      <ComputersSection />
      <ProviderKeysSection />
    </div>
  )
}

// Daemon groups (daemon-groups.md §2) drawn as a daemon's card — no telemetry, a group has no CPU of its own to quote.
function GroupsSection({ groups, daemons }: { groups: MemberSetRow[]; daemons: DaemonRow[] }) {
  const { openModal } = useModal()
  const t = useTranslations('Daemons')
  // Group writes are owner-only: a member serves every agent placed on the group.
  const owner = useOrgs().activeOrg?.role === 'owner'

  return (
    <>
      <SectionHeader
        label={t('sections.groups')}
        count={groups.length}
        action={
          owner ? (
            <button
              className="inline-flex cursor-pointer items-center gap-[6px] border-0 bg-transparent p-0 font-sans text-[12.5px] font-medium leading-normal text-(--text-tertiary) hover:text-(--brand)"
              onClick={() => openModal('group')}
            >
              <Icon name="plus" size={13} />
              {t('newGroup')}
            </button>
          ) : undefined
        }
      />
      {groups.length === 0 ? (
        <div className="card px-4 py-[18px] font-sans text-[12.5px] font-normal leading-[1.6] text-(--text-secondary)">
          {t('groupsDescription')}
        </div>
      ) : (
        <div className={FLEET_GRID}>
          {groups.map((group) => (
            <GroupCard key={group.setId} group={group} daemons={daemons} />
          ))}
        </div>
      )}
    </>
  )
}

function GroupCard({ group, daemons }: { group: MemberSetRow; daemons: DaemonRow[] }) {
  const { openModal } = useModal()
  const t = useTranslations('Daemons')
  const { orgPath, activeOrg } = useOrgs()
  const router = useRouter()
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useMenuKeys(() => setMenuOpen(false))
  const s = status(groupFleetStatus(group, daemons))
  const members = daemons.filter((d) => group.memberDaemonIds.includes(d.daemonId))
  const serving = members.filter((d) => d.status === 'online').length
  // Names the members: the question a group answers that a count cannot. Falls back to a count once the list will not fit.
  const memberText =
    members.length === 0
      ? t('noDaemons')
      : members.length <= 2
        ? members.map((d) => d.name).join(', ')
        : t('groupMeta', { daemons: members.length, serving })
  const meta = `${memberText} · ${t('agents', { count: group.agentCount })}`
  const statusLabel =
    s.label === 'online'
      ? t('status.online')
      : s.label === 'paused'
        ? t('status.paused')
        : s.label === 'offline'
          ? t('status.offline')
          : s.label === 'reconnecting'
            ? t('status.reconnecting')
            : s.label

  return (
    // Opens the group's page, not the editor: what runs on it is the common read. Edit stays in the menu.
    <div
      className={`card click flex items-center gap-3 overflow-visible p-[14px] max-desktop:rounded-lg desktop:gap-[11px] desktop:px-4 desktop:py-[13px] ${FLEET_ROW}`}
      onClick={() => router.push(orgPath(`/daemons/groups/${group.setId}`))}
    >
      <span className="relative flex h-10 w-10 flex-none items-center justify-center rounded-md border border-(--border-subtle) bg-(--surface-sunken) desktop:h-[38px] desktop:w-[38px] desktop:rounded-[9px]">
        <Icon
          name="layers"
          size={20}
          color={serving > 0 ? 'var(--brand)' : 'var(--text-tertiary)'}
          className="desktop:h-[19px] desktop:w-[19px]"
        />
        {/* Mobile puts the status dot on the avatar corner; desktop shows it inline after the meta. */}
        <span
          className="absolute -right-[3px] -bottom-[3px] h-3 w-3 rounded-full border-2 border-(--surface-card) desktop:hidden"
          style={{ background: s.dot }}
        />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-[2px] desktop:gap-0">
        <span className="truncate font-sans text-[14px] font-semibold leading-normal desktop:text-[13.5px]">
          {group.name}
        </span>
        {/* Wraps at 375px rather than clipping the agent count — a group's meta is longer than a daemon's. */}
        <span className="line-clamp-2 font-mono text-[12px] font-normal leading-normal text-(--text-tertiary) desktop:line-clamp-1 desktop:text-[11px] desktop:leading-[1.5]">
          {meta}
        </span>
      </div>
      <StatusWord s={s} />
      <span
        className="badge flex-none px-[10px] py-[3px] text-[12px] desktop:hidden"
        style={{ background: s.bg, color: s.text }}
      >
        {statusLabel}
      </span>
      <Icon name="chevron-right" size={16} color="var(--text-tertiary)" className="desktop:hidden" />
      {/* Desktop-only like a daemon card's: below 769px the chevron leads to the group's page, which carries both. */}
      {activeOrg?.role === 'owner' && (
        <span className="relative hidden flex-none justify-end desktop:flex" onClick={(e) => e.stopPropagation()}>
          <button
            className="iconbtn h-7 w-7"
            aria-label={t('groupActions')}
            title={t('groupActions')}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <Icon name="ellipsis" size={16} />
          </button>
          {menuOpen && (
            <>
              <div className="fixed inset-0 z-[49]" onClick={() => setMenuOpen(false)} />
              <span ref={menuRef} className="dmenu top-8">
                <button
                  className="dmi"
                  onClick={() => {
                    setMenuOpen(false)
                    openModal('group', group)
                  }}
                >
                  <Icon name="pencil" size={15} />
                  {t('editGroup')}
                </button>
                <span className="dmsep" />
                <button
                  className="dmi danger"
                  onClick={() => {
                    setMenuOpen(false)
                    openModal('deleteGroup', group)
                  }}
                >
                  <Icon name="trash" size={15} />
                  {t('removeGroup')}
                </button>
              </span>
            </>
          )}
        </span>
      )}
    </div>
  )
}

/** Desktop's status readout, on a fixed track so every card's action button lands on the same column. */
function StatusWord({ s }: { s: StatusInfo }) {
  const t = useTranslations('Daemons')
  const label =
    s.label === 'online'
      ? t('status.online')
      : s.label === 'paused'
        ? t('status.paused')
        : s.label === 'offline'
          ? t('status.offline')
          : s.label === 'upgrading'
            ? t('status.upgrading')
            : s.label === 'restarting'
              ? t('status.restarting')
              : s.label === 'reconnecting'
                ? t('status.reconnecting')
                : s.label
  return (
    <span className="hidden w-24 flex-none items-center gap-[7px] desktop:flex">
      <span className="dot" style={{ background: s.dot }} />
      <span className="truncate font-sans text-[12.5px] font-medium leading-normal" style={{ color: s.text }}>
        {label}
      </span>
    </span>
  )
}

/**
 * The whole pool as one entry on the MANAGED install (design: the Infra screen's `cloudSlot`).
 *
 * Deliberately nothing per-member: a member is a Pod, so its name, host, CPU and memory
 * are cluster churn no reader outside the cluster can act on, and a card each turned a
 * rolling deployment into a fleet of look-alike daemons. What is true of the pool is what
 * shows — is it serving, on what release, and how many agents run there.
 *
 * No utilization bar: the design's is a billing plan's included usage, and inventing that from
 * load telemetry would read as a real quota. `ClusterFleetCard` has one because a self-hoster's
 * ceiling is their cluster's own, which the members do report.
 */
function PoolFleetCard({ members, hosted }: { members: DaemonRow[]; hosted: number }) {
  const { orgPath } = useOrgs()
  const router = useRouter()
  const t = useTranslations('Daemons')
  const s = status(poolFleetStatus(members))
  const serving = members.filter((m) => m.status === 'online')
  const online = serving.length > 0
  // Node count and version stay internal — the cloud pool doesn't expose its topology.
  const meta = online ? t('pool.managed') : t('pool.notServing')
  const statusLabel =
    s.label === 'online'
      ? t('status.online')
      : s.label === 'paused'
        ? t('status.paused')
        : s.label === 'reconnecting'
          ? t('status.reconnecting')
          : t('status.offline')
  // Opens CLOUD's own page, never a member's: no member id survives a rollout, so landing on
  // one machine would name the pool after a Pod that is already gone. That page is where the
  // runtimes, models and connections Cloud offers are read.
  const open = () => router.push(orgPath('/daemons/cluster'))

  return (
    <div
      className={`card click flex items-center gap-3 overflow-visible p-[14px] max-desktop:rounded-lg desktop:gap-[14px] desktop:px-4 desktop:py-[15px] ${FLEET_ROW}`}
      onClick={open}
    >
      <span className="relative flex h-10 w-10 flex-none items-center justify-center rounded-md bg-(--brand-soft) desktop:h-9 desktop:w-9">
        <Icon name="cloud" size={20} color={online ? 'var(--brand)' : 'var(--text-tertiary)'} />
        {/* Mobile puts the status dot on the avatar corner; desktop shows it inline after the name. */}
        <span
          className="absolute -right-[3px] -bottom-[3px] h-3 w-3 rounded-full border-2 border-(--surface-card) desktop:hidden"
          style={{ background: s.dot }}
        />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-[2px] desktop:gap-0">
        <div className="flex min-w-0 items-center gap-[6px] desktop:gap-2">
          <span className="truncate font-sans text-[14px] font-semibold leading-normal desktop:text-[13.5px]">
            {POOL_LABEL}
          </span>
          <span className="dot hidden flex-none desktop:inline-block" style={{ background: s.dot }} />
        </div>
        <div className="truncate font-sans text-[12px] font-normal leading-normal text-(--text-tertiary) desktop:text-[11.5px] desktop:leading-[1.5]">
          {meta}
          <span className="desktop:hidden">{` · ${t('agents', { count: hosted })}`}</span>
        </div>
      </div>
      <div className="hidden flex-none text-right desktop:block">
        <div className="mono text-[14px] leading-normal font-semibold">{hosted}</div>
        <div className="font-sans text-[10.5px] font-normal leading-normal text-(--text-tertiary)">
          {t('pool.agentsOnCloud')}
        </div>
      </div>
      <span
        className="badge flex-none max-desktop:px-[10px] max-desktop:py-[3px] max-desktop:text-[12px]"
        style={{ background: s.bg, color: s.text }}
      >
        {statusLabel}
      </span>
      <Icon name="chevron-right" size={16} color="var(--text-tertiary)" className="desktop:hidden" />
    </div>
  )
}

// Bar colour tracks the hotter of the two utilizations (matches the design).
function loadBarColor(load: number): string {
  return load >= 80 ? 'var(--status-paused)' : load >= 60 ? 'var(--amber-500)' : 'var(--brand)'
}

/**
 * The same pool on a SELF-HOSTED install (design: the Infra screen's `clusterSlot`).
 *
 * Nothing here is a product the org bought: it is the operator's own cluster, so it is named as
 * one, and the strip quotes the cluster's REAL budget — the agent ceiling its members report,
 * against the agents they are running — rather than a plan's included usage. That is the one
 * number a self-hoster can act on, and the reason the managed card has no bar: there the same
 * pixels would have to mean billing, which no load telemetry can honestly say.
 *
 * Still one entry, never one card per member, and for the unchanged reason: a member is a Pod.
 */
function ClusterFleetCard({ members, hosted }: { members: DaemonRow[]; hosted: number }) {
  const { orgPath } = useOrgs()
  const router = useRouter()
  const t = useTranslations('Daemons')
  const s = status(poolFleetStatus(members))
  const serving = members.filter((m) => m.status === 'online')
  const online = serving.length > 0
  // The serving members share a release (they roll together); an idle cluster has no version
  // worth quoting, so the strip drops it rather than naming a Pod that is gone.
  const meta = online
    ? t('cluster.nodesVersion', { count: serving.length, version: serving[0]!.version })
    : t('cluster.noNodes')
  const statusLabel =
    s.label === 'online'
      ? t('status.online')
      : s.label === 'paused'
        ? t('status.paused')
        : s.label === 'reconnecting'
          ? t('status.reconnecting')
          : t('status.offline')
  // Capacity is the sum of what the serving members will run, matched against what they ARE
  // running — the same pair the CP's placement check uses. A member reporting `maxAgents <= 0`
  // is UNBOUNDED, not a ceiling of zero: a cluster holding one has no finite budget, so the
  // strip names that ∞ rather than quoting a total that says "full" about a pool that can never be.
  const caps = serving.map((m) => Number(m.conns))
  const unbounded = caps.some((c) => !Number.isFinite(c) || c <= 0)
  const capacity = unbounded ? 0 : caps.reduce((sum, c) => sum + c, 0)
  const used = serving.reduce((sum, m) => sum + m.loadAgents, 0)
  const pct = capacity > 0 ? Math.min(100, Math.round((used / capacity) * 100)) : 0
  // Opens the CLUSTER, not a member: no member id survives a rollout, so landing on one
  // machine's page would name the cluster after a Pod that is already gone.
  const open = () => router.push(orgPath('/daemons/cluster'))

  return (
    <div
      className={`card click flex items-center gap-3 overflow-visible p-[14px] max-desktop:rounded-lg desktop:gap-[14px] desktop:px-4 desktop:py-[15px] ${FLEET_ROW}`}
      onClick={open}
    >
      <span className="relative flex h-10 w-10 flex-none items-center justify-center rounded-md border border-(--border-subtle) bg-(--surface-sunken) desktop:h-9 desktop:w-9">
        <span className="flex h-[19px] w-[19px]">
          <KubernetesMark />
        </span>
        {/* Mobile puts the status dot on the avatar corner; desktop shows it in the badge. */}
        <span
          className="absolute -right-[3px] -bottom-[3px] h-3 w-3 rounded-full border-2 border-(--surface-card) desktop:hidden"
          style={{ background: s.dot }}
        />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-[2px] desktop:gap-0">
        <div className="flex min-w-0 items-center gap-[6px] desktop:gap-2">
          <span className="truncate font-sans text-[14px] font-semibold leading-normal desktop:text-[13.5px]">
            {poolLabel()}
          </span>
          <span
            className="badge hidden flex-none items-center gap-[6px] desktop:inline-flex"
            style={{ background: s.bg, color: s.text }}
          >
            <span className="dot h-[6px] w-[6px]" style={{ background: s.dot }} />
            {s.label}
          </span>
        </div>
        <div className="truncate font-mono text-[12px] font-normal leading-normal text-(--text-tertiary) desktop:text-[11px] desktop:leading-[1.5]">
          {meta}
          <span className="desktop:hidden">{` · ${t('agents', { count: hosted })}`}</span>
        </div>
      </div>
      <div className="hidden flex-none items-center gap-7 desktop:flex">
        {caps.length > 0 && (
          <div className="w-[184px]">
            <div className="mb-[5px] flex items-baseline justify-between gap-[10px]">
              <span className="mono text-[11.5px] text-(--text-secondary)">
                {used} / {unbounded ? '∞' : capacity}
              </span>
              {/* An unbounded cluster has no fraction to be: the slot reads why, not "0%". */}
              <span className="mono text-[11px] text-(--text-tertiary)">
                {unbounded ? t('cluster.noLimit') : `${pct}%`}
              </span>
            </div>
            <span className="block h-1 overflow-hidden rounded-sm bg-(--surface-active)">
              {!unbounded && (
                <span className="block h-full" style={{ width: `${pct}%`, background: loadBarColor(pct) }} />
              )}
            </span>
            <div className="mt-[5px] font-sans text-[10.5px] font-normal leading-normal text-(--text-tertiary)">
              {t('cluster.capacity')}
            </div>
          </div>
        )}
        <div className="text-right">
          <div className="mono text-[14px] leading-normal font-semibold">{hosted}</div>
          <div className="mt-[2px] font-sans text-[10.5px] font-normal leading-normal text-(--text-tertiary)">
            {t('cluster.agentsOnCluster')}
          </div>
        </div>
      </div>
      <span
        className="badge flex-none max-desktop:px-[10px] max-desktop:py-[3px] max-desktop:text-[12px] desktop:hidden"
        style={{ background: s.bg, color: s.text }}
      >
        {statusLabel}
      </span>
      <Icon name="chevron-right" size={16} color="var(--text-tertiary)" className="desktop:hidden" />
    </div>
  )
}

function DaemonCard({ m, hosted }: { m: DaemonRow; hosted: number }) {
  const { orgPath } = useOrgs()
  const router = useRouter()
  const t = useTranslations('Daemons')
  const { renameDaemon } = useConsoleData()
  const { openModal } = useModal()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(m.name)
  const [saving, setSaving] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useMenuKeys(() => setMenuOpen(false))

  const s = status(presentedDaemonStatus(m))
  const online = m.status === 'online'
  const load = Math.max(m.cpu, m.mem)
  const barColor = loadBarColor(load)
  const hot = load >= 80
  // Reconnect + delete are offered for any not-serving daemon. Mid-handshake and
  // reconnect-grace states are normalized to offline by the API mapper, so a dead
  // daemon never loses the operator path to detach or reconnect it.
  const offline = m.status === 'offline'
  // Restart is an edit offered while the daemon is online + no op in flight; upgrade
  // additionally needs a newer published version. Both gated on canManageLifecycle.
  const pending = m.lifecycleOp?.status === 'pending'
  const canRestart = online && !pending && m.canManageLifecycle
  const canUpgrade = canRestart && m.upgradeAvailable
  // Auto-upgrade is on and a release is out, but this daemon said it cannot install it.
  const autoBlocked = autoUpgradeBlockedKey(m)
  const hasActions = m.canEdit || canRestart
  // Online but no runtime can take work: a login is fixable from here, a missing install only on the host.
  const blocked = daemonRuntimesBlocked(m)
  const loginRt = blocked ? m.runtimeModels.find((r) => !r.aliasOf && runtimeWarning(r) === 'auth-required') : undefined
  const statusLabel =
    s.label === 'online'
      ? t('status.online')
      : s.label === 'paused'
        ? t('status.paused')
        : s.label === 'offline'
          ? t('status.offline')
          : s.label === 'upgrading'
            ? t('status.upgrading')
            : s.label === 'restarting'
              ? t('status.restarting')
              : s.label === 'reconnecting'
                ? t('status.reconnecting')
                : s.label

  const beginEdit = () => {
    setDraft(m.name)
    setEditing(true)
  }
  const save = async () => {
    const next = draft.trim()
    if (!next || next === m.name) {
      setEditing(false)
      return
    }
    setSaving(true)
    try {
      await renameDaemon(m.daemonId, next)
      setEditing(false)
    } finally {
      setSaving(false)
    }
  }

  return (
    // One row per daemon on desktop; mobile keeps the taller card, where four blocks will not fit in 375px.
    <div
      className={`card click flex flex-col gap-3 overflow-visible p-[14px] max-desktop:rounded-lg desktop:flex-row desktop:items-center desktop:gap-[14px] desktop:px-4 desktop:py-[13px] ${FLEET_ROW}`}
      onClick={() => router.push(orgPath(`/daemons/${m.daemonId}`))}
    >
      <div className="flex w-full items-center gap-3 desktop:w-auto desktop:min-w-[150px] desktop:flex-1 desktop:gap-[11px]">
        <span className="relative flex h-10 w-10 flex-none items-center justify-center rounded-md border border-(--border-subtle) bg-(--surface-sunken) desktop:h-[38px] desktop:w-[38px] desktop:rounded-[9px]">
          <Icon
            name="server"
            size={20}
            color={online ? 'var(--brand)' : 'var(--text-tertiary)'}
            className="desktop:h-[19px] desktop:w-[19px]"
          />
          {/* Mobile puts the status dot on the avatar corner; desktop shows it inline after the meta. */}
          <span
            className="absolute -right-[3px] -bottom-[3px] h-3 w-3 rounded-full border-2 border-(--surface-card) desktop:hidden"
            style={{ background: s.dot }}
          />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-[2px] desktop:gap-0">
          <div className="flex min-w-0 items-center gap-[6px] desktop:gap-2">
            {/* Desktop-only: double-click-to-rename name (or the rename input). The plain
                mobile name below keeps the whole card tap-through (no stopPropagation). */}
            {editing ? (
              <input
                aria-label={t('rename')}
                autoFocus
                value={draft}
                disabled={saving}
                maxLength={64}
                spellCheck={false}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={() => void save()}
                onKeyDown={(e) => {
                  if (isImeKey(e)) return
                  if (e.key === 'Enter') void save()
                  else if (e.key === 'Escape') setEditing(false)
                }}
                // Cancel the input's border+padding (1.5+1 per side = 5px total)
                // so it occupies the same vertical space as the plain name span
                // — otherwise the taller input grows the card on rename.
                className="-my-[2.5px] hidden w-[150px] rounded-[5px] border-[1.5px] border-(--border-focus) bg-(--surface-card) px-[6px] py-[1px] font-sans text-[14px] font-semibold leading-normal text-(--text-primary) shadow-(--focus-shadow) outline-none desktop:block"
              />
            ) : (
              <span
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={m.canEdit ? beginEdit : undefined}
                title={m.canEdit ? t('doubleClickRename') : undefined}
                className="hidden min-w-0 truncate font-sans text-[14px] font-semibold leading-normal desktop:block desktop:text-[13.5px]"
              >
                {m.name}
              </span>
            )}
            <span className="truncate font-sans text-[14px] font-semibold leading-normal text-(--text-primary) desktop:hidden">
              {m.name}
            </span>
            <RestrictedLock show={m.visibility === 'restricted'} title={t('restrictedHint')} />
            <DaemonApprovalBadge daemon={m} />
          </div>
          {/* Mobile appends the host, desktop the agent count; the upgrade hint hides mid-op, where the status says so. */}
          <div className="flex min-w-0 flex-wrap items-center gap-x-[7px] gap-y-[3px]">
            <span className="truncate font-mono text-[12px] font-normal leading-normal text-(--text-tertiary) desktop:text-[11px] desktop:leading-[1.5] desktop:tabular-nums">
              {m.version}
              {m.host && m.host !== m.name && <span className="desktop:hidden">{` · ${m.host}`}</span>}
              <span className="hidden desktop:inline">{` · ${hosted} agent${hosted === 1 ? '' : 's'}`}</span>
            </span>
            <DaemonUpgradeBadge
              show={!pending && m.upgradeAvailable}
              latest={m.latestVersion}
              onClick={canUpgrade ? () => openModal('upgradeDaemon', m) : undefined}
            />
            {!pending && autoBlocked && (
              <span
                title={autoBlocked === 'cliNotFound' ? t('detail.autoUpgrade.blockedCliHint') : undefined}
                className="inline-flex min-w-0 max-w-full items-center gap-1 font-sans text-[10.5px] font-medium leading-normal text-(--amber-500)"
              >
                <Icon name="triangle-exclamation-point" size={11} className="flex-none" />
                <span className="truncate">{t(`detail.autoUpgrade.blocked.${autoBlocked}`)}</span>
              </span>
            )}
            {m.lifecycleOp?.phase === 'preparing' && <DaemonLifecycleBadge op={m.lifecycleOp} />}
            {loginRt ? (
              <button
                type="button"
                title={t('runtimeBlocked.loginHint')}
                onClick={(e) => {
                  e.stopPropagation()
                  openModal('runtimeLogin', {
                    runtimeId: loginRt.runtime,
                    runtimeLabel: runtimeLabel(loginRt.runtime),
                    daemonName: m.name
                  })
                }}
                className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-full border border-(--amber-500) bg-(--status-paused-soft) py-[1px] pr-[7px] pl-[5px] font-sans text-[10.5px] font-semibold leading-normal text-(--amber-500) transition-opacity hover:opacity-80"
              >
                <Icon name="triangle-exclamation-point" size={11} className="flex-none" />
                <span className="truncate">{t('runtimeBlocked.login')}</span>
              </button>
            ) : (
              blocked && (
                <span
                  title={t('runtimeBlocked.missingHint')}
                  className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-(--amber-500) bg-(--status-paused-soft) py-[1px] pr-[7px] pl-[5px] font-sans text-[10.5px] font-semibold leading-normal text-(--amber-500)"
                >
                  <Icon name="triangle-exclamation-point" size={11} className="flex-none" />
                  <span className="truncate">{t('runtimeBlocked.missing')}</span>
                </span>
              )
            )}
          </div>
        </div>
        <span
          className="badge flex-none px-[10px] py-[3px] text-[12px] desktop:hidden"
          style={{ background: s.bg, color: s.text }}
        >
          {statusLabel}
        </span>
        <Icon name="chevron-right" size={16} color="var(--text-tertiary)" className="desktop:hidden" />
      </div>
      {/* Both utilizations inline. The row's elastic block: a bar reads fine at 100px, a truncated name does not. */}
      <div className="hidden w-[152px] min-w-[100px] flex-col gap-[5px] desktop:flex">
        <MiniBar label={t('metrics.cpuShort')} pct={m.cpu} color={barColor} hot={hot} />
        <MiniBar label={t('metrics.memoryShort')} pct={m.mem} color={barColor} hot={hot} />
      </div>
      <StatusWord s={s} />
      {/* Mobile-only: the stacked bars and the stat footer the desktop row folds away. */}
      <div className="flex w-full gap-4 desktop:hidden">
        <UtilBar label={t('metrics.cpu')} pct={m.cpu} color={barColor} hot={hot} />
        <UtilBar label={t('metrics.memory')} pct={m.mem} color={barColor} hot={hot} />
      </div>
      <div className="flex w-full gap-5 border-t border-(--border-subtle) pt-[10px] desktop:hidden">
        {(
          [
            [t('metrics.agents'), String(hosted)],
            [t('metrics.maxAgents'), m.conns],
            [t('metrics.lastSeen'), m.uptime]
          ] as const
        ).map(([label, value]) => (
          <div key={label}>
            <div className="mono text-[14px] leading-normal font-semibold">{value}</div>
            <div className="font-sans text-[11px] font-normal leading-normal text-(--text-tertiary)">{label}</div>
          </div>
        ))}
      </div>
      {/* Hidden outright when the caller may do none of it — the CP refuses every item here without edit rights. */}
      <DaemonApprovalAction daemon={m} />
      <div className={hasActions ? 'relative hidden flex-none desktop:block' : 'hidden'}>
        <button
          className="iconbtn h-7 w-7"
          onClick={(e) => {
            e.stopPropagation()
            setMenuOpen((v) => !v)
          }}
          aria-expanded={menuOpen}
          title={t('daemonActions')}
        >
          <Icon name="ellipsis" size={16} />
        </button>
        {menuOpen && (
          <>
            <div
              onClick={(e) => {
                e.stopPropagation()
                setMenuOpen(false)
              }}
              className="fixed inset-0 z-[45]"
            />
            <div ref={menuRef} className="dmenu" onClick={(e) => e.stopPropagation()}>
              <DaemonApprovalAction daemon={m} menu />
              {m.canEdit && (
                <button
                  className="dmi"
                  onClick={() => {
                    setMenuOpen(false)
                    beginEdit()
                  }}
                >
                  <Icon name="pencil" size={15} />
                  {t('rename')}
                </button>
              )}
              {canRestart && (
                <button
                  className="dmi"
                  onClick={() => {
                    setMenuOpen(false)
                    openModal('restartDaemon', m)
                  }}
                >
                  <Icon name="refresh-cw" size={15} />
                  {t('restart')}
                </button>
              )}
              {offline && !pending && m.canEdit && (
                <>
                  {m.canIssueKey && (
                    <button
                      className="dmi"
                      onClick={() => {
                        setMenuOpen(false)
                        openModal('reconnectDaemon', m)
                      }}
                    >
                      <Icon name="refresh-cw" size={15} />
                      {t('reconnect')}
                    </button>
                  )}
                  <div className="dmsep" />
                  <button
                    className="dmi danger"
                    onClick={() => {
                      setMenuOpen(false)
                      openModal('deleteDaemon', m)
                    }}
                  >
                    <Icon name="trash" size={15} />
                    {t('delete')}
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** Clamp to 0..100 — a daemon predating the cpu-normalization fix reports a raw load average, e.g. "722%". */
function utilPct(pct: number): number {
  return Math.max(0, Math.min(100, Math.round(pct)))
}

/** The desktop card's utilization readout: label, bar and percent on one line. */
function MiniBar({ label, pct, color, hot }: { label: string; pct: number; color: string; hot: boolean }) {
  const shown = utilPct(pct)
  return (
    <div className="flex items-center gap-[7px]">
      <span className="mono w-[22px] flex-none text-[10.5px] text-(--text-tertiary)">{label}</span>
      <span className="h-[5px] flex-1 overflow-hidden rounded-[3px] bg-(--surface-active)">
        <span className="block h-full rounded-[3px]" style={{ width: `${shown}%`, background: color }} />
      </span>
      <span
        className={`mono w-[30px] flex-none text-right text-[10.5px] ${hot ? 'text-(--amber-500)' : 'text-(--text-secondary)'}`}
      >
        {shown}%
      </span>
    </div>
  )
}

/** The mobile card's utilization readout — label and percent over a full-width bar. */
function UtilBar({
  label,
  pct,
  color,
  hot
}: {
  label: string
  pct: number
  color: string
  /** True when the card's hotter utilization is ≥80% — tints the % readout amber. */
  hot: boolean
}) {
  const shown = utilPct(pct)
  return (
    <div className="flex-1">
      <div className="mb-[5px] flex justify-between font-sans text-[11px] font-medium leading-normal text-(--text-tertiary)">
        <span>{label}</span>
        <span className={hot ? 'mono text-(--amber-500)' : 'mono text-(--text-secondary)'}>{shown}%</span>
      </div>
      <div className="h-[5px] overflow-hidden rounded-[3px] bg-(--surface-active)">
        <div className="h-full rounded-[3px]" style={{ width: `${shown}%`, background: color }} />
      </div>
    </div>
  )
}
