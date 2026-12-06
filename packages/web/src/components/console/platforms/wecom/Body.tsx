// No 'use client' here: rendered only inside ModalProvider's tree (the client boundary).

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { PlatformMark } from '@/components/marks'
import { ApiError } from '@/lib/api'
import { agentLabel, type Agent } from '@/lib/data'
import type { WizardHost } from '../contract'
import { usePublishedFooter } from '../publish'
import { TokenGuidePane } from '../wizard-chrome'
import { useWeComScan, WeComScanView } from './scan'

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
  const nameTrim = name.trim()
  // A scanned bot always gets a name, so the rename hint has one to show.
  const scanName = (nameTrim || agentLabel(agent)).slice(0, NAME_MAX)
  const nameRef = useRef(scanName)
  nameRef.current = scanName
  const botIdTrim = botId.trim()
  const botIdOk = BOT_ID.test(botIdTrim)
  const valid = botIdOk && !!secret.trim()
  const { invalidate } = host
  const scan = useWeComScan({
    agentId: agent.id,
    enabled: host.mode === 'create' && pane === 'scan',
    name: () => nameRef.current,
    onCompleted: () => invalidate()
  })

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
      await host.createIntegration({
        platform: 'wecom',
        agentId: agent.id,
        wecom: { botId: botIdTrim, secret: secret.trim(), ...(nameTrim ? { name: nameTrim } : {}) }
      })
      host.close()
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
    pane === 'manual'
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
    </div>
  )
}
