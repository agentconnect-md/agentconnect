'use client'

// The composer's microphone: one toggle that dictates into the draft, and the line that says what a recording did (webchat-voice-input.md §1, §6).

import { useEffect, useRef, useState, type RefObject } from 'react'
import { useTranslations } from 'next-intl'
import useSWR from 'swr'
import { Button, Icon } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { usePlayground } from '@/components/console/PlaygroundProvider'
import { fetchProviderKeys } from '@/lib/api'
import { featureFlagEnabled } from '@/lib/feature-flags'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import { useVoiceSnapshot, voiceBar, type VoiceError, type VoiceInput, type VoiceNote } from '@/lib/use-voice-input'
import {
  browserCanRecord,
  insertPhrase,
  markVoiceUnavailable,
  voiceInputAvailable,
  voiceMarkedUnavailable,
  WEBCHAT_VOICE_FEATURE
} from '@/lib/webchat-voice'

const ERROR_KEY = {
  denied: 'errorDenied',
  'no-microphone': 'errorNoMicrophone',
  unavailable: 'errorUnavailable',
  refused: 'errorRefused',
  failed: 'errorFailed',
  limited: 'errorLimited'
} as const satisfies Record<VoiceError, string>
const NOTE_KEY = {
  limit: 'noteLimit',
  behind: 'noteBehind',
  'too-long': 'noteTooLong',
  hidden: 'noteHidden',
  lost: 'noteLost'
} as const satisfies Record<VoiceNote, string>

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [])
  const seconds = Math.max(0, Math.floor((now - since) / 1000))
  return (
    <span className="mono flex-none text-[12px] leading-normal text-(--text-secondary) tabular-nums">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
    </span>
  )
}

// ponytail: a fixed count clipped at the left edge, so no width is measured; 200 bars cover a 1000px row.
const WAVE_BARS = 200
const WAVE_STEP_MS = 60
const WAVE_HEIGHT = 22

/** The microphone's level scrolling leftwards while a recording is open: dots in silence, bars in speech; still once it stops and for a person who asked for less motion. */
export function VoiceWaveform({ voice, className = '' }: { voice: VoiceInput; className?: string }) {
  const { state } = useVoiceSnapshot(voice)
  const row = useRef<HTMLDivElement>(null)
  const bars = useRef<number[]>([])
  useEffect(() => {
    const paint = (): void => {
      const marks = row.current?.children
      if (!marks) return
      for (let i = 0; i < marks.length; i++) {
        const share = bars.current[i] ?? 0
        ;(marks[i] as HTMLElement).style.height = `${Math.max(2, Math.round(share * WAVE_HEIGHT))}px`
      }
    }
    if (state === 'requesting') {
      bars.current = []
      paint()
    }
    if (state !== 'recording' || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    const timer = window.setInterval(() => {
      // The newest bar is the last child, so a short history sits at the right edge.
      bars.current = [...Array<number>(WAVE_BARS).fill(0), ...bars.current, voiceBar(voice.level())].slice(-WAVE_BARS)
      paint()
    }, WAVE_STEP_MS)
    return () => window.clearInterval(timer)
  }, [state, voice])
  if (state !== 'requesting' && state !== 'recording' && state !== 'finishing') return null
  return (
    <div
      ref={row}
      aria-hidden="true"
      data-voice-wave={state}
      className={`flex h-[30px] min-w-0 items-center justify-end gap-[3px] overflow-hidden ${state === 'recording' ? 'text-(--text-secondary)' : 'text-(--text-tertiary)'} ${className}`}
    >
      {Array.from({ length: WAVE_BARS }, (_, i) => (
        <span key={i} className="h-[2px] w-[2px] flex-none rounded-full bg-current" />
      ))}
    </div>
  )
}

export function VoiceInputButton({
  voice,
  sessionId,
  daemonFeatures,
  scope,
  textareaRef,
  setDraft,
  disabled = false
}: {
  voice: VoiceInput
  /** The session whose open webchat socket carries the clips. */
  sessionId: string
  /** What the daemon that owns the page's agent registered, or undefined before it is known. */
  daemonFeatures: readonly string[] | undefined
  /** The draft dictated into; when it changes, a recording and anything held for Retry go with the old one. */
  scope: string
  textareaRef: RefObject<HTMLTextAreaElement | null>
  setDraft: (text: string) => void
  disabled?: boolean
}) {
  const t = useTranslations('Sessions.voice')
  const snapshot = useVoiceSnapshot(voice)
  const { getPgRelayFeatures, pgTranscribe } = usePlayground()
  const { activeOrg } = useOrgs()
  // The relay is asked only where the deployment offers voice input and the daemon already serves it.
  const offered = featureFlagEnabled('voice-input')
  const served = offered && daemonFeatures?.includes(WEBCHAT_VOICE_FEATURE) === true
  const relayFeatures = served ? getPgRelayFeatures(sessionId) : undefined
  // Read after mount: the server render has no microphone to ask about.
  const [canRecord, setCanRecord] = useState(false)
  useEffect(() => setCanRecord(browserCanRecord(globalThis)), [])
  const [refused, setRefused] = useState<string | null>(null)
  const capable = canRecord && served && relayFeatures?.includes(WEBCHAT_VOICE_FEATURE) === true
  // The read the agent's Meetings card makes, asked only where the daemon and the relay already serve voice input.
  const { data: providerKeys } = useSWR(capable ? consoleKeys.providerKeys(activeOrg?.id) : null, ([, id]) =>
    fetchProviderKeys(id)
  )
  const available =
    offered &&
    voiceInputAvailable({
      daemonFeatures,
      relayFeatures,
      canRecord,
      providerKeys,
      markedUnavailable: refused === sessionId || voiceMarkedUnavailable(sessionId)
    })

  useEffect(() => {
    voice.bind({
      transcribe: (clip) => pgTranscribe(sessionId, clip),
      insert: (text) => {
        const box = textareaRef.current
        const value = box?.value ?? ''
        const next = insertPhrase(value, box?.selectionStart ?? value.length, box?.selectionEnd ?? value.length, text)
        setDraft(next.value)
        // After the draft has rendered, or the browser puts the caret at the end of the new value.
        requestAnimationFrame(() => box?.setSelectionRange(next.caret, next.caret))
      },
      onUnavailable: () => {
        markVoiceUnavailable(sessionId)
        setRefused(sessionId)
      }
    })
  })
  useEffect(() => () => voice.reset(), [voice, scope])

  const open = snapshot.state === 'requesting' || snapshot.state === 'recording' || snapshot.state === 'finishing'
  useEffect(() => {
    if (!open) return
    // After the pickers and dialogs, which take their own Escape and mark it handled.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented) voice.cancel()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, voice])

  if (!available) return null
  const recording = snapshot.state === 'recording'
  return (
    <span className="flex flex-none items-center gap-[6px]">
      {/* Held for Retry is not on its way: the mark shows only while phrases are being transcribed. */}
      {snapshot.pending > 0 && snapshot.state !== 'error' && (
        <span className="flex size-[18px] flex-none items-center justify-center" title={t('transcribing')}>
          <Spinner size={12} />
        </span>
      )}
      {recording && snapshot.startedAt !== undefined && <Elapsed since={snapshot.startedAt} />}
      <button
        type="button"
        data-voice-input={snapshot.state}
        aria-label={t('name')}
        aria-pressed={recording}
        title={recording ? t('stop') : t('name')}
        disabled={disabled || snapshot.state === 'requesting' || snapshot.state === 'finishing'}
        className={`inline-flex size-[30px] flex-none cursor-pointer items-center justify-center rounded-sm border-0 text-(--text-tertiary) transition-colors hover:enabled:text-(--text-secondary) focus-visible:shadow-(--focus-ring) focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:size-10 ${recording ? 'bg-(--surface-active)' : 'bg-transparent hover:enabled:bg-(--surface-hover)'}`}
        onClick={() => {
          if (!recording) return voice.start()
          voice.stop()
          textareaRef.current?.focus()
        }}
      >
        {recording ? <span className="size-[10px] rounded-[2px] bg-(--text-primary)" /> : <Icon name="mic" size={15} />}
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {recording ? t('recording') : snapshot.state === 'finishing' ? t('finishing') : ''}
      </span>
    </span>
  )
}

/** The composer's inline line for the notice before a first recording, a failure with its Retry, and why a recording ended by itself. */
export function VoiceInputMessage({ voice }: { voice: VoiceInput }) {
  const t = useTranslations('Sessions.voice')
  const snapshot = useVoiceSnapshot(voice)
  const text = snapshot.confirming
    ? t('notice')
    : snapshot.error
      ? t(ERROR_KEY[snapshot.error])
      : snapshot.note
        ? t(NOTE_KEY[snapshot.note])
        : ''
  return (
    <div
      data-voice-message=""
      className={`flex flex-wrap items-center gap-x-2 gap-y-1 px-4 font-sans text-[12px] font-normal leading-normal ${text ? 'pb-[6px]' : ''}`}
    >
      {/* Always mounted, so a message that appears is announced. */}
      <span
        role="status"
        aria-live="polite"
        className={snapshot.error && !snapshot.confirming ? 'text-(--status-error)' : 'text-(--text-secondary)'}
      >
        {text}
      </span>
      {snapshot.confirming ? (
        <>
          <Button size="xs" onClick={() => voice.confirm()}>
            {t('noticeStart')}
          </Button>
          <Button size="xs" variant="ghost" onClick={() => voice.dismiss()}>
            {t('noticeCancel')}
          </Button>
        </>
      ) : snapshot.retry ? (
        <Button size="xs" variant="secondary" onClick={() => voice.retry()}>
          {t('retry')}
        </Button>
      ) : null}
    </div>
  )
}
