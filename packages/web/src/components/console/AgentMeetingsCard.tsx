'use client'

// The agent's Meetings tool: Google Meeting's switch where a meeting service is configured (google-meeting-service.md §14), else the first build's (meeting-notetaker.md §8).
import { useId, useState } from 'react'
import Link from 'next/link'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { MEETING_DISPLAY_NAME_MAX, type MeetingLocation } from '@agentconnect.md/protocol/meetings'
import { ApiError, fetchProviderKeys, type UpdateAgentInput } from '@/lib/api'
import { artifactsContentDomain } from '@/lib/artifact'
import { computerStatusTone, useComputers } from '@/lib/computers'
import { agentLabel } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { featureFlagEnabled } from '@/lib/feature-flags'
import { meetingServiceEnabled, useMeetingIntegration } from '@/lib/meeting-integration'
import { meetingDisplayName, meetingExposure, meetingPlaceKey, meetingPlaces, type MeetingPlace } from '@/lib/meetings'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { MeetingNotice } from '@/components/console/GoogleMeetingCard'
import { RadioGroup, RadioItem } from '@/components/ui/RadioGroup'
import { Button, Icon, Toggle } from '@/components/ui'

export const MEETINGS_NOTICE_REQUIRED = 'MEETINGS_NOTICE_REQUIRED'
export const MEETINGS_NOT_ENABLED = 'MEETINGS_NOT_ENABLED'

type Props = {
  agentId: string
  canEdit: boolean
  /** The features the agent's serving daemon reports, or undefined before they are known. */
  daemonFeatures: readonly string[] | undefined
  /** The agent runs on the deployment's pool, which joins from a Computer only. */
  pool: boolean
}

/** The service's switch where the deployment has one; otherwise nothing renders, and nothing is read, unless the `meetings` flag is on. */
export function AgentMeetingsCard(props: Props) {
  if (meetingServiceEnabled()) return <GoogleMeetingAgentCard agentId={props.agentId} canEdit={props.canEdit} />
  if (!featureFlagEnabled('meetings')) return null
  return <MeetingsCard {...props} />
}

type Setting = NonNullable<UpdateAgentInput['meetings']>
type Blocked = 'not-served' | 'no-artifacts' | 'no-key'

function MeetingsCard({ agentId, canEdit, daemonFeatures, pool }: Props) {
  const t = useTranslations('Agents.detail.meetings')
  const { getAgent, updateAgent } = useConsoleData()
  const { activeOrg, orgPath } = useOrgs()
  const { data: computers } = useComputers()
  const { data: keys } = useSWR(consoleKeys.providerKeys(activeOrg?.id), ([, id]) => fetchProviderKeys(id))
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const agent = getAgent(agentId)
  const stored = agent?.meetings
  const on = stored?.enabled === true
  const name = agent ? agentLabel(agent) : ''

  // The CP omits the setting while its switch is off; Notes needs the artifact store; transcription needs the org's OpenAI key (D3).
  const blocked: Blocked | null =
    agent && stored === undefined
      ? 'not-served'
      : artifactsContentDomain() === undefined
        ? 'no-artifacts'
        : keys && !keys.some((key) => key.provider === 'openai' && key.configured)
          ? 'no-key'
          : null
  // Turning it off stays possible whatever blocks turning it on.
  const canTurnOn = canEdit && !saving && keys !== undefined && blocked === null

  const current: Setting = {
    enabled: on,
    location: stored?.location ?? null,
    notes: stored?.notes ?? true,
    ...(stored?.displayName ? { displayName: stored.displayName } : {})
  }

  const save = async (next: Setting, acknowledge = false): Promise<boolean> => {
    setSaving(true)
    setError(null)
    try {
      await updateAgent(agentId, { meetings: next, ...(acknowledge ? { acknowledge: true } : {}) })
      return true
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === MEETINGS_NOTICE_REQUIRED) setNotice(true)
      else if (cause instanceof ApiError && cause.code === MEETINGS_NOT_ENABLED) setError(t('blocked.notServed'))
      else setError(cause instanceof Error ? cause.message : String(cause))
      return false
    } finally {
      setSaving(false)
    }
  }

  const toggle = (next: boolean) => {
    if (!next) return void save({ ...current, enabled: false })
    // The first person to turn it on confirms the notice once; meetings do not ask again (§8).
    if (!stored?.acknowledged) return setNotice(true)
    void save({ ...current, enabled: true })
  }

  return (
    <div className="card overflow-hidden max-desktop:rounded-lg desktop:max-w-[760px]" data-meetings-card>
      <div className="cardhead flex-wrap gap-2">
        <span className="cardtitle">{t('title')}</span>
        <div className="ml-auto flex items-center gap-2">
          <Toggle
            checked={on}
            disabled={on ? !canEdit || saving : !canTurnOn}
            ariaLabel={t('title')}
            onChange={toggle}
          />
        </div>
      </div>
      <p className="m-0 px-4 pt-3 font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
        {t('description', { name })}
      </p>
      {blocked && (
        <p
          className="m-0 flex items-start gap-[7px] px-4 pt-2 font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)"
          data-meetings-blocked={blocked}
        >
          <Icon name="triangle-exclamation-point" size={13} className="mt-[2px] flex-none" />
          {blocked === 'no-key' ? (
            <span>
              {t('blocked.noKey')}{' '}
              <Link className="lnk text-[12px]" href={orgPath('/daemons#provider-keys')}>
                {t('blocked.providerKeys')}
              </Link>
            </span>
          ) : (
            <span>{blocked === 'no-artifacts' ? t('blocked.noArtifacts') : t('blocked.notServed')}</span>
          )}
        </p>
      )}
      {!canEdit && (
        <p className="m-0 px-4 pt-2 font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
          {t('readOnly')}
        </p>
      )}
      {error && !notice && (
        <div role="alert" className="px-4 pt-2 font-sans text-[12.5px] leading-[1.5] text-(--status-error)">
          {error}
        </div>
      )}
      {on ? (
        <MeetingsSettings
          agentId={agentId}
          agentName={name}
          canEdit={canEdit && !saving}
          current={current}
          places={meetingPlaces({
            agentId,
            computers: computers ?? [],
            daemonFeatures,
            pool,
            stored: current.location
          })}
          onSave={save}
        />
      ) : (
        <div className="h-4" />
      )}
      {notice && (
        <ConfirmationDialog
          title={t('notice.title', { name })}
          confirmLabel={t('notice.confirm')}
          busy={saving}
          busyLabel={t('saving')}
          error={error}
          onConfirm={() => {
            void save({ ...current, enabled: true }, true).then((saved) => {
              if (saved) setNotice(false)
            })
          }}
          onClose={() => {
            if (saving) return
            setNotice(false)
            setError(null)
          }}
        >
          <ul className="m-0 flex list-disc flex-col gap-[6px] pl-[18px]" data-meetings-notice>
            <li>{t('notice.guest', { name })}</li>
            <li>{t('notice.transcribed')}</li>
            <li>{t('notice.readers')}</li>
            <li>{t('notice.computer')}</li>
            <li>{t('notice.terms')}</li>
          </ul>
          <p className="m-0 mt-[10px]">{t('notice.once')}</p>
        </ConfirmationDialog>
      )}
    </div>
  )
}

/** The agent's Google Meeting switch: no place to pick and no key to add, only the organization's integration and the notice. */
function GoogleMeetingAgentCard({ agentId, canEdit }: { agentId: string; canEdit: boolean }) {
  const t = useTranslations('Agents.detail.meetings')
  const { getAgent, updateAgent } = useConsoleData()
  const { orgPath, myRole } = useOrgs()
  const { data: integration } = useMeetingIntegration()
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const agent = getAgent(agentId)
  const stored = agent?.meetings
  const on = stored?.enabled === true
  const name = agent ? agentLabel(agent) : ''
  const notServed = agent !== undefined && stored === undefined
  const orgOff = integration !== undefined && !integration.enabled
  // Turning it off stays possible whatever blocks turning it on.
  const canTurnOn = canEdit && !saving && integration?.enabled === true && !notServed

  const save = async (enabled: boolean, acknowledge = false): Promise<boolean> => {
    setSaving(true)
    setError(null)
    try {
      // The service needs no location, and a stale one (a revoked Computer) would refuse the save.
      const next: Setting = {
        enabled,
        location: null,
        notes: stored?.notes ?? true,
        ...(stored?.displayName ? { displayName: stored.displayName } : {})
      }
      await updateAgent(agentId, { meetings: next, ...(acknowledge ? { acknowledge: true } : {}) })
      return true
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === MEETINGS_NOTICE_REQUIRED) setNotice(true)
      else if (cause instanceof ApiError && cause.code === MEETINGS_NOT_ENABLED) setError(t('blocked.notServed'))
      else setError(cause instanceof Error ? cause.message : String(cause))
      return false
    } finally {
      setSaving(false)
    }
  }

  const toggle = (next: boolean) => {
    if (!next) return void save(false)
    // The first person to turn it on for this agent confirms the notice once.
    if (!stored?.acknowledged) return setNotice(true)
    void save(true)
  }

  return (
    <div className="card overflow-hidden max-desktop:rounded-lg desktop:max-w-[760px]" data-google-meeting-agent>
      <div className="cardhead flex-wrap gap-2">
        <span className="cardtitle">{t('service.title')}</span>
        <div className="ml-auto flex items-center gap-2">
          <Toggle
            checked={on}
            disabled={on ? !canEdit || saving : !canTurnOn}
            ariaLabel={t('service.title')}
            onChange={toggle}
          />
        </div>
      </div>
      <p className="m-0 px-4 pt-3 font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
        {t('service.description', { name })}
      </p>
      {(notServed || orgOff) && (
        <p
          className="m-0 flex items-start gap-[7px] px-4 pt-2 font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)"
          data-meetings-blocked={notServed ? 'not-served' : 'org-off'}
        >
          <Icon name="triangle-exclamation-point" size={13} className="mt-[2px] flex-none" />
          {notServed ? (
            <span>{t('blocked.notServed')}</span>
          ) : (
            <span>
              {on ? t('service.orgOffOn', { name }) : t('service.orgOff')}{' '}
              {myRole === 'owner' ? (
                <Link className="lnk text-[12px]" href={orgPath('/integrations')}>
                  {t('service.integrations')}
                </Link>
              ) : (
                t('service.askOwner')
              )}
            </span>
          )}
        </p>
      )}
      {!canEdit && (
        <p className="m-0 px-4 pt-2 font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
          {t('readOnly')}
        </p>
      )}
      {error && !notice && (
        <div role="alert" className="px-4 pt-2 font-sans text-[12.5px] leading-[1.5] text-(--status-error)">
          {error}
        </div>
      )}
      <div className="h-4" />
      {notice && (
        <ConfirmationDialog
          title={t('service.noticeTitle', { name })}
          confirmLabel={t('service.confirm')}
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
          <MeetingNotice once={t('service.once')} />
        </ConfirmationDialog>
      )}
    </div>
  )
}

function MeetingsSettings({
  agentId,
  agentName,
  canEdit,
  current,
  places,
  onSave
}: {
  agentId: string
  agentName: string
  canEdit: boolean
  current: Setting
  places: MeetingPlace[]
  onSave: (next: Setting) => Promise<boolean>
}) {
  const t = useTranslations('Agents.detail.meetings')
  const fid = useId()
  const [picked, setPicked] = useState<string | null>(null)
  const [draft, setDraft] = useState<string | null>(null)
  const value = picked ?? meetingPlaceKey(current.location)
  const chosen = places.find((place) => place.key === value)
  const exposure = chosen?.kind === 'computer' ? meetingExposure(chosen.computer) : null
  const shownName = draft ?? current.displayName ?? ''
  const parsedName = meetingDisplayName(shownName)
  const nameChanged = draft !== null && parsedName !== null && parsedName !== (current.displayName ?? '')

  const pick = (key: string) => {
    const place = places.find((p) => p.key === key)
    if (!canEdit || !place || place.kind === 'gone' || place.blocked || key === value) return
    const location: MeetingLocation =
      place.kind === 'daemon' ? { kind: 'daemon' } : { kind: 'computer', computerId: place.computer.id }
    setPicked(key)
    void onSave({ ...current, location }).finally(() => setPicked(null))
  }

  const saveName = () => {
    if (!nameChanged || parsedName === null) return
    const { displayName: _old, ...rest } = current
    void onSave(parsedName ? { ...rest, displayName: parsedName } : rest).then((saved) => {
      if (saved) setDraft(null)
    })
  }

  return (
    <div className="flex flex-col gap-4 px-4 pt-4 pb-4" data-meetings-settings={agentId}>
      <div className="flex flex-col gap-2">
        <span id={`${fid}-where`} className="fldlbl">
          {t('where.title')}
        </span>
        <RadioGroup value={value} aria-labelledby={`${fid}-where`} disabled={!canEdit} className="flex flex-col gap-2">
          {places.map((place) => (
            <PlaceRow key={place.key} place={place} on={place.key === value} onPick={pick} />
          ))}
        </RadioGroup>
        {!value && (
          <p className="m-0 font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
            {t('where.none')}
          </p>
        )}
        {exposure && (
          <p
            className="m-0 flex items-start gap-[7px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-secondary)"
            data-meetings-exposure={exposure}
          >
            <Icon name="triangle-exclamation-point" size={13} className="mt-[2px] flex-none text-(--amber-500)" />
            <span>{exposure === 'shell' ? t('where.exposureShell') : t('where.exposureTakeover')}</span>
          </p>
        )}
      </div>
      <div className="fld">
        <label className="fldlbl" htmlFor={`${fid}-name`}>
          {t('displayName.label')}
        </label>
        <div className="flex flex-col gap-2 desktop:flex-row desktop:items-center">
          <input
            id={`${fid}-name`}
            className="inp min-w-0 flex-1 placeholder:text-(--text-tertiary)"
            value={shownName}
            placeholder={agentName}
            maxLength={MEETING_DISPLAY_NAME_MAX}
            readOnly={!canEdit}
            aria-invalid={parsedName === null}
            aria-describedby={`${fid}-name-hint`}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') saveName()
            }}
          />
          {canEdit && (
            <Button variant="secondary" size="sm" disabled={!nameChanged} onClick={saveName}>
              {t('displayName.save')}
            </Button>
          )}
        </div>
        <span
          id={`${fid}-name-hint`}
          className={
            parsedName === null
              ? 'font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)'
              : 'font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)'
          }
        >
          {parsedName === null ? t('displayName.invalid') : t('displayName.hint', { name: agentName })}
        </span>
      </div>
      <div className="flex items-start gap-3" data-meetings-notes={current.notes ? 'on' : 'off'}>
        <div className="min-w-0 flex-1">
          <div className="font-sans text-[13px] font-semibold leading-normal">{t('notes.label')}</div>
          <div className="mt-[2px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
            {t('notes.hint', { name: agentName })}
          </div>
        </div>
        <Toggle
          checked={current.notes}
          disabled={!canEdit}
          ariaLabel={t('notes.label')}
          onChange={(notes) => void onSave({ ...current, notes })}
        />
      </div>
    </div>
  )
}

function PlaceRow({ place, on, onPick }: { place: MeetingPlace; on: boolean; onPick: (key: string) => void }) {
  const t = useTranslations('Agents.detail.meetings')
  const tc = useTranslations('Computers')
  const disabled = place.kind === 'gone' || place.blocked !== null
  const title =
    place.kind === 'daemon' ? t('where.daemon') : place.kind === 'computer' ? place.computer.name : t('where.gone')
  const meta =
    place.kind === 'daemon' ? (
      t(place.blocked === 'cloud' ? 'where.daemonCloud' : place.blocked ? 'where.daemonMissing' : 'where.daemonReady')
    ) : place.kind === 'gone' ? (
      place.computerId
    ) : place.blocked ? (
      t(
        place.blocked === 'not-linux'
          ? 'where.notLinux'
          : place.blocked === 'view-only'
            ? 'where.viewOnly'
            : 'where.updateComputer'
      )
    ) : (
      <span style={{ color: computerStatusTone(place.computer.status).text }}>
        {tc(`status.${place.computer.status}`)}
      </span>
    )
  return (
    <RadioItem
      value={place.key}
      disabled={disabled}
      data-meeting-place={place.key}
      className={
        disabled
          ? on
            ? 'ptile text-left on cursor-default items-start'
            : 'ptile text-left cursor-default items-start opacity-60'
          : on
            ? 'ptile text-left on items-start'
            : 'ptile text-left items-start'
      }
      onClick={() => onPick(place.key)}
    >
      <span className="flex h-[30px] w-[30px] flex-none items-center justify-center rounded-[7px] border border-(--border-default) bg-(--surface-card)">
        <Icon
          name={place.kind === 'daemon' ? 'server' : 'monitor'}
          size={16}
          color={on ? 'var(--brand)' : 'var(--text-tertiary)'}
        />
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate font-sans text-[13px] font-semibold leading-normal">{title}</div>
        <div className="mt-[2px] font-sans text-[11.5px] font-normal leading-[1.4] text-(--text-tertiary)">{meta}</div>
      </div>
      <span
        className={
          on
            ? 'mt-[3px] h-[14px] w-[14px] flex-none rounded-full border-4 border-(--brand) bg-(--surface-card)'
            : 'mt-[3px] h-[14px] w-[14px] flex-none rounded-full border-[1.5px] border-(--border-strong) bg-(--surface-card)'
        }
      />
    </RadioItem>
  )
}
