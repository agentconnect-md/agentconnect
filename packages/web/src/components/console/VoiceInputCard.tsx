'use client'

// Settings › General: an organization's voice input switch and its budget for an hour (webchat-voice-input.md §5.2).
import { useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button, Toggle } from '@/components/ui'
import { Field } from '@/components/ui/Field'
import { VOICE_ORG_SECONDS_PER_HOUR, VOICE_ORG_SECONDS_PER_HOUR_MAX, voiceBudgetSeconds } from '@/lib/webchat-voice'

const MAX_MINUTES = VOICE_ORG_SECONDS_PER_HOUR_MAX / 60

export function VoiceInputCard({
  orgId,
  secondsPerHour,
  defaultSecondsPerHour,
  isOwner,
  onChange
}: {
  orgId?: string
  /** The organization's own budget: null takes the deployment's, 0 is off. */
  secondsPerHour: number | null
  defaultSecondsPerHour: number
  isOwner: boolean
  onChange: (secondsPerHour: number | null) => Promise<void>
}) {
  const t = useTranslations('Settings.voiceInput')
  const [optimistic, setOptimistic] = useState<boolean | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The minutes as typed while they differ from what is saved; null shows what is saved.
  const [draft, setDraft] = useState<string | null>(null)
  const busy = optimistic !== null || saving
  const locked = !orgId || !isOwner || busy
  const on = optimistic ?? (secondsPerHour ?? defaultSecondsPerHour) > 0
  const saved = secondsPerHour ? String(Math.round(secondsPerHour / 6) / 10) : ''
  const text = draft ?? saved
  const dirty = draft !== null && draft.trim() !== saved
  const next = voiceBudgetSeconds(text, defaultSecondsPerHour)

  const save = async (value: number | null) => {
    setError(null)
    try {
      await onChange(value)
      setDraft(null)
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError))
    }
  }

  // ponytail: off is stored as zero over the limit, so the limit is remembered for this page alone; a column of its own for the switch if a reload must keep it.
  const limitBeforeOff = useRef<number | null>(null)
  const toggle = async (nextOn: boolean) => {
    if (locked) return
    setOptimistic(nextOn)
    // Remembered at every off, a limit cleared back to the default included, so on never restores one the owner discarded.
    if (!nextOn) limitBeforeOff.current = secondsPerHour
    // On goes back to the limit it had; else to the deployment's budget where it has one, and the built-in one where the deployment leaves voice input off.
    const back = limitBeforeOff.current ?? (defaultSecondsPerHour > 0 ? null : VOICE_ORG_SECONDS_PER_HOUR)
    await save(nextOn ? back : 0)
    setOptimistic(null)
  }

  const submit = async () => {
    if (locked || !dirty || next === undefined) return
    setSaving(true)
    await save(next)
    setSaving(false)
  }

  return (
    <div className="card mt-[18px]" id="voice-input">
      <div className="cardhead">
        <span className="cardtitle">{t('title')}</span>
      </div>
      <div className="flex items-center gap-4 px-4 py-[15px]">
        <div className="min-w-0 flex-1">
          <div className="font-sans text-[13px] font-medium leading-normal">{t('label')}</div>
          <div className="mt-[2px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
            {t('help')}
          </div>
        </div>
        <span className="flex-none" title={isOwner ? undefined : t('ownerOnly')}>
          <Toggle checked={on} disabled={locked} ariaLabel={t('label')} onChange={(nextOn) => void toggle(nextOn)} />
        </span>
      </div>
      {on && (
        <form
          className="border-t border-(--border-subtle) px-4 py-[15px]"
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <Field
            label={t('limitLabel')}
            hint={
              defaultSecondsPerHour > 0
                ? t('limitHintDefault', { minutes: Math.round(defaultSecondsPerHour / 60) })
                : t('limitHint')
            }
            error={dirty && next === undefined ? t('limitInvalid', { max: MAX_MINUTES }) : undefined}
          >
            {(control) => (
              <div className="flex items-stretch gap-2">
                <div className={`inp w-[220px] max-desktop:w-auto max-desktop:flex-1 ${locked ? 'opacity-60' : ''}`}>
                  <input
                    {...control}
                    type="text"
                    inputMode="numeric"
                    value={text}
                    disabled={locked}
                    placeholder={defaultSecondsPerHour > 0 ? String(Math.round(defaultSecondsPerHour / 60)) : undefined}
                    onChange={(event) => setDraft(event.target.value)}
                    className="w-full min-w-0 bg-transparent font-sans text-[13px] text-(--text-primary) outline-none"
                  />
                  <span className="ml-auto shrink-0 font-sans text-[12px] text-(--text-tertiary)">
                    {t('limitSuffix')}
                  </span>
                </div>
                {isOwner && (
                  <Button
                    type="submit"
                    variant="secondary"
                    className="h-auto"
                    disabled={locked || !dirty || next === undefined}
                  >
                    {t('save')}
                  </Button>
                )}
              </div>
            )}
          </Field>
        </form>
      )}
      {error && (
        <div
          role="alert"
          className="border-t border-(--border-subtle) px-4 py-3 font-sans text-[12px] font-normal leading-normal text-(--status-error)"
        >
          {error}
        </div>
      )}
    </div>
  )
}
