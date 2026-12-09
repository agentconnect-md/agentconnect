// No 'use client' here: rendered only inside the Settings view's client tree.

import { createContext, useContext, useRef, useState, type ReactNode } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import useSWR from 'swr'
import { ApiError, type BotDto, type NotesQuietMinutes, type NotesSetting } from '@/lib/api'
import { NOTES_QUIET_MINUTES } from '@/lib/notes'
import { MOCK_MODE } from '@/lib/data'
import { useOrgs } from '@/lib/org-context'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { Toggle } from '@/components/ui'
import {
  clearWeComApp,
  clearWeComArchive,
  fetchWeComApp,
  fetchWeComArchive,
  replaceWeComBotSecret,
  saveWeComApp,
  saveWeComArchive,
  weComAppPath,
  weComArchivePath,
  type WeComApp,
  type WeComArchive,
  type WeComArchiveStatus
} from './api'
import type { IntegrationRow } from '@/lib/data'
import type { WebBotSettingsFragments } from '../contract'
import { AdvancedDisclosure, AdvancedHeading } from './advanced'

// Which bot row has its secret form open; one per card.
const SettingsContext = createContext<{ selected: string | null; select(id: string | null): void }>({
  selected: null,
  select: () => {}
})

function CardProvider({ children }: { children: ReactNode }) {
  const [selected, select] = useState<string | null>(null)
  return <SettingsContext.Provider value={{ selected, select }}>{children}</SettingsContext.Provider>
}

function RowActions({ bot, canWrite }: { bot: BotDto; canWrite: boolean }) {
  const t = useTranslations('Platforms.wecom.settings')
  const { select } = useContext(SettingsContext)
  return canWrite ? (
    <button className="dsbtn sm dsbtn-secondary" onClick={() => select(bot.id)}>
      {t('replace')}
    </button>
  ) : null
}

function SecretForm({ bot }: { bot: BotDto }) {
  const t = useTranslations('Platforms.wecom.settings')
  const { select } = useContext(SettingsContext)
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const lock = useRef(false)
  async function submit() {
    if (lock.current || !secret.trim()) return
    lock.current = true
    setBusy(true)
    setMessage('')
    try {
      await replaceWeComBotSecret(bot.id, secret.trim())
      setSecret('')
      setMessage(t('updated'))
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return (
    <form
      className="flex flex-col gap-2 p-4"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <p className="psub">{t('untested')}</p>
      <label className="fld">
        <span className="fldlbl">{t('newSecret')}</span>
        <input
          className="inp mn"
          type="password"
          autoComplete="new-password"
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          disabled={busy}
        />
      </label>
      <div className="flex gap-2">
        <button className="dsbtn sm dsbtn-primary" disabled={busy || !secret.trim()} type="submit">
          {busy ? t('saving') : t('save')}
        </button>
        <button className="dsbtn sm dsbtn-secondary" type="button" onClick={() => select(null)} disabled={busy}>
          {t('close')}
        </button>
      </div>
      {message && (
        <p role="status" className="psub">
          {message}
        </p>
      )}
    </form>
  )
}

function CardNotice({ bot }: { bot: BotDto }) {
  const { selected } = useContext(SettingsContext)
  return selected === bot.id ? <SecretForm key={bot.id} bot={bot} /> : null
}

// The archive server's codes the console names (wecom-conversation-archive.md §5); any other shows as is.
const SERVER_ERRORS = [
  'secret_rejected',
  'ip_not_allowed',
  'key_version_missing',
  'sdk_unavailable',
  'pull_failed'
] as const
const CHECK_FAILURES = ['unreachable', 'unauthorized', 'address_refused', 'invalid_response'] as const
const isServerError = (code: string): code is (typeof SERVER_ERRORS)[number] =>
  (SERVER_ERRORS as readonly string[]).includes(code)
const isCheckFailure = (code: string): code is (typeof CHECK_FAILURES)[number] =>
  (CHECK_FAILURES as readonly string[]).includes(code)
// A save clears the status until the daemon asks the server, which takes seconds; without a serving daemon none comes.
const PENDING_REFRESH_MS = 5000
const PENDING_REFRESH_LIMIT_MS = 120_000

/** A WeCom bot's conversation archive (wecom-conversation-archive.md §3), re-read for a bounded window after a save. */
function useArchive(botId: string) {
  const { activeOrg } = useOrgs()
  const path = !MOCK_MODE && activeOrg ? weComArchivePath(botId, activeOrg.id) : null
  // Each save opens its own window of re-reads, and its render restarts SWR's polling even when the data is unchanged.
  const [saves, setSaves] = useState(0)
  const pending = useRef<{ save: number; since: number } | null>(null)
  const { data, mutate } = useSWR(path, fetchWeComArchive, {
    refreshInterval: (latest) => {
      if (!latest?.tokenSet || latest.status) {
        pending.current = null
        return 0
      }
      if (pending.current?.save !== saves) pending.current = { save: saves, since: Date.now() }
      return Date.now() - pending.current.since < PENDING_REFRESH_LIMIT_MS ? PENDING_REFRESH_MS : 0
    }
  })
  const update = (next: WeComArchive) => {
    setSaves((count) => count + 1)
    return mutate(next, { revalidate: false })
  }
  return { data, update }
}

/** An owner sets the archive; anyone else sees it once set. */
function ArchiveSettings({
  botId,
  isOwner,
  data,
  update
}: {
  botId: string
  isOwner: boolean
  data: WeComArchive
  update: (next: WeComArchive) => Promise<unknown>
}) {
  const t = useTranslations('Platforms.wecom.archive')
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-(--border-subtle) bg-(--surface-card) px-3 py-3">
      <AdvancedHeading part="archive" />
      {isOwner ? (
        <ArchiveForm botId={botId} saved={data} update={update} />
      ) : (
        <Value label={t('address')} mono>
          {data.serverUrl}
        </Value>
      )}
      {data.serverUrl && <ArchiveStatusView status={data.status} />}
    </div>
  )
}

type FieldError = { field: 'address' | 'token'; text: string }

function ArchiveForm({
  botId,
  saved,
  update
}: {
  botId: string
  saved: WeComArchive
  update: (next: WeComArchive) => Promise<unknown>
}) {
  const t = useTranslations('Platforms.wecom.archive')
  const common = useTranslations('Platforms.wecom.settings')
  const [address, setAddress] = useState(saved.serverUrl ?? '')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [fieldError, setFieldError] = useState<FieldError | null>(null)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [removing, setRemoving] = useState(false)
  const lock = useRef(false)
  // Confirmed once per enabling: a retry after a refused save does not ask again.
  const confirmed = useRef(false)

  const addressTrim = address.trim()
  const tokenTrim = token.trim()
  // A stored token goes only to the address it was entered with, so any other address needs it again.
  const tokenStored = saved.tokenSet && addressTrim === saved.serverUrl
  // A save always carries a token: with the stored address there is nothing else to change.
  const canSave = !!addressTrim && !!tokenTrim && !busy

  async function run(action: () => Promise<WeComArchive>, done: string) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setFieldError(null)
    setResult(null)
    try {
      const next = await action()
      await update(next)
      setAddress(next.serverUrl ?? '')
      setResult({ ok: true, text: done })
    } catch (error) {
      const code = error instanceof ApiError ? error.code : undefined
      const text = error instanceof Error ? error.message : String(error)
      if (code === 'WECOM_ARCHIVE_SERVER_URL_INVALID') setFieldError({ field: 'address', text })
      else if (code === 'WECOM_ARCHIVE_TOKEN_REQUIRED') setFieldError({ field: 'token', text: t('tokenRequired') })
      else setResult({ ok: false, text })
    } finally {
      // Write-only: the typed token never outlives its request.
      setToken('')
      setBusy(false)
      lock.current = false
    }
  }

  const save = () => run(() => saveWeComArchive(botId, { serverUrl: addressTrim, token: tokenTrim }), t('saved'))
  // The stored address keeps its token, so the Notes setting saves on its own.
  const notes = saved.serverUrl && saved.notes ? { serverUrl: saved.serverUrl, setting: saved.notes } : null
  const saveNotes = (patch: Partial<NotesSetting>) =>
    notes &&
    run(
      () => saveWeComArchive(botId, { serverUrl: notes.serverUrl, notes: { ...notes.setting, ...patch } }),
      t('saved')
    )

  const submit = () => {
    if (!canSave) return
    // Setting both fields is what lets owners read every archived conversation, so the first save is confirmed.
    if (!saved.tokenSet && !confirmed.current) setConfirming(true)
    else void save()
  }

  return (
    <>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <div className="grid grid-cols-1 gap-[10px] desktop:grid-cols-2">
          <Field label={t('address')} error={fieldError?.field === 'address' ? fieldError.text : null}>
            <input
              className={`inp mn ${fieldError?.field === 'address' ? 'border-(--status-error)' : ''}`}
              type="text"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={1024}
              placeholder="https://archive.example.test"
              value={address}
              aria-invalid={fieldError?.field === 'address' || undefined}
              onChange={(event) => setAddress(event.target.value)}
              disabled={busy}
            />
          </Field>
          <Field label={t('token')} error={fieldError?.field === 'token' ? fieldError.text : null}>
            <input
              className={`inp mn ${fieldError?.field === 'token' ? 'border-(--status-error)' : ''}`}
              type="password"
              autoComplete="new-password"
              maxLength={1024}
              placeholder={tokenStored ? t('tokenStored') : saved.tokenSet ? t('tokenAgain') : undefined}
              value={token}
              aria-invalid={fieldError?.field === 'token' || undefined}
              onChange={(event) => setToken(event.target.value)}
              disabled={busy}
            />
          </Field>
        </div>
        {notes && (
          <div className="flex flex-col rounded-md border border-(--border-subtle)" data-archive-notes>
            <div className="flex items-center justify-between gap-4 px-3 py-2">
              <span className="font-sans text-[12.5px] font-semibold leading-normal text-(--text-primary)">
                {t('notes.title')}
              </span>
              <Toggle
                checked={notes.setting.enabled}
                disabled={busy}
                ariaLabel={t('notes.title')}
                onChange={(enabled) => void saveNotes({ enabled })}
              />
            </div>
            {notes.setting.enabled && (
              <div className="flex items-center justify-between gap-4 border-t border-(--border-subtle) px-3 py-2">
                <label
                  htmlFor={`wecom-archive-notes-${botId}`}
                  className="font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)"
                >
                  {t('notes.quiet')}
                </label>
                <select
                  id={`wecom-archive-notes-${botId}`}
                  className="inp w-auto"
                  value={notes.setting.quietMinutes}
                  disabled={busy}
                  onChange={(event) =>
                    void saveNotes({ quietMinutes: Number(event.target.value) as NotesQuietMinutes })
                  }
                >
                  {NOTES_QUIET_MINUTES.map((minutes) => (
                    <option key={minutes} value={minutes}>
                      {t(`notes.minutes.${minutes}`)}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <button className="dsbtn sm dsbtn-primary" disabled={!canSave} type="submit">
            {busy ? common('saving') : common('save')}
          </button>
          {saved.tokenSet && (
            <button
              className="dsbtn sm dsbtn-secondary"
              type="button"
              disabled={busy}
              onClick={() => setRemoving(true)}
            >
              {t('remove')}
            </button>
          )}
        </div>
      </form>
      {removing && (
        <ConfirmationDialog
          title={t('removeTitle')}
          confirmLabel={t('remove')}
          destructive
          onConfirm={() => {
            setRemoving(false)
            confirmed.current = false
            void run(() => clearWeComArchive(botId), t('removed'))
          }}
          onClose={() => setRemoving(false)}
        >
          {t('removeBody')}
        </ConfirmationDialog>
      )}
      {result && (
        <p
          role="status"
          className={`m-0 font-sans text-[12px] font-normal leading-[1.5] ${result.ok ? 'text-(--text-secondary)' : 'text-(--status-error)'}`}
        >
          {result.text}
        </p>
      )}
      {confirming && (
        <ConfirmationDialog
          title={t('confirm.title')}
          confirmLabel={t('confirm.action')}
          onClose={() => setConfirming(false)}
          onConfirm={() => {
            confirmed.current = true
            setConfirming(false)
            void save()
          }}
        >
          <p className="m-0">{t('confirm.body')}</p>
        </ConfirmationDialog>
      )}
    </>
  )
}

/** The last status the serving daemon reported for the stored address. */
function ArchiveStatusView({ status }: { status: WeComArchiveStatus | null }) {
  const t = useTranslations('Platforms.wecom.archive.status')
  const format = useFormatter()
  const when = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium', timeStyle: 'short' })
  const failure = status?.failure ?? null
  const failing = status?.state === 'failing'
  const summary = !status
    ? { tone: 'pending', text: t('pending') }
    : failure
      ? { tone: 'error', text: isCheckFailure(failure) ? t(`check.${failure}`) : failure }
      : failing
        ? {
            tone: 'error',
            text:
              status.errorCode && isServerError(status.errorCode)
                ? t(`server.${status.errorCode}`)
                : (status.errorCode ?? t('failing'))
          }
        : { tone: 'ok', text: t('pulling') }
  return (
    <div className="grid grid-cols-1 gap-[10px] desktop:grid-cols-2">
      <Value label={t('label')} title={status ? t('checkedAt', { when: when(status.checkedAt) }) : undefined}>
        <span
          className={
            summary.tone === 'error'
              ? 'text-(--status-error)'
              : summary.tone === 'ok'
                ? 'text-(--status-online)'
                : 'text-(--text-tertiary)'
          }
        >
          {summary.text}
        </span>
      </Value>
      {status && !failure && (
        <Value label={t('lastPulled')}>{status.lastPulledAt ? when(status.lastPulledAt) : t('never')}</Value>
      )}
      {status?.gap && (
        <Value label={t('gap')}>
          <span className="text-(--status-paused)">
            {when(status.gap.from)} – {when(status.gap.to)}
          </span>
        </Value>
      )}
      {status && status.egressAddresses.length > 0 && (
        <Value label={t('egress')} mono>
          {status.egressAddresses.join(', ')}
        </Value>
      )}
    </div>
  )
}

const APP_CODES = ['secret_rejected', 'ip_not_allowed', 'unreachable'] as const
const isAppCode = (code: string): code is (typeof APP_CODES)[number] => (APP_CODES as readonly string[]).includes(code)

/** A WeCom bot's app (wecom-integration.md §6); the Control Plane lets only owners read it. */
function useApp(botId: string, isOwner: boolean) {
  const { activeOrg } = useOrgs()
  const path = !MOCK_MODE && activeOrg && isOwner ? weComAppPath(botId, activeOrg.id) : null
  // A save clears the status until a serving daemon checks it; re-read for a bounded window, as the archive does.
  const since = useRef<number | null>(null)
  const { data, mutate } = useSWR(path, fetchWeComApp, {
    refreshInterval: (latest) => {
      if (!latest?.secretSet || latest.status) {
        since.current = null
        return 0
      }
      since.current ??= Date.now()
      return Date.now() - since.current < PENDING_REFRESH_LIMIT_MS ? PENDING_REFRESH_MS : 0
    }
  })
  const update = (next: WeComApp) => {
    since.current = null
    return mutate(next, { revalidate: false })
  }
  return { data, update }
}

function AppSettings({
  botId,
  data,
  update
}: {
  botId: string
  data: WeComApp
  update: (next: WeComApp) => Promise<unknown>
}) {
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-(--border-subtle) bg-(--surface-card) px-3 py-3">
      <AdvancedHeading part="app" />
      <AppForm botId={botId} saved={data} update={update} />
      {data.secretSet && <AppStatusView status={data.status} />}
    </div>
  )
}

function AppForm({
  botId,
  saved,
  update
}: {
  botId: string
  saved: WeComApp
  update: (next: WeComApp) => Promise<unknown>
}) {
  const t = useTranslations('Platforms.wecom.app')
  const common = useTranslations('Platforms.wecom.settings')
  const [corpId, setCorpId] = useState(saved.corpId ?? '')
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [secretError, setSecretError] = useState<string | null>(null)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [removing, setRemoving] = useState(false)
  const lock = useRef(false)

  const corpIdTrim = corpId.trim()
  const secretTrim = secret.trim()
  // A stored secret goes only with the enterprise id it was entered with.
  const secretStored = saved.secretSet && corpIdTrim === saved.corpId
  // A save always carries a secret: with the stored enterprise id there is nothing else to change.
  const canSave = !!corpIdTrim && !!secretTrim && !busy

  async function run(action: () => Promise<WeComApp>, done: string) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setSecretError(null)
    setResult(null)
    try {
      const next = await action()
      await update(next)
      setCorpId(next.corpId ?? '')
      setResult({ ok: true, text: done })
    } catch (error) {
      const code = error instanceof ApiError ? error.code : undefined
      if (code === 'WECOM_APP_SECRET_REQUIRED') setSecretError(t('secretRequired'))
      else setResult({ ok: false, text: error instanceof Error ? error.message : String(error) })
    } finally {
      // Write-only: the typed secret never outlives its request.
      setSecret('')
      setBusy(false)
      lock.current = false
    }
  }

  return (
    <>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (canSave) void run(() => saveWeComApp(botId, { corpId: corpIdTrim, secret: secretTrim }), t('saved'))
        }}
      >
        <div className="grid grid-cols-1 gap-[10px] desktop:grid-cols-2">
          <Field label={t('corpId')} error={null}>
            <input
              className="inp mn"
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={128}
              value={corpId}
              onChange={(event) => setCorpId(event.target.value)}
              disabled={busy}
            />
          </Field>
          <Field label={t('secret')} error={secretError}>
            <input
              className={`inp mn ${secretError ? 'border-(--status-error)' : ''}`}
              type="password"
              autoComplete="new-password"
              maxLength={512}
              placeholder={secretStored ? t('secretStored') : saved.secretSet ? t('secretAgain') : undefined}
              value={secret}
              aria-invalid={secretError ? true : undefined}
              onChange={(event) => setSecret(event.target.value)}
              disabled={busy}
            />
          </Field>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className="dsbtn sm dsbtn-primary" disabled={!canSave} type="submit">
            {busy ? common('saving') : common('save')}
          </button>
          {saved.secretSet && (
            <button
              className="dsbtn sm dsbtn-secondary"
              type="button"
              disabled={busy}
              onClick={() => setRemoving(true)}
            >
              {t('remove')}
            </button>
          )}
        </div>
      </form>
      {removing && (
        <ConfirmationDialog
          title={t('removeTitle')}
          confirmLabel={t('remove')}
          destructive
          onConfirm={() => {
            setRemoving(false)
            void run(() => clearWeComApp(botId), t('removed'))
          }}
          onClose={() => setRemoving(false)}
        >
          {t('removeBody')}
        </ConfirmationDialog>
      )}
      {result && (
        <p
          role="status"
          className={`m-0 font-sans text-[12px] font-normal leading-[1.5] ${result.ok ? 'text-(--text-secondary)' : 'text-(--status-error)'}`}
        >
          {result.text}
        </p>
      )}
    </>
  )
}

/** The check the bot's serving daemon last reported for the stored credential. */
function AppStatusView({ status }: { status: WeComApp['status'] }) {
  const t = useTranslations('Platforms.wecom.app.status')
  const format = useFormatter()
  const when = status
    ? t('checkedAt', { when: format.dateTime(new Date(status.checkedAt), { dateStyle: 'medium', timeStyle: 'short' }) })
    : undefined
  const code = status?.status
  const [tone, text] = !code
    ? ['text-(--text-tertiary)', t('pending')]
    : code === 'ok'
      ? ['text-(--status-online)', `${t('ok')} · ${when}`]
      : ['text-(--status-error)', isAppCode(code) ? t(`codes.${code}`) : code]
  return (
    <Value label={t('label')} title={when}>
      <span className={tone}>{text}</span>
    </Value>
  )
}

/** A WeCom bot's archive server and app, folded under one Advanced section; shown wherever the bot's settings are. */
export function WeComAdvancedSettings({ botId }: { botId: string }) {
  const t = useTranslations('Platforms.wecom.advanced')
  const { myRole } = useOrgs()
  const isOwner = myRole === 'owner'
  const archive = useArchive(botId)
  const app = useApp(botId, isOwner)
  const [open, setOpen] = useState(false)
  const showArchive = !!archive.data && (isOwner || !!archive.data.serverUrl)
  const showApp = isOwner && !!app.data
  if (!showArchive && !showApp) return null
  const summary = [
    ...(archive.data?.tokenSet ? [t('summary.archive')] : []),
    ...(app.data?.secretSet ? [t('summary.app')] : [])
  ]
  return (
    <AdvancedDisclosure open={open} onToggle={() => setOpen((value) => !value)} summary={summary}>
      {showArchive && <ArchiveSettings botId={botId} isOwner={isOwner} data={archive.data!} update={archive.update} />}
      {showApp && <AppSettings botId={botId} data={app.data!} update={app.update} />}
    </AdvancedDisclosure>
  )
}

function BotRowSettings({ bot }: { bot: BotDto; canWrite: boolean }) {
  return <WeComAdvancedSettings botId={bot.id} />
}

/** The agent page's card for a WeCom bot: the same Advanced section, under the header. */
export function WeComAgentCardSettings({ integration, padX }: { integration: IntegrationRow; padX: number }) {
  if (!integration.botId) return null
  return (
    <div className="pt-3" style={{ paddingInline: padX }}>
      <WeComAdvancedSettings botId={integration.botId} />
    </div>
  )
}

function Field({ label, error, children }: { label: string; error: string | null; children: ReactNode }) {
  return (
    <label className="fld min-w-0">
      <span className="fldlbl">{label}</span>
      {children}
      {error && (
        <span role="alert" className="font-sans text-[11.5px] font-normal leading-[1.5] text-(--status-error)">
          {error}
        </span>
      )}
    </label>
  )
}

function Value({
  label,
  mono,
  title,
  children
}: {
  label: string
  mono?: boolean
  title?: string
  children: ReactNode
}) {
  return (
    <div className="fld min-w-0" title={title}>
      <span className="fldlbl">{label}</span>
      <span
        className={
          mono
            ? 'mono break-all text-[12.5px] text-(--text-primary)'
            : 'font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-primary)'
        }
      >
        {children}
      </span>
    </div>
  )
}

/** Settings → Bots for WeCom: replace a smart bot’s Secret; the bot’s Advanced section in the expanded row. */
export const weComSettingsFragments: WebBotSettingsFragments = {
  botCard: { RowSettings: BotRowSettings },
  lifecycleActions: { CardProvider, RowActions, CardNotice }
}
