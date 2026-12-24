'use client'

// The owner's plan actions: the Change plan dialog (choose → review → paying → done) and the catalog step Increase limit opens it on.

import { Dialog } from '@/components/ui/Dialog'
import { EscapeLayer } from '@/components/ui/Scrim'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import useSWR from 'swr'
import {
  BillingError,
  BillingShapeError,
  FREE_TIER_ID,
  confirmBillingUpgrade,
  createBillingSubscriptionCheckout,
  fetchBillingPlans,
  fetchBillingSubscriptionChange,
  fmtCents,
  fmtMicroUsd,
  quoteBillingUpgrade,
  scheduleBillingChange,
  type BillingPendingChange,
  type BillingPlanOption,
  type BillingPlans,
  type BillingSubscription,
  type BillingSubscriptionChange,
  type BillingUpgradeQuote
} from '@/lib/billing-api'
import { helpSupportUrl } from '@/lib/help-links'
import { consoleKeys } from '@/lib/swr-keys'
import { Button, Icon } from '@/components/ui'
import { FieldSelect } from '@/components/console/FieldSelect'
import { CancelPendingButton, useScheduledLabel, useUtcDates } from './Plan'

const POLL_INTERVAL_MS = 2_500
const POLL_MAX_ATTEMPTS = 120
const DAY_MS = 86_400_000

export interface PlanTier {
  tierId: string
  tierName: string
  salesMode: BillingPlanOption['salesMode']
  options: BillingPlanOption[]
}

/** The catalog's options grouped by tier, in the service's order (tier, then session limit). */
export function planTiers(plans: BillingPlans): PlanTier[] {
  const tiers: PlanTier[] = []
  for (const o of plans.options) {
    const last = tiers.at(-1)
    if (last?.tierId === o.tierId) last.options.push(o)
    else tiers.push({ tierId: o.tierId, tierName: o.tierName, salesMode: o.salesMode, options: [o] })
  }
  return tiers
}

/** What every plan has and no plan limits: the lowest card names these, so each card above can build on it. */
export const EVERY_PLAN = ['unlimitedAgents', 'unlimitedMembers', 'chatApps'] as const

/** The features the console can name, in the order a card lists them; the service may send others, which are not shown. */
export const PLAN_FEATURES = ['email', 'meetings', 'organizationSso', 'scim', 'auditLog'] as const
export type PlanFeature = (typeof EVERY_PLAN)[number] | (typeof PLAN_FEATURES)[number]

// Organization SSO also lets an organization take members by verified domain, which a card names on its own line.
const ALSO_NAMED: Partial<Record<PlanFeature, 'domainJoin'[]>> = { organizationSso: ['domainJoin'] }

function featuresOf(options: BillingPlanOption[]): PlanFeature[] {
  const listed = new Set(options.flatMap((o) => o.features ?? []))
  return [...EVERY_PLAN, ...PLAN_FEATURES.filter((f) => listed.has(f))]
}

/** Support levels a tier may list among its features, lowest first; a card names the highest one. */
export const PLAN_SUPPORT = ['communitySupport', 'emailSupport', 'prioritySupport', 'dedicatedSupport'] as const
export type PlanSupport = (typeof PLAN_SUPPORT)[number]

export function supportOf(options: BillingPlanOption[]): PlanSupport | null {
  const listed = new Set(options.flatMap((o) => o.features ?? []))
  return PLAN_SUPPORT.filter((s) => listed.has(s)).at(-1) ?? null
}

// Null retention is unlimited, which keeps at least as much as any window.
const keepsAtLeast = (days: number | null, than: number | null) => days === null || (than !== null && days >= than)

/** What a card lists beyond its own terms: the lower tier it fully contains and what it adds. */
export interface TierFeatureLine {
  includes: string | null
  added: PlanFeature[]
  /** The tier named in `includes` already keeps history without limit. */
  inheritsUnlimitedHistory: boolean
}

/** A lower tier whose features and history a tier all has, and adds a feature or unlimited history to, is named instead of repeated. */
export function tierFeatureLines(tiers: PlanTier[]): Map<string, TierFeatureLine> {
  const lines = new Map<string, TierFeatureLine>()
  let previous: { tierName: string; features: PlanFeature[]; retentionDays: number | null } | null = null
  for (const tier of tiers) {
    const own = featuresOf(tier.options)
    const retentionDays = tier.options[0]?.retentionDays ?? null
    const contains =
      !!previous &&
      previous.features.every((f) => own.includes(f)) &&
      keepsAtLeast(retentionDays, previous.retentionDays) &&
      (own.length > previous.features.length || (retentionDays === null && previous.retentionDays !== null))
    const base = contains ? previous : null
    lines.set(tier.tierId, {
      includes: base?.tierName ?? null,
      added: own.filter((f) => !base?.features.includes(f)),
      inheritsUnlimitedHistory: base !== null && base.retentionDays === null
    })
    previous = { tierName: tier.tierName, features: own, retentionDays }
  }
  return lines
}

/** A tier, and the option of it; a contact-sales tier has none to pick. */
export interface PlanTarget {
  tierId: string
  optionId: string | null
}

export type ChangePath = 'checkout' | 'immediate' | 'scheduled'

/** Which endpoint a change goes to, mirroring the service's rule; the service still decides and refuses a wrong one. */
export function changePath(sub: BillingSubscription, to: BillingPlanOption): ChangePath {
  if (sub.tierId === FREE_TIER_ID) return 'checkout'
  if (to.tierId === FREE_TIER_ID) return 'scheduled'
  const retentionKept =
    to.retentionDays === null || (sub.retentionDays !== null && to.retentionDays >= sub.retentionDays)
  const nothingLost = to.grantMicro >= sub.grantMicro && to.sessionLimit >= sub.sessionLimit && retentionKept
  return (to.priceCents ?? 0) > (sub.priceCents ?? 0) && nothingLost ? 'immediate' : 'scheduled'
}

const isCurrent = (sub: BillingSubscription, o: BillingPlanOption) =>
  o.current || (o.tierId === sub.tierId && o.optionId === sub.optionId)

// Free is sold only by scheduling a cancellation; anything else must be on sale.
const sellable = (o: BillingPlanOption) => o.purchasable || o.tierId === FREE_TIER_ID

const paidSelfServe = (o: BillingPlanOption) => o.tierId !== FREE_TIER_ID && o.salesMode === 'self_serve'

/** The catalog carries no pause flag, so sales read as paused when no paid self-serve option is on sale; one unpriced option alone is not enough. */
export function salesPaused(plans: BillingPlans): boolean {
  const paid = plans.options.filter(paidSelfServe)
  return paid.length > 0 && paid.every((o) => !o.purchasable)
}

/** The next step up: the tier's next option by session limit, else the next tier's first option, else contact sales (null without a contract tier). */
export function nextStepUp(sub: BillingSubscription, tiers: PlanTier[]): PlanTarget | null {
  const at = tiers.findIndex((t) => t.tierId === sub.tierId)
  const same = at >= 0 ? tiers[at]!.options.find((o) => o.sessionLimit > sub.sessionLimit && o.purchasable) : undefined
  if (same) return { tierId: same.tierId, optionId: same.optionId }
  for (const tier of tiers.slice(at + 1)) {
    if (tier.salesMode === 'contact_sales') return { tierId: tier.tierId, optionId: null }
    const first = tier.options.find((o) => o.purchasable && o.sessionLimit >= sub.sessionLimit)
    if (first) return { tierId: first.tierId, optionId: first.optionId }
  }
  return null
}

/** The plan catalog, read for owners only: nothing else on the page needs it. */
export function usePlanCatalog(orgId: string | null) {
  return useSWR(orgId ? consoleKeys.billingPlans(orgId) : null, () => fetchBillingPlans(orgId!))
}
export type PlanCatalog = ReturnType<typeof usePlanCatalog>

export interface IncreaseLimit {
  /** Null at the top of the catalog: the entry is "Need more?" and leads to contact sales. */
  next: PlanTarget | null
  /** The link under the sessions meter. */
  title: string
  /** The immediate charge the service quoted, or contact sales; null when there is nothing to preview. */
  sub: string | null
  /** The limit banner's CTA; null at the top of the catalog, where the design offers none. */
  bannerLabel: string | null
  /** What the dialog opens on. */
  open: PlanTarget
}

/** The Increase-limit entry: the next step up, previewing the charge when the service can quote it. */
export function useIncreaseLimit(
  orgId: string | null,
  sub: BillingSubscription | null | undefined,
  plans: BillingPlans | undefined
): IncreaseLimit | null {
  const t = useTranslations('Billing.plan.increase')
  const tiers = plans ? planTiers(plans) : []
  const next = sub && plans ? nextStepUp(sub, tiers) : null
  const option = next?.optionId
    ? plans?.options.find((o) => o.tierId === next.tierId && o.optionId === next.optionId)
    : undefined
  // A quote past a schedule moves the provider subscription and back, so this passive preview asks only with nothing scheduled or in flight.
  const quotable =
    !!orgId &&
    !!sub &&
    !!option &&
    !sub.scheduled &&
    !sub.pendingChange &&
    !sub.trialEndsAt &&
    changePath(sub, option) === 'immediate'
  const quote = useSWR(
    quotable ? consoleKeys.billingUpgradeQuote(orgId, option.tierId, option.optionId) : null,
    () => quoteBillingUpgrade(orgId!, { tierId: option!.tierId, optionId: option!.optionId }),
    { revalidateOnFocus: false, revalidateOnReconnect: false, revalidateIfStale: false, shouldRetryOnError: false }
  )
  if (!orgId || !sub || !plans) return null
  if (next && !next.optionId) return { next, title: t('more'), sub: t('contactSales'), bannerLabel: null, open: next }
  if (!next) {
    const contract = tiers.find((x) => x.salesMode === 'contact_sales')
    const open = contract ? { tierId: contract.tierId, optionId: null } : { tierId: sub.tierId, optionId: sub.optionId }
    return { next: null, title: t('more'), sub: t('contactSales'), bannerLabel: null, open }
  }
  const nextTier = tiers.find((x) => x.tierId === next.tierId)
  const trialDays = trialOffer(sub, option)
  return {
    next,
    title: trialDays ? t('tryFree', { tier: nextTier?.tierName ?? next.tierId, days: trialDays }) : t('title'),
    sub: quotable && quote.data ? t('today', { amount: fmtMicroUsd(quote.data.amountCents * 10_000) }) : null,
    bannerLabel: sub.tierId === FREE_TIER_ID ? t('upgradeTo', { tier: nextTier?.tierName ?? next.tierId }) : t('title'),
    open: next
  }
}

/** Free-trial days the service offers this org on `o` now; null ⇒ no trial entry (an older service sends none). */
export function trialOffer(sub: BillingSubscription, o: BillingPlanOption | undefined): number | null {
  return sub.tierId === FREE_TIER_ID && o?.purchasable && o.trialDays ? o.trialDays : null
}

// A trial checkout's id, kept across the hosted page so the return reads as a trial before the plan reread lands.
const TRIAL_CHECKOUT_KEY = 'ac.billing.trialCheckout'
function markTrialCheckout(id: string) {
  try {
    sessionStorage.setItem(TRIAL_CHECKOUT_KEY, id)
  } catch {}
}
function isTrialCheckout(id: string): boolean {
  try {
    return sessionStorage.getItem(TRIAL_CHECKOUT_KEY) === id
  } catch {
    return false
  }
}

/** Where the dialog starts: on a plan to choose (or straight at its review), or on a checkout the browser just came back from. */
export type ChangePlanStart = { target: PlanTarget; review?: boolean } | { changeId: string }

type Step = 'choose' | 'review' | 'paying' | 'done'
/** How a paid option is taken: a free trial from Free, or a switch at the trial's end; null is the plain path. */
type Via = 'trial' | 'switch' | null
/** One term of the review; the sessions row may hold the size picker. */
type ReviewRow = { k: string; v: ReactNode }
type Outcome = { kind: 'stalled' } | { kind: 'expired' } | { kind: 'error'; message: string }

// Cents as dollars and cents, the way the review rows print money. Display only.
const usd = (cents: number) => fmtMicroUsd(cents * 10_000)

const CARD = 'row-span-4 grid min-w-0 grid-rows-subgrid gap-3 rounded-lg border p-3 text-left desktop:p-4'
const CARD_BUTTON = 'w-full justify-center'
const CARD_ROW = 'flex min-h-4 min-w-0 items-center gap-1.5'
const DETAIL_ROW =
  'flex items-baseline justify-between gap-3 border-b border-(--border-subtle) px-3.5 py-2.5 text-[13px] leading-5 last:border-b-0'
const NOTE = {
  info: 'mt-2 flex items-start gap-[9px] rounded-md border border-(--border-subtle) bg-(--surface-sunken) px-3 py-2.5 font-sans text-[12px] font-normal leading-[1.6] text-(--text-secondary)',
  warn: 'mt-2 flex items-start gap-[9px] rounded-md border border-(--amber-500) bg-(--status-paused-soft) px-3 py-2.5 font-sans text-[12px] font-normal leading-[1.6] text-(--text-primary)'
} as const

const TIER_BADGE = 'rounded-full px-1.5 text-[11px] leading-4 font-medium'
const AMBER_TILE =
  'mx-auto flex h-11 w-11 items-center justify-center rounded-[11px] border border-(--amber-500) bg-(--status-paused-soft) text-(--amber-500)'

function Note({
  warn = false,
  icon = 'info',
  title,
  children
}: {
  warn?: boolean
  icon?: string
  title?: string
  children: string
}) {
  return (
    <div className={warn ? NOTE.warn : NOTE.info} data-plan-note={warn ? 'warn' : 'info'}>
      <Icon name={icon} size={14} className="mt-0.5 flex-none" />
      <span className="min-w-0 flex-1">
        {title && <strong className="block font-semibold">{title}</strong>}
        {children}
      </span>
    </div>
  )
}

function InlineError({ text }: { text: string }) {
  return (
    <div role="alert" className="mt-3 flex items-start gap-2 font-sans text-[12px] text-(--status-error)">
      <Icon name="triangle-exclamation-point" size={14} className="mt-0.5 flex-none" />
      <span className="min-w-0 flex-1">{text}</span>
    </div>
  )
}

/** The Change plan dialog. The client sends only tier and option ids; every amount and date it shows is the service's. */
export function ChangePlanDialog({
  orgId,
  sub,
  catalog,
  start,
  returnPath,
  onClose,
  onCancelPending,
  onChanged
}: {
  orgId: string
  sub: BillingSubscription
  catalog: PlanCatalog
  start: ChangePlanStart
  returnPath: string
  onClose: () => void
  onCancelPending?: (change: BillingPendingChange) => Promise<void>
  onChanged: () => void
}) {
  const t = useTranslations('Billing.plan.change')
  const tPending = useTranslations('Billing.plan.pending')
  const titleId = useId()
  const { day, number } = useUtcDates()
  const plans = catalog.data
  const tiers = plans ? planTiers(plans) : []
  const scheduledLabel = useScheduledLabel(sub, plans)
  const [step, setStep] = useState<Step>('changeId' in start ? 'paying' : start.review ? 'review' : 'choose')
  const [via, setVia] = useState<Via>(null)
  const [trialCheckout] = useState(() => 'changeId' in start && isTrialCheckout(start.changeId))
  const [target, setTarget] = useState<PlanTarget>(
    'target' in start ? start.target : { tierId: sub.tierId, optionId: sub.optionId }
  )
  // The size each card shows: the dialog opens on its target's, and a card not chosen shows the org's own or its first.
  const [sizes, setSizes] = useState<Record<string, string>>(() =>
    'target' in start && start.target.optionId ? { [start.target.tierId]: start.target.optionId } : {}
  )
  const [quote, setQuote] = useState<{ quote: BillingUpgradeQuote; key: string } | null>(null)
  const [refreshed, setRefreshed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [change, setChange] = useState<BillingSubscriptionChange | null>(null)
  const [poll, setPoll] = useState<{ id: string; attempt: number; now: boolean } | null>(
    'changeId' in start ? { id: start.changeId, attempt: 1, now: true } : null
  )
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const quoteSeq = useRef(0)
  const selectedTierCard = useRef<HTMLDivElement>(null)
  const changed = useRef(onChanged)
  changed.current = onChanged

  const settle = (c: BillingSubscriptionChange, attempt: number) => {
    setChange(c)
    if (c.status === 'completed') {
      setPoll(null)
      changed.current()
      setStep('done')
    } else if (c.status === 'expired') {
      setPoll(null)
      setOutcome({ kind: 'expired' })
    } else if (attempt >= POLL_MAX_ATTEMPTS) {
      setPoll(null)
      setOutcome({ kind: 'stalled' })
    } else setPoll({ id: c.id, attempt: attempt + 1, now: false })
  }
  const settleRef = useRef(settle)
  settleRef.current = settle

  // Polls the change until the service says it settled; the return redirect and the confirm response are not proof.
  useEffect(() => {
    if (!poll) return
    let live = true
    const timer = setTimeout(
      async () => {
        try {
          const c = await fetchBillingSubscriptionChange(orgId, poll.id)
          if (live) settleRef.current(c, poll.attempt)
        } catch (e) {
          if (!live) return
          const permanent =
            e instanceof BillingShapeError || (e instanceof BillingError && e.status >= 400 && e.status < 500)
          if (!permanent && poll.attempt < POLL_MAX_ATTEMPTS)
            setPoll({ id: poll.id, attempt: poll.attempt + 1, now: false })
          else {
            setPoll(null)
            setOutcome({ kind: 'error', message: (e as Error).message })
          }
        }
      },
      poll.now ? 0 : POLL_INTERVAL_MS
    )
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [orgId, poll])

  const tier = tiers.find((x) => x.tierId === target.tierId)
  const option = target.optionId
    ? plans?.options.find((o) => o.tierId === target.tierId && o.optionId === target.optionId)
    : undefined
  const visibleTier = plans && !catalog.error ? tier?.tierId : undefined
  useEffect(() => {
    if (step === 'choose' && visibleTier) selectedTierCard.current?.scrollIntoView({ block: 'nearest' })
  }, [step, visibleTier])

  // In a trial every paid option is paid now or switched to at its end, the current one included; Free cancels it.
  const trialEndsAt = sub.trialEndsAt ?? null
  const trialCancelled = !!trialEndsAt && sub.scheduled?.tierId === FREE_TIER_ID
  const pathOf = (o: BillingPlanOption, v: Via): ChangePath =>
    trialEndsAt ? (o.tierId === FREE_TIER_ID || v === 'switch' ? 'scheduled' : 'immediate') : changePath(sub, o)
  const path = option ? pathOf(option, via) : null
  const trialDays = trialOffer(sub, option)
  const trialEnd = trialEndsAt ? day(trialEndsAt) : ''
  const retentionWarning = (target: BillingPlanOption, effectiveAt: string | null) => {
    const days = target.retentionDays
    const keptDays = sub.retention ? sub.retention.days : sub.retentionDays
    if (effectiveAt === null || days === null || (keptDays !== null && days >= keptDays)) return null
    // Older services omit the hold, so fall back to the new retention window.
    const holdDays = sub.retention?.shortenHoldDays ?? days
    return {
      days,
      date: day(new Date(Date.parse(effectiveAt) + holdDays * DAY_MS).toISOString())
    }
  }
  const support = helpSupportUrl()
  // A contract is priced outside the console and its tier is not in the catalog, so changes go through sales.
  const onContract = sub.priceCents === null
  const contactLink = (
    <a
      className="dsbtn sm dsbtn-primary no-underline"
      href={support}
      target={support.startsWith('https://') ? '_blank' : undefined}
      rel="noopener noreferrer"
    >
      {t('contactUs')}
    </a>
  )

  // A 409 means the plan state moved under the dialog, so the reread shows why (a payment pending elsewhere, say).
  const refreshOnConflict = (e: unknown) => {
    if (e instanceof BillingError && e.status === 409) changed.current()
  }

  const requestQuote = async (again: boolean, of: BillingPlanOption | undefined = option) => {
    if (!of) return
    const seq = ++quoteSeq.current
    setQuote(null)
    setError(null)
    setRefreshed(again)
    try {
      const q = await quoteBillingUpgrade(orgId, { tierId: of.tierId, optionId: of.optionId })
      if (seq === quoteSeq.current) setQuote({ quote: q, key: crypto.randomUUID() })
    } catch (e) {
      if (seq === quoteSeq.current) setError((e as Error).message)
      refreshOnConflict(e)
    }
  }

  // A card's button reviews exactly the option that card shows, taken the way the button says.
  const go = (o: BillingPlanOption, v: Via = null) => {
    // Outdates a quote still on its way for another size.
    quoteSeq.current++
    setQuote(null)
    setTarget({ tierId: o.tierId, optionId: o.optionId })
    setVia(v)
    setError(null)
    setRefreshed(false)
    setStep('review')
    if (pathOf(o, v) === 'immediate') void requestQuote(false, o)
  }

  // The sizes the review can move between without changing how the plan is taken.
  const reviewSizes = (tier?.options ?? []).filter((o) => {
    if (!sellable(o)) return false
    if (via === 'trial') return trialOffer(sub, o) !== null
    return trialEndsAt && via !== 'switch' ? true : !isCurrent(sub, o)
  })
  const resize = (optionId: string) => {
    const o = reviewSizes.find((x) => x.optionId === optionId)
    if (!o || busy || optionId === option?.optionId) return
    setSizes((s) => ({ ...s, [o.tierId]: optionId }))
    go(o, via)
  }

  const back = () => {
    quoteSeq.current++
    setError(null)
    setStep('choose')
  }

  const confirm = async () => {
    if (!option || busy) return
    setError(null)
    if (path === 'checkout') {
      setBusy(true)
      try {
        const trial = via === 'trial'
        const { changeId, url } = await createBillingSubscriptionCheckout(orgId, {
          tierId: option.tierId,
          optionId: option.optionId,
          idempotencyKey: crypto.randomUUID(),
          returnPath,
          trial
        })
        if (trial) markTrialCheckout(changeId)
        window.location.assign(url)
        // `busy` stays: the page is navigating away.
      } catch (e) {
        setError((e as Error).message)
        setBusy(false)
      }
      return
    }
    if (path === 'scheduled') {
      setBusy(true)
      try {
        await scheduleBillingChange(orgId, { tierId: option.tierId, optionId: option.optionId })
        changed.current()
        // Cancelling a trial needs no result step: the Plan card's strip says what happens next.
        if (trialEndsAt && option.tierId === FREE_TIER_ID) return onClose()
        setStep('done')
      } catch (e) {
        setError((e as Error).message)
        refreshOnConflict(e)
      }
      setBusy(false)
      return
    }
    if (!quote) return
    // A lapsed quote is previewed again rather than sent to be refused.
    if (Date.parse(quote.quote.expiresAt) <= Date.now()) return void requestQuote(true)
    setStep('paying')
    setOutcome(null)
    try {
      settle(await confirmBillingUpgrade(orgId, { quoteId: quote.quote.quoteId, idempotencyKey: quote.key }), 0)
    } catch (e) {
      setStep('review')
      // A stale quote or plan revision: re-preview, and the owner pays the fresh amount.
      if (e instanceof BillingError && (e.status === 409 || e.status === 404)) void requestQuote(true)
      else setError((e as Error).message)
    }
  }

  const close = (
    <button className="iconbtn border-0" onClick={onClose} aria-label={t('close')}>
      <Icon name="x" size={16} />
    </button>
  )

  // An unpaid upgrade blocks every other plan change, so the dialog offers its two ways out instead of a choice.
  const blocked =
    (step === 'choose' || step === 'review') && sub.pendingChange?.kind === 'upgrade' ? sub.pendingChange : null

  let body: ReactNode = null
  if (blocked) {
    body = (
      <>
        {/* Centered per element: the cancel confirmation renders inside and must not inherit it. */}
        <div className="modalbody px-7 py-10" data-plan-blocked="true">
          <span className={AMBER_TILE}>
            <Icon name="clock" size={21} />
          </span>
          <h2 id={titleId} className="mt-3.5 text-center font-sans text-[15px] leading-normal font-semibold">
            {tPending(trialEndsAt ? 'trial.title' : 'upgradeTitle')}
          </h2>
          <div className="mx-auto mt-1.5 max-w-[400px] text-center font-sans text-[12.5px] font-normal leading-[1.65] text-(--text-secondary)">
            {tPending('blocksChange')}
            {!blocked.payUrl && ` ${tPending('bodyNoLink')}`}
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-center gap-x-4 gap-y-1">
            {blocked.payUrl && (
              <a className="lnk flex w-fit" href={blocked.payUrl} target="_blank" rel="noopener noreferrer">
                {tPending('pay')}
                <Icon name="arrow-up-right" size={12} />
              </a>
            )}
            {onCancelPending && (
              <CancelPendingButton
                change={blocked}
                trial={!!trialEndsAt}
                onCancel={async (c) => {
                  await onCancelPending(c)
                  back()
                }}
              />
            )}
          </div>
        </div>
        <div className="modalfoot">
          <span className="flex-1" />
          <Button size="sm" variant="secondary" onClick={onClose}>
            {t('close')}
          </Button>
        </div>
      </>
    )
  } else if (step === 'choose' && onContract) {
    const rows = [
      { k: t('sessionsPerMonth'), v: number(sub.sessionLimit) },
      ...(sub.paidThrough ? [{ k: t('contract.ends'), v: day(sub.paidThrough) }] : [])
    ]
    body = (
      <>
        <div className="modalhead">
          <h2 id={titleId} className="cardtitle flex-1">
            {t('title')}
          </h2>
          {close}
        </div>
        <div className="modalbody" data-plan-contract="true">
          <div className="rounded-md border border-(--border-subtle) bg-(--surface-app) px-4 pt-3 pb-1">
            <span className="eyebrow block">{t('current')}</span>
            <span className="mt-1 flex items-center gap-2">
              <span className="font-sans text-[15px] font-semibold leading-normal">{sub.tierName}</span>
              <span className="badge bg-(--surface-active) text-(--text-secondary)">{t('contract.badge')}</span>
            </span>
            <div className="mt-2">
              {rows.map((r) => (
                <div
                  key={r.k}
                  className="flex items-baseline justify-between gap-3 border-t border-(--border-subtle) py-[9px] font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)"
                >
                  <span>{r.k}</span>
                  <span className="mono text-right text-[12.5px] font-semibold text-(--text-primary)">{r.v}</span>
                </div>
              ))}
            </div>
          </div>
          <p className="mt-3 font-sans text-[12.5px] font-normal leading-[1.6] text-(--text-secondary)">
            {t('contract.body')}
          </p>
        </div>
        <div className="modalfoot">
          <span className="flex-1" />
          <Button size="sm" variant="secondary" onClick={onClose}>
            {t('cancel')}
          </Button>
          {contactLink}
        </div>
      </>
    )
  } else if (step === 'choose') {
    const compact = (n: number) => number(n, { notation: 'compact' })
    const creditText = (grant: number) =>
      grant === 0 ? t('topUpsOnly') : t('credits', { amount: fmtCents(grant / 10_000) })
    const catalogReady = !!plans && !catalog.error
    const paused = catalogReady && salesPaused(plans)
    const featureLines = tierFeatureLines(tiers)
    const sizeOf = (x: PlanTier) =>
      x.options.find((o) => o.optionId === sizes[x.tierId]) ?? x.options.find((o) => isCurrent(sub, o)) ?? x.options[0]!
    // The same rules the dialog's single footer applied, now per card: a trial's two ways, a trial offer's two, else one.
    const actions = (x: PlanTier, o: BillingPlanOption): ReactNode => {
      if (x.salesMode === 'contact_sales')
        return (
          <a
            className={`dsbtn sm dsbtn-secondary no-underline ${CARD_BUTTON}`}
            href={support}
            target={support.startsWith('https://') ? '_blank' : undefined}
            rel="noopener noreferrer"
          >
            {t('contactUs')}
          </a>
        )
      if (trialEndsAt && o.tierId === FREE_TIER_ID)
        return (
          <Button size="sm" variant="secondary" className={CARD_BUTTON} disabled={trialCancelled} onClick={() => go(o)}>
            {t('trial.cancel')}
          </Button>
        )
      if (trialEndsAt)
        return (
          <>
            <Button size="sm" className={CARD_BUTTON} disabled={!sellable(o)} onClick={() => go(o)}>
              {t('trial.payNow')}
            </Button>
            {!isCurrent(sub, o) && !trialCancelled && sellable(o) && (
              <Button size="sm" variant="secondary" className={CARD_BUTTON} onClick={() => go(o, 'switch')}>
                {t('trial.switchOn', { date: trialEnd })}
              </Button>
            )}
          </>
        )
      if (isCurrent(sub, o))
        return (
          <Button size="sm" variant="secondary" className={CARD_BUTTON} disabled>
            {t('currentPlan')}
          </Button>
        )
      if (trialOffer(sub, o))
        return (
          <>
            <Button size="sm" className={CARD_BUTTON} onClick={() => go(o, 'trial')}>
              {t('trial.start')}
            </Button>
            <Button size="sm" variant="secondary" className={CARD_BUTTON} onClick={() => go(o)}>
              {t('trial.subscribeNow')}
            </Button>
          </>
        )
      const down = changePath(sub, o) === 'scheduled'
      return (
        <Button
          size="sm"
          variant={down ? 'secondary' : 'primary'}
          className={CARD_BUTTON}
          disabled={!sellable(o)}
          onClick={() => go(o)}
        >
          {t(down ? 'downgrade' : 'upgrade')}
        </Button>
      )
    }

    body = (
      <>
        <div className="modalhead shrink-0">
          <h2 id={titleId} className="flex-1 text-[17px] leading-normal font-semibold">
            {t('title')}
          </h2>
          {close}
        </div>
        <div className="modalbody min-h-0 overscroll-contain max-desktop:p-4">
          {paused && (
            <div className="mb-3" data-plan-sales-paused="true">
              <Note icon="circle-pause">{t(sub.tierId === FREE_TIER_ID ? 'salesPausedFree' : 'salesPaused')}</Note>
            </div>
          )}
          {catalog.error ? (
            <InlineError text={t('loadError', { error: (catalog.error as Error).message })} />
          ) : !catalogReady ? (
            <div className="h-[220px] animate-pulse rounded-lg bg-(--surface-sunken)" />
          ) : (
            <div role="group" aria-label={t('title')} className="grid grid-cols-2 gap-3 desktop:grid-cols-4">
              {tiers.map((x) => {
                const custom = x.salesMode === 'contact_sales'
                const line = featureLines.get(x.tierId)
                const current = x.options.some((o) => isCurrent(sub, o))
                const offer = x.options.map((o) => trialOffer(sub, o)).find((d) => d !== null)
                const o = sizeOf(x)
                const supportLevel = supportOf(x.options)
                // Unlimited history is a benefit, named unless "Everything in …" already carries it; a finite window is a limit above.
                const benefits = [
                  ...(o.retentionDays === null && !line?.inheritsUnlimitedHistory
                    ? [{ id: 'unlimitedHistory', label: t('historyUnlimited') }]
                    : []),
                  ...(line?.added ?? [])
                    .flatMap((f) => [f, ...(ALSO_NAMED[f] ?? [])])
                    .map((f) => ({ id: f, label: t(`features.${f}`) }))
                ]
                // The card the dialog was opened for, such as Increase limit's next step, is outlined unless it is the org's own.
                const aimed = x.tierId === target.tierId
                return (
                  <div
                    key={x.tierId}
                    data-plan-tier={x.tierId}
                    data-plan-size={custom ? undefined : o.optionId}
                    data-plan-target={aimed ? '' : undefined}
                    ref={aimed ? selectedTierCard : undefined}
                    className={`${CARD} ${current ? 'border-(--brand-soft-border) bg-(--brand-soft)/40' : aimed ? 'border-(--brand) bg-(--surface-card)' : 'border-(--border-default) bg-(--surface-card)'}`}
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-[14px] leading-4 font-semibold [overflow-wrap:anywhere]">{x.tierName}</span>
                      {current && (
                        <span className={`${TIER_BADGE} bg-(--brand-soft) text-(--brand-soft-text)`}>
                          {trialEndsAt ? t('trial.badge') : t('current')}
                        </span>
                      )}
                      {offer && (
                        <span
                          data-plan-trial-offer={offer}
                          className={`${TIER_BADGE} bg-(--brand-soft) text-(--brand-soft-text)`}
                        >
                          {t('trial.offer', { days: offer })}
                        </span>
                      )}
                      {paused && x.options.some(paidSelfServe) && (
                        <span className="rounded-full bg-(--status-paused-soft) px-1.5 text-[11px] leading-4 font-medium text-(--text-secondary)">
                          {t('paused')}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1 border-b border-(--border-subtle) pb-3 text-[11px] leading-normal text-(--text-secondary)">
                      {custom ? (
                        <b className="text-[19px] leading-none font-semibold text-(--text-primary)">{t('custom')}</b>
                      ) : (
                        <>
                          <b className="text-[24px] leading-none font-semibold tracking-tight text-(--text-primary) tabular-nums">
                            {fmtCents(o.priceCents ?? 0)}
                          </b>
                          <span className="whitespace-nowrap">{t('perMonth')}</span>
                        </>
                      )}
                    </div>
                    <div className="grid w-full content-start gap-1 text-[11px] leading-4 text-(--text-secondary)">
                      <span className={CARD_ROW}>
                        <Icon name="coins" size={12} color="var(--text-tertiary)" className="flex-none" />
                        {custom ? t('customCredits') : creditText(o.grantMicro)}
                      </span>
                      <span className={CARD_ROW}>
                        <Icon name="message-circle" size={12} color="var(--text-tertiary)" className="flex-none" />
                        {custom ? (
                          t('customSessions')
                        ) : x.options.length > 1 ? (
                          <FieldSelect
                            inline
                            value={o.optionId}
                            ariaLabel={t('size', { plan: x.tierName })}
                            options={x.options.map((p) => ({
                              value: p.optionId,
                              label: t('sessions', { sessions: compact(p.sessionLimit) })
                            }))}
                            onChange={(v) => setSizes((s) => ({ ...s, [x.tierId]: v }))}
                          />
                        ) : (
                          t('sessions', { sessions: compact(o.sessionLimit) })
                        )}
                      </span>
                      {supportLevel && (
                        <span className={CARD_ROW} data-plan-support={supportLevel}>
                          <Icon name="life-buoy" size={12} color="var(--text-tertiary)" className="flex-none" />
                          {t(`support.${supportLevel}`)}
                        </span>
                      )}
                      {o.retentionDays !== null && (
                        <span className={CARD_ROW}>
                          <Icon name="clock" size={12} color="var(--text-tertiary)" className="flex-none" />
                          {t('historyDays', { days: o.retentionDays })}
                        </span>
                      )}
                      {line && benefits.length > 0 && (
                        <div data-plan-features={x.tierId} className="mt-2.5 grid gap-1">
                          <span className="text-(--text-tertiary)">
                            {line.includes
                              ? t.rich('features.includes', {
                                  plan: line.includes,
                                  b: (value) => <b className="font-semibold text-(--text-secondary)">{value}</b>
                                })
                              : t('features.heading')}
                          </span>
                          {benefits.map((b) => (
                            <span key={b.id} data-plan-feature={b.id} className={`${CARD_ROW} text-(--text-primary)`}>
                              <Icon name="circle-check" size={12} color="var(--status-online)" className="flex-none" />
                              {b.label}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="grid content-end gap-1.5" data-plan-actions={x.tierId}>
                      {actions(x, o)}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </>
    )
  } else if (step === 'review' && option && path === 'scheduled' && trialEndsAt && option.tierId === FREE_TIER_ID) {
    const history = retentionWarning(option, trialEndsAt)
    body = (
      <>
        <div className="modalhead shrink-0">
          <h2 id={titleId} className="flex-1 text-[17px] leading-normal font-semibold">
            {t('trial.cancelTitle')}
          </h2>
          {close}
        </div>
        <div className="modalbody grid min-h-0 gap-3.5 overscroll-contain max-desktop:p-4" data-plan-review={path}>
          <p className="text-[14px] leading-5">
            {t.rich('trial.cancelSummary', {
              plan: sub.tierName,
              date: trialEnd,
              free: option.tierName,
              strong: (value) => <strong className="font-semibold">{value}</strong>
            })}
          </p>
          <dl className="border-y border-(--border-subtle)">
            <div
              data-quote-row="true"
              className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2.5 text-[13px] leading-5"
            >
              <dt className="text-(--text-secondary)">{t('trial.monthlyLimit')}</dt>
              <dd className="font-medium whitespace-nowrap tabular-nums">
                {sub.sessionLimit !== option.sessionLimit && (
                  <span className="text-(--text-secondary)">{number(sub.sessionLimit)} → </span>
                )}
                <strong className="font-semibold">{number(option.sessionLimit)}</strong>
              </dd>
            </div>
          </dl>
          {history && (
            <Note warn icon="triangle-exclamation-point" title={t('trial.historyRetention')}>
              {t('trial.historyWarning', history)}
            </Note>
          )}
          <p className="text-[13px] leading-5 text-(--text-secondary)">{t('trial.cancelNote', { date: trialEnd })}</p>
          {error && <InlineError text={error} />}
        </div>
        <div className="modalfoot flex-wrap shrink-0 justify-end max-desktop:px-4">
          <Button size="sm" variant="secondary" disabled={busy} onClick={onClose}>
            {t('trial.keep')}
          </Button>
          <Button size="sm" disabled={busy} onClick={() => void confirm()}>
            {t('trial.confirmCancel')}
          </Button>
        </div>
      </>
    )
  } else if (step === 'review' && option && path) {
    const now = path !== 'scheduled'
    const paidThrough = path === 'immediate' ? (quote?.quote.paidThrough ?? sub.paidThrough) : sub.paidThrough
    const when = paidThrough ? day(paidThrough) : t('review.atRenewal')
    const pickable = reviewSizes.length > 1 && reviewSizes.some((o) => o.optionId === option.optionId)
    const newLimit = pickable ? (
      <FieldSelect
        inline
        value={option.optionId}
        disabled={busy}
        ariaLabel={t('size', { plan: option.tierName })}
        options={reviewSizes.map((o) => ({ value: o.optionId, label: number(o.sessionLimit) }))}
        onChange={resize}
      />
    ) : (
      number(option.sessionLimit)
    )
    const sessions: ReviewRow = {
      k: t('sessionsPerMonth'),
      v:
        sub.sessionLimit === option.sessionLimit ? (
          newLimit
        ) : (
          <span>
            {`${number(sub.sessionLimit)} → `}
            {newLimit}
          </span>
        )
    }
    const price = option.priceCents ?? 0
    const startTrial = path === 'checkout' && via === 'trial' && !!trialDays
    const payNow = path === 'immediate' && !!quote?.quote.endsTrial
    const switchAtEnd = !!trialEndsAt && path === 'scheduled'
    const due = startTrial ? 0 : path === 'checkout' ? price : path === 'scheduled' ? 0 : quote?.quote.amountCents
    const creditsAdded = (grant: number) => (grant > 0 ? `+${fmtMicroUsd(grant)}` : fmtMicroUsd(0))
    const monthlyPrice = t('optionMeta', { price: usd(price) })
    const forfeit = quote?.quote.forfeitMicro
    // The trial's length is the service's; it ends that many days after the card is saved, so today's count is an estimate.
    const offerEnds = startTrial ? day(new Date(Date.now() + trialDays * DAY_MS).toISOString()) : ''
    let rows: ReviewRow[] | null
    if (startTrial)
      rows = [
        { k: t('trial.ends'), v: offerEnds },
        ...(option.trialGrantMicro ? [{ k: t('trial.credits'), v: creditsAdded(option.trialGrantMicro) }] : []),
        { k: t('trial.then'), v: monthlyPrice }
      ]
    else if (payNow)
      rows = [
        { k: t('trial.label'), v: t('trial.endsNow') },
        ...(forfeit != null ? [{ k: t('trial.forfeit'), v: `−${fmtMicroUsd(forfeit)}` }] : []),
        { k: t('review.nextCharge'), v: t('review.nextChargeValue', { date: when, price: usd(price) }) }
      ]
    else if (switchAtEnd)
      rows = [
        { k: t('review.takesEffect'), v: t('trial.atEnd', { date: trialEnd }) },
        { k: t('trial.firstCharge'), v: t('review.nextChargeValue', { date: trialEnd, price: usd(price) }) },
        sessions
      ]
    else if (path === 'checkout')
      rows = [
        { k: t('review.monthlyRenewal'), v: monthlyPrice },
        sessions,
        { k: t('review.creditsAdded'), v: creditsAdded(option.grantMicro) }
      ]
    else if (path === 'immediate')
      rows = quote
        ? [
            { k: t('review.nextCharge'), v: t('review.nextChargeValue', { date: when, price: usd(price) }) },
            sessions,
            { k: t('review.creditsAdded'), v: creditsAdded(quote.quote.grantMicro) }
          ]
        : null
    else
      rows = [
        { k: t('review.takesEffect'), v: when },
        sessions,
        ...(option.tierId === FREE_TIER_ID ? [] : [{ k: t('review.monthlyRenewal'), v: monthlyPrice }])
      ]
    // The picker leads and outlives a quote, so it keeps its place and focus while the terms below it change.
    if (pickable) rows = [sessions, ...(rows ?? []).filter((r) => r !== sessions)]
    const history = now ? null : retentionWarning(option, sub.paidThrough)
    const retry = path === 'immediate' && !quote && !!error
    const cta = startTrial
      ? t('trial.addCard')
      : path === 'scheduled'
        ? t('review.schedule')
        : path === 'checkout'
          ? t('review.pay', { amount: usd(price) })
          : quote
            ? t('review.pay', { amount: usd(quote.quote.amountCents) })
            : t('review.quoting')
    body = (
      <>
        {/* Escape here is the Back button, not a close. */}
        <EscapeLayer onEscape={busy ? undefined : back} />
        <div className="modalhead shrink-0">
          <h2 id={titleId} className="flex-1 text-[17px] leading-normal font-semibold">
            {startTrial
              ? t('trial.start')
              : payNow
                ? t('trial.payNow')
                : switchAtEnd
                  ? t('trial.switchTitle')
                  : now
                    ? t('review.upgrade')
                    : t('review.scheduleTitle')}
          </h2>
          {close}
        </div>
        <div className="modalbody min-h-0 overscroll-contain max-desktop:p-4" data-plan-review={path}>
          <div className="mb-4 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-2 rounded-lg border border-(--border-subtle) p-2">
            <dl className="px-2 py-1.5">
              <dt className="text-[12px] leading-4 text-(--text-secondary)">{t('currentPlan')}</dt>
              <dd className="mt-1 text-[14px] leading-5 font-medium [overflow-wrap:anywhere]">
                {trialEndsAt ? t('trial.current', { plan: sub.tierName }) : sub.tierName}
              </dd>
            </dl>
            <Icon name="arrow-right" size={16} color="var(--text-tertiary)" className="self-center" />
            <dl className="rounded-sm bg-(--surface-app) px-2 py-1.5">
              <dt className="text-[12px] leading-4 text-(--text-secondary)">{t('review.newPlan')}</dt>
              <dd className="mt-1 text-[14px] leading-5 font-semibold [overflow-wrap:anywhere]">{option.tierName}</dd>
            </dl>
          </div>
          {rows && (pickable || due !== undefined) ? (
            <dl className="overflow-hidden rounded-lg border border-(--border-subtle)">
              <div
                data-quote-row="true"
                className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-(--border-subtle) bg-(--surface-app) px-3.5 py-3"
              >
                <dt className="text-[13px] leading-5 font-semibold">{t('review.dueToday')}</dt>
                <dd className="ml-auto text-right">
                  {due !== undefined ? (
                    <span className="text-[26px] leading-none font-semibold tracking-tight tabular-nums">
                      {usd(due)}
                    </span>
                  ) : (
                    !error && (
                      <span
                        className="block h-[26px] w-20 animate-pulse rounded-md bg-(--surface-sunken)"
                        data-plan-quoting="true"
                      />
                    )
                  )}
                  {due !== undefined && path === 'immediate' && !payNow && (
                    <span className="block text-[11px] leading-4 text-(--text-secondary)">{t('review.prorated')}</span>
                  )}
                </dd>
              </div>
              {rows.map((r) => (
                <div key={r.k} data-quote-row="true" className={DETAIL_ROW}>
                  <dt className="text-(--text-secondary)">{r.k}</dt>
                  <dd className="min-w-0 text-right font-medium tabular-nums [overflow-wrap:anywhere]">{r.v}</dd>
                </div>
              ))}
            </dl>
          ) : (
            !error && (
              <div className="h-[150px] animate-pulse rounded-md bg-(--surface-sunken)" data-plan-quoting="true" />
            )
          )}
          {refreshed && quote && <Note warn>{t('review.refreshed')}</Note>}
          {history && <Note warn>{t('review.historyWarning', history)}</Note>}
          {payNow && quote.quote.grantMicro > 0 && (
            <Note>{t('trial.includes', { amount: fmtMicroUsd(quote.quote.grantMicro) })}</Note>
          )}
          {path === 'immediate' && sub.scheduled && (
            <Note warn>
              {trialEndsAt
                ? sub.scheduled.tierId === FREE_TIER_ID
                  ? t('trial.replacesCancel')
                  : t('trial.replacesScheduled', { plan: scheduledLabel ?? '' })
                : sub.scheduled.tierId === FREE_TIER_ID
                  ? t('review.replacesCancel', { date: when })
                  : t('review.replacesScheduled', { plan: scheduledLabel ?? '', date: when })}
            </Note>
          )}
          {startTrial && <Note>{t('trial.cardNote', { date: offerEnds })}</Note>}
          {!now && <Note>{t('review.cancelBefore', { date: when })}</Note>}
          {error && <InlineError text={error} />}
        </div>
        <div className="modalfoot shrink-0 justify-end max-desktop:px-4">
          <Button size="sm" variant="secondary" onClick={back}>
            {t('back')}
          </Button>
          {retry ? (
            <Button size="sm" onClick={() => void requestQuote(false)}>
              {t('review.retry')}
            </Button>
          ) : (
            <Button size="sm" disabled={busy || (path === 'immediate' && !quote)} onClick={() => void confirm()}>
              {cta}
            </Button>
          )}
        </div>
      </>
    )
  } else if (step === 'paying') {
    const title =
      outcome?.kind === 'stalled'
        ? t('paying.stalledTitle')
        : outcome?.kind === 'expired'
          ? t('paying.expiredTitle')
          : outcome?.kind === 'error'
            ? t('paying.errorTitle')
            : trialCheckout
              ? t('trial.confirmingCard')
              : t('paying.title')
    const text =
      outcome?.kind === 'stalled'
        ? t('paying.stalledText')
        : outcome?.kind === 'expired'
          ? t('paying.expiredText')
          : outcome?.kind === 'error'
            ? outcome.message
            : null
    const payUrl = !outcome && change?.status === 'pending' ? change.payUrl : null
    body = (
      <>
        <div className="modalbody px-7 py-10 text-center" data-plan-paying={outcome?.kind ?? 'confirming'}>
          {outcome ? (
            <span className={AMBER_TILE}>
              <Icon name={outcome.kind === 'stalled' ? 'clock' : 'triangle-exclamation-point'} size={21} />
            </span>
          ) : (
            <Icon name="loader-circle" size={26} color="var(--brand)" className="mx-auto animate-spin" />
          )}
          <h2 id={titleId} className="mt-3.5 font-sans text-[15px] leading-normal font-semibold">
            {title}
          </h2>
          {text && (
            <div className="mx-auto mt-1.5 max-w-[400px] font-sans text-[12.5px] font-normal leading-[1.65] text-(--text-secondary)">
              {text}
            </div>
          )}
          {payUrl && (
            <>
              <div className="mx-auto mt-1.5 max-w-[400px] font-sans text-[12.5px] font-normal leading-[1.65] text-(--text-secondary)">
                {t('paying.action')}
              </div>
              <a className="lnk mx-auto mt-3 flex w-fit" href={payUrl} target="_blank" rel="noopener noreferrer">
                {t('paying.pay')}
                <Icon name="arrow-up-right" size={12} />
              </a>
            </>
          )}
        </div>
        {outcome && (
          <div className="modalfoot">
            <span className="flex-1" />
            <Button size="sm" variant="secondary" onClick={onClose}>
              {t('close')}
            </Button>
          </div>
        )}
      </>
    )
  } else if (step === 'done') {
    // A completed purchase names the active plan, while a scheduled change names its effective date.
    const settled = change
      ? plans?.options.find((o) => o.tierId === change.tierId && o.optionId === change.optionId)
      : option
    const scheduled = !change && path === 'scheduled'
    // A trial grants its own credit, not the plan's; the reread tells whether the card earned it.
    const trialStarted = !!change && !quote && (trialCheckout || !!sub.trialEndsAt)
    const credits = trialStarted ? 0 : change && quote ? quote.quote.grantMicro : (settled?.grantMicro ?? 0)
    const active = settled ? settled.tierName : change?.tierId
    const title = scheduled
      ? sub.paidThrough
        ? t('done.scheduled', { date: day(sub.paidThrough) })
        : t('done.scheduledAtRenewal')
      : trialStarted
        ? t('trial.started')
        : quote?.quote.endsTrial
          ? t('trial.subscribed', { plan: active ?? '' })
          : t('done.upgraded')
    const details = [
      ...(settled && scheduled ? [{ k: t('review.newPlan'), v: settled.tierName }] : []),
      ...(settled ? [{ k: t('sessionsPerMonth'), v: number(settled.sessionLimit) }] : []),
      ...(!scheduled && credits > 0 ? [{ k: t('review.creditsAdded'), v: `+${fmtMicroUsd(credits)}` }] : [])
    ]
    body = (
      <>
        <div className="modalbody min-h-0 overscroll-contain max-desktop:p-4" data-plan-done="true">
          <div className="flex items-center gap-3">
            <span
              className={`flex size-10 flex-none items-center justify-center rounded-full ${scheduled ? 'bg-(--surface-active) text-(--text-primary)' : 'bg-(--green-50) text-(--green-500)'}`}
            >
              <Icon name={scheduled ? 'calendar-clock' : 'check'} size={19} strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <h2 id={titleId} className="text-[17px] leading-6 font-semibold">
                {title}
              </h2>
              {!scheduled && active && (
                <p className="text-[12px] leading-4 text-(--text-secondary) [overflow-wrap:anywhere]">
                  {trialStarted && sub.trialEndsAt
                    ? t('trial.until', { plan: active, date: day(sub.trialEndsAt) })
                    : t('done.active', { plan: active })}
                </p>
              )}
            </div>
          </div>
          {details.length > 0 && (
            <dl className="mt-4 overflow-hidden rounded-lg border border-(--border-subtle)">
              {details.map(({ k, v }) => (
                <div key={k} className={DETAIL_ROW}>
                  <dt className="text-(--text-secondary)">{k}</dt>
                  <dd className="min-w-0 text-right font-medium tabular-nums [overflow-wrap:anywhere]">{v}</dd>
                </div>
              ))}
            </dl>
          )}
          {trialStarted && sub.trialCreditGranted === false && <Note warn>{t('trial.noCredit')}</Note>}
        </div>
        <div className="modalfoot shrink-0 justify-end max-desktop:px-4">
          <Button size="sm" onClick={onClose}>
            {t('done.done')}
          </Button>
        </div>
      </>
    )
  }

  return (
    <Dialog
      onClose={onClose}
      dismissOnBackdrop
      className={
        step === 'choose' && !onContract && !blocked
          ? 'max-w-[900px]'
          : step === 'done'
            ? 'max-w-[420px]'
            : 'max-w-[540px]'
      }
      aria-labelledby={titleId}
      data-plan-dialog={step}
    >
      {body}
    </Dialog>
  )
}
