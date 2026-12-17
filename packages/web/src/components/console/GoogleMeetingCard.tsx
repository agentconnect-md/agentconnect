'use client'

// The organization's Google Meeting integration (google-meeting-service.md §14): its switch and the one-time notice.
import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { ApiError, setMeetingIntegration } from '@/lib/api'
import { meetingServiceEnabled, useMeetingIntegration } from '@/lib/meeting-integration'
import { useOrgs } from '@/lib/org-context'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { Icon, Toggle } from '@/components/ui'

export const MEETING_NOTICE_REQUIRED = 'MEETING_NOTICE_REQUIRED'

/** What turning Google Meeting on means, shown once for the organization and once per agent. */
export function MeetingNotice({ once }: { once: string }) {
  const t = useTranslations('Integrations.googleMeeting.notice')
  return (
    <>
      <ul className="m-0 flex list-disc flex-col gap-[6px] pl-[18px]" data-meeting-notice>
        <li>{t('join')}</li>
        <li>{t('kept')}</li>
        <li>{t('readers')}</li>
        <li>{t('off')}</li>
        <li>{t('terms')}</li>
      </ul>
      <p className="m-0 mt-[10px]">{once}</p>
    </>
  )
}

/** Renders nothing on a deployment without a meeting service. */
export function GoogleMeetingCard() {
  if (!meetingServiceEnabled()) return null
  return <MeetingIntegrationCard />
}

function MeetingIntegrationCard() {
  const t = useTranslations('Integrations.googleMeeting')
  const { activeOrg } = useOrgs()
  const { data, mutate } = useMeetingIntegration()
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const on = data?.enabled === true
  const canEdit = data?.canEdit === true

  const save = async (enabled: boolean, acceptNotice = false): Promise<boolean> => {
    if (!activeOrg) return false
    setSaving(true)
    setError(null)
    try {
      await mutate(await setMeetingIntegration(activeOrg.id, { enabled, ...(acceptNotice ? { acceptNotice } : {}) }), {
        revalidate: false
      })
      return true
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === MEETING_NOTICE_REQUIRED) setNotice(true)
      else setError(cause instanceof Error ? cause.message : String(cause))
      return false
    } finally {
      setSaving(false)
    }
  }

  const toggle = (next: boolean) => {
    // The first owner to turn it on confirms the notice once; turning it off or on again asks nothing.
    if (next && !data?.noticeAcceptedAt) return setNotice(true)
    void save(next)
  }

  return (
    <div className="card overflow-hidden max-desktop:rounded-lg" data-google-meeting-card>
      <div className="cardhead flex-wrap gap-2">
        <span className="flex items-center gap-[9px]">
          <Icon name="video" size={16} color="var(--text-secondary)" />
          <span className="cardtitle">{t('title')}</span>
        </span>
        <div className="ml-auto flex items-center gap-2">
          <Toggle checked={on} disabled={!data || !canEdit || saving} ariaLabel={t('title')} onChange={toggle} />
        </div>
      </div>
      <div className="flex flex-col gap-2 px-4 py-3">
        <p className="m-0 font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
          {t('description')}
        </p>
        <p className="m-0 font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
          {on ? t('agentsHint') : t('offHint')}
        </p>
        {data && !canEdit && (
          <p className="m-0 font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
            {t('ownerOnly')}
          </p>
        )}
        {error && !notice && (
          <div role="alert" className="font-sans text-[12.5px] leading-[1.5] text-(--status-error)">
            {error}
          </div>
        )}
      </div>
      {notice && (
        <ConfirmationDialog
          title={t('notice.title')}
          confirmLabel={t('notice.confirm')}
          busy={saving}
          busyLabel={t('saving')}
          error={error}
          onConfirm={() => {
            void save(true, true).then((saved) => {
              if (saved) setNotice(false)
            })
          }}
          onClose={() => {
            if (saving) return
            setNotice(false)
            setError(null)
          }}
        >
          <MeetingNotice once={t('notice.onceOrganization')} />
        </ConfirmationDialog>
      )}
    </div>
  )
}
