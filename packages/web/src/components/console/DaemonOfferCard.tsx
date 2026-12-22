'use client'

// The trial chat's one offer of the next step (preset-agents.md §6.4): connect a daemon of the org's own.

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useConsoleData } from '@/lib/data-context'
import { daemonEverConnected, isPoolPlacementKind, localDaemons, type Agent } from '@/lib/data'
import { featureFlagEnabled } from '@/lib/feature-flags'
import { useOrgs } from '@/lib/org-context'
import { useModal } from '@/components/console/ModalProvider'
import { Button, Icon } from '@/components/ui'

/** Answers a trial conversation needs before the offer. */
export const DAEMON_OFFER_AFTER_ANSWERS = 3

export function DaemonOfferCard({
  agent,
  answers,
  busy
}: {
  agent: Agent | undefined
  /** Agent turns in this conversation that said something. */
  answers: number
  /** A turn is running; the offer waits for it, so it never lands mid-answer. */
  busy: boolean
}) {
  const { activeOrg, myRole, updateOrg } = useOrgs()
  const { daemons, daemonsLoading, orgSetIds } = useConsoleData()
  const orgId = activeOrg?.id
  // The org flag is set as soon as the card shows, so this page keeps its own record of showing it.
  const [offered, setOffered] = useState(false)

  const applies =
    featureFlagEnabled('managed') &&
    myRole === 'owner' &&
    agent?.builtin === true &&
    isPoolPlacementKind(agent.placementKind, agent.setId, orgSetIds) &&
    !daemonsLoading &&
    !localDaemons(daemons).some(daemonEverConnected)
  // An older Control Plane omits the flag and could not remember the offer, so only an explicit false counts.
  const due = applies && !busy && answers >= DAEMON_OFFER_AFTER_ANSWERS && activeOrg?.daemonOfferShown === false

  useEffect(() => {
    if (!due || offered || !orgId) return
    setOffered(true)
    void updateOrg(orgId, { daemonOfferShown: true }).catch(() => {})
  }, [due, offered, orgId, updateOrg])

  const [dismissed, setDismissed] = useState(false)
  return applies && offered && !dismissed ? <Offer onDismiss={() => setDismissed(true)} /> : null
}

function Offer({ onDismiss }: { onDismiss: () => void }) {
  const t = useTranslations('GettingStarted.daemonOffer')
  const { openModal } = useModal()
  return (
    <div
      role="status"
      className="mb-2 flex flex-wrap items-center gap-2.5 rounded-[11px] border border-(--border-default) bg-(--surface-card) px-3 py-2.5 font-sans text-[13px] font-normal leading-[1.45]"
    >
      <span className="flex h-[26px] w-[26px] flex-none items-center justify-center rounded-[7px] bg-(--brand-soft) text-(--brand)">
        <Icon name="server" size={14} />
      </span>
      <span className="min-w-0 flex-1 max-desktop:basis-[calc(100%-40px)]">
        <b className="font-semibold">{t('title')}</b> <span className="text-(--text-secondary)">{t('body')}</span>
      </span>
      <Button size="sm" variant="ghost" onClick={onDismiss}>
        {t('dismiss')}
      </Button>
      <Button size="sm" onClick={() => openModal('daemon')}>
        {t('action')}
      </Button>
    </div>
  )
}
