// No 'use client' here: rendered only inside ModalProvider's tree (the client boundary).

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { PlatformMark } from '@/components/marks'
import { ApiError } from '@/lib/api'
import { agentLabel, type Agent } from '@/lib/data'
import { useOrgs } from '@/lib/org-context'
import type { WizardHost } from '../contract'
import { usePublishedFooter } from '../publish'
import { TokenGuidePane } from '../wizard-chrome'
import { useWeComScan, WeComScanView } from './scan'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { AdvancedDisclosure, AdvancedHeading, type AdvancedValues } from './advanced'
import { saveWeComApp, saveWeComArchive } from './api'

// The Control Plane's own BotID rule, so a malformed paste is marked before the round trip.
const BOT_ID = /^\S{1,128}$/

// The Control Plane's bound on a bot's display name.
const NAME_MAX = 64

// The smart bot creation page in the WeCom admin console, where an organization admin creates the bot.
const WECOM_SMART_BOT_CREATE_URL = 'https://work.weixin.qq.com/wework_admin/frame#/aiHelper/create'

// The create route's own duplicate fence answers a racing install with a 409 that carries only this message.
const ALREADY_INSTALLED_MESSAGE = 'This WeCom bot is already installed. Reuse the existing bot.'

type ErrorKey = 'invalidCredentials' | 'longConnectionDisabled' | 'checkUnavailable' | 'alreadyInstalled'

/** The localized sentence for a refusal the Console can explain better than the Control Plane's English. */
function errorKey(error: unknown): ErrorKey | null {
  if (!(error instanceof ApiError)) return null
  if (error.code === 'WECOM_CREDENTIALS_INVALID') return 'invalidCredentials'
  if (error.code === 'WECOM_LONG_CONNECTION_DISABLED') return 'longConnectionDisabled'
  if (error.code === 'WECOM_CHECK_UNAVAILABLE') return 'checkUnavailable'
  if (error.code === 'WECOM_BOT_ALREADY_INSTALLED') return 'alreadyInstalled'
  if (error.status === 409 && error.message === ALREADY_INSTALLED_MESSAGE) return 'alreadyInstalled'
  return null
}

/** WeCom's create pane: create a smart bot by a WeCom QR scan, or paste an existing bot's BotID and Secret. */
export function WeComWizardBody({ agent, host }: { agent: Agent; host: WizardHost }) {
  const t = useTranslations('Platforms.wecom')
  const [pane, setPane] = useState<'scan' | 'manual'>('scan')
  const [name, setName] = useState(() => agentLabel(agent).slice(0, NAME_MAX))
  const [botId, setBotId] = useState('')
  const [secret, setSecret] = useState('')
  const [saving, setSaving] = useState(false)
  const [scanUnavailable, setScanUnavailable] = useState(false)
  const busy = useRef(false)
  const advanced = useAdvancedFields()
  // A bot whose create succeeded: the footer only closes from here, so a failed follow-up save never creates it twice.
  const [created, setCreated] = useState(false)
  // The archive waits on the owner's confirmation, as its first save in the settings does.
  const [pendingArchive, setPendingArchive] = useState<{
    botId: string
    archive: NonNullable<AdvancedValues['archive']>
  } | null>(null)
  const nameTrim = name.trim()
  // A scanned bot always gets a name, so the rename hint has one to show.
  const scanName = (nameTrim || agentLabel(agent)).slice(0, NAME_MAX)
  const nameRef = useRef(scanName)
  nameRef.current = scanName
  const botIdTrim = botId.trim()
  const botIdOk = BOT_ID.test(botIdTrim)
  const valid = botIdOk && !!secret.trim() && advanced.complete
  const { invalidate } = host
  const scan = useWeComScan({
    agentId: agent.id,
    enabled: host.mode === 'create' && pane === 'scan',
    name: () => nameRef.current,
    onCompleted: (createdBotId) => {
      invalidate()
      setCreated(true)
      void saveFollowUp(createdBotId)
    }
  })

  const reportFailure = (error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error)
    host.setError(t('advanced.createFailed', { error: detail }).replace(/\s+/g, ' '))
  }

  /** Save the app onto the created bot, then ask to confirm the archive; true when nothing is left to do. */
  async function saveFollowUp(createdBotId: string | undefined): Promise<boolean> {
    const values = advanced.values()
    if (!values.archive && !values.app) return true
    try {
      if (!createdBotId) throw new Error('')
      if (values.app) await saveWeComApp(createdBotId, values.app)
    } catch (error) {
      reportFailure(error)
      return false
    }
    if (!values.archive) return true
    setPendingArchive({ botId: createdBotId, archive: values.archive })
    return false
  }

  async function confirmArchive() {
    if (!pendingArchive) return
    const { botId: target, archive } = pendingArchive
    setPendingArchive(null)
    try {
      await saveWeComArchive(target, archive)
      host.close()
    } catch (error) {
      reportFailure(error)
    }
  }

  function declineArchive() {
    setPendingArchive(null)
    host.setError(t('advanced.archiveDeclined'))
  }

  // A scan that cannot start opens the paste pane instead of a dead end.
  useEffect(() => {
    if (!scan.startFailed) return
    setScanUnavailable(true)
    setPane('manual')
  }, [scan.startFailed])

  function showScan() {
    setScanUnavailable(false)
    setPane('scan')
    if (scan.startFailed) void scan.start()
  }

  async function submit() {
    if (!valid || busy.current) return
    busy.current = true
    setSaving(true)
    host.setError(null)
    try {
      const integration = await host.createIntegration({
        platform: 'wecom',
        agentId: agent.id,
        wecom: { botId: botIdTrim, secret: secret.trim(), ...(nameTrim ? { name: nameTrim } : {}) }
      })
      setCreated(true)
      if (await saveFollowUp(integration?.botId)) host.close()
      else setSaving(false)
    } catch (error) {
      const key = errorKey(error)
      host.setError(key ? t(`errors.${key}`) : error instanceof Error ? error.message : String(error))
      busy.current = false
      setSaving(false)
    }
  }

  function showManual(prefillBotId?: string) {
    host.setError(null)
    if (prefillBotId) setBotId(prefillBotId)
    setPane('manual')
  }

  // The scan installs inside its own claim: no primary while it runs, then a Done with no Cancel once connected.
  usePublishedFooter(
    host,
    created
      ? { label: t('scan.done'), enabled: true, onSubmit: () => host.close(), done: true }
      : pane === 'manual'
        ? { label: saving ? t('checking') : t('connect'), enabled: valid && !saving, onSubmit: () => void submit() }
        : scan.phase === 'completed'
          ? { label: t('scan.done'), enabled: true, onSubmit: () => host.close(), done: true }
          : { label: t('scan.done'), enabled: false, onSubmit: () => {}, hidden: true }
  )
  if (host.mode !== 'create') return null

  // The name can change until the bot is connected, and is fixed after.
  const nameField = (
    <label className="fld mb-3">
      <span className="fldlbl">{t('scan.name')}</span>
      <input
        className="inp"
        value={name}
        maxLength={NAME_MAX}
        placeholder={t('scan.namePlaceholder')}
        disabled={scan.phase === 'completed'}
        onChange={(event) => setName(event.target.value)}
      />
    </label>
  )
  const advancedFields = advanced.owner ? (
    <>
      <AdvancedFields fields={advanced} disabled={created || saving || scan.phase === 'completed'} />
      {pendingArchive && (
        <ConfirmationDialog
          title={t('archive.confirm.title')}
          confirmLabel={t('archive.confirm.action')}
          onClose={declineArchive}
          onConfirm={() => void confirmArchive()}
        >
          <p className="m-0">{t('archive.confirm.body')}</p>
        </ConfirmationDialog>
      )}
    </>
  ) : null

  if (pane === 'manual') {
    return (
      <div>
        {scanUnavailable && (
          <p role="status" className="m-0 mb-3 font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
            {t('scan.unavailable')}
          </p>
        )}
        {nameField}
        <TokenGuidePane
          mark={<PlatformMark platform="wecom" />}
          step1={t('step1')}
          linkHref={WECOM_SMART_BOT_CREATE_URL}
          linkLabel={t('openConsole')}
          step2={t('step2')}
          fields={[
            {
              label: 'BotID',
              placeholder: 'BotID',
              value: botId,
              invalid: botIdTrim !== '' && !botIdOk,
              onChange: setBotId
            },
            {
              label: 'Secret',
              placeholder: 'Secret',
              value: secret,
              invalid: false,
              onChange: setSecret,
              secret: true
            }
          ]}
        >
          <button type="button" className="lnk mt-3 text-[12px]" onClick={showScan}>
            {t('scan.backToScan')}
          </button>
        </TokenGuidePane>
        {advancedFields}
      </div>
    )
  }
  return (
    <div>
      {nameField}
      <div className="mb-4 flex flex-col gap-3 rounded-[9px] border border-(--border-subtle) bg-(--surface-app) p-[14px]">
        <div className="flex gap-[10px]">
          <span className="imark h-5 w-5 flex-none border-0 bg-transparent">
            <PlatformMark platform="wecom" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="font-sans text-[12.5px] font-semibold leading-normal text-(--text-secondary)">
              {t('scan.title')}
            </div>
            <p className="m-0 mt-[3px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
              {t('scan.body')}
            </p>
          </div>
        </div>
        <WeComScanView
          scan={scan}
          name={scanName}
          onPasteInstead={() => showManual(scan.unconnectedBotId ?? undefined)}
        />
        {scan.phase !== 'completed' && (
          <button type="button" className="lnk self-start text-[12px]" onClick={() => showManual()}>
            {t('scan.haveBot')}
          </button>
        )}
      </div>
      {advancedFields}
    </div>
  )
}

type AdvancedFieldsState = ReturnType<typeof useAdvancedFields>

/** The create form's optional archive server and app; a half-filled pair holds the create back. */
function useAdvancedFields() {
  const { myRole } = useOrgs()
  const [open, setOpen] = useState(false)
  const [serverUrl, setServerUrl] = useState('')
  const [token, setToken] = useState('')
  const [corpId, setCorpId] = useState('')
  const [appSecret, setAppSecret] = useState('')
  const pair = (a: string, b: string) => (a.trim() && b.trim() ? 'full' : a.trim() || b.trim() ? 'half' : 'empty')
  const archive = pair(serverUrl, token)
  const app = pair(corpId, appSecret)
  // Only owners may set either, so nobody else is offered fields whose save would be refused.
  const owner = myRole === 'owner'
  const values = (): AdvancedValues => ({
    archive: owner && archive === 'full' ? { serverUrl: serverUrl.trim(), token: token.trim() } : null,
    app: owner && app === 'full' ? { corpId: corpId.trim(), secret: appSecret.trim() } : null
  })
  return {
    owner,
    open,
    toggle: () => setOpen((value) => !value),
    complete: !owner || (archive !== 'half' && app !== 'half'),
    archive: { serverUrl, setServerUrl, token, setToken, filled: archive === 'full' },
    app: { corpId, setCorpId, secret: appSecret, setSecret: setAppSecret, filled: app === 'full' },
    values
  }
}

function AdvancedFields({ fields, disabled }: { fields: AdvancedFieldsState; disabled: boolean }) {
  const t = useTranslations('Platforms.wecom')
  const summary = [
    ...(fields.archive.filled ? [t('advanced.summary.archive')] : []),
    ...(fields.app.filled ? [t('advanced.summary.app')] : [])
  ]
  const input = (props: {
    label: string
    value: string
    onChange: (value: string) => void
    secret?: boolean
    placeholder?: string
  }) => (
    <label className="fld min-w-0">
      <span className="fldlbl">{props.label}</span>
      <input
        className="inp mn"
        type={props.secret ? 'password' : 'text'}
        autoComplete={props.secret ? 'new-password' : 'off'}
        autoCapitalize="none"
        spellCheck={false}
        placeholder={props.placeholder}
        value={props.value}
        disabled={disabled}
        onChange={(event) => props.onChange(event.target.value)}
      />
    </label>
  )
  return (
    <div className="mt-4">
      <AdvancedDisclosure open={fields.open} onToggle={fields.toggle} summary={summary}>
        <div className="flex flex-col gap-3 rounded-lg border border-(--border-subtle) bg-(--surface-card) px-3 py-3">
          <AdvancedHeading part="archive" />
          <div className="grid grid-cols-1 gap-[10px] desktop:grid-cols-2">
            {input({
              label: t('archive.address'),
              value: fields.archive.serverUrl,
              onChange: fields.archive.setServerUrl,
              placeholder: 'https://archive.example.test'
            })}
            {input({
              label: t('archive.token'),
              value: fields.archive.token,
              onChange: fields.archive.setToken,
              secret: true
            })}
          </div>
        </div>
        <div className="flex flex-col gap-3 rounded-lg border border-(--border-subtle) bg-(--surface-card) px-3 py-3">
          <AdvancedHeading part="app" />
          <div className="grid grid-cols-1 gap-[10px] desktop:grid-cols-2">
            {input({ label: t('app.corpId'), value: fields.app.corpId, onChange: fields.app.setCorpId })}
            {input({ label: t('app.secret'), value: fields.app.secret, onChange: fields.app.setSecret, secret: true })}
          </div>
        </div>
      </AdvancedDisclosure>
    </div>
  )
}
