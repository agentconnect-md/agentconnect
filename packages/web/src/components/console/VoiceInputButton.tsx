'use client'

// The composer's microphone: one toggle that dictates into the draft, and the capsule above the composer that shows a recording and says what it did (webchat-voice-input.md §1, §6).

import { useEffect, useRef, useState, type RefObject } from 'react'
import { useTranslations } from 'next-intl'
import useSWR from 'swr'
import { Button, Icon } from '@/components/ui'
import { usePlayground } from '@/components/console/PlaygroundProvider'
import { fetchProviderKeys } from '@/lib/api'
import { featureFlagEnabled } from '@/lib/feature-flags'
import { isImeKey } from '@/lib/ime'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import {
  capturingVoice,
  useVoiceSnapshot,
  voiceBar,
  type VoiceError,
  type VoiceInput,
  type VoiceNote
} from '@/lib/use-voice-input'
import {
  browserCanRecord,
  insertPhrase,
  markVoiceUnavailable,
  voiceInputAvailable,
  voiceInputOff,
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
const PRESUMED_RELAY = [WEBCHAT_VOICE_FEATURE] as const
const NOTE_KEY = {
  limit: 'noteLimit',
  behind: 'noteBehind',
  'too-long': 'noteTooLong',
  hidden: 'noteHidden',
  lost: 'noteLost'
} as const satisfies Record<VoiceNote, string>

/** The time since a recording began; it stops where it was once the recorder no longer says when that was. */
function Elapsed({ since }: { since: number | undefined }) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    if (since === undefined) return
    const tick = (): void => setSeconds(Math.max(0, Math.floor((Date.now() - since) / 1000)))
    tick()
    const timer = window.setInterval(tick, 500)
    return () => window.clearInterval(timer)
  }, [since])
  return (
    <span aria-hidden="true" className="mono flex-none text-[12px] leading-normal text-(--text-secondary) tabular-nums">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
    </span>
  )
}

const WAVE_BARS = 30
const CAPSULE_BUTTON =
  'inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-full border-0 bg-(--surface-active) text-(--text-primary) transition-colors hover:bg-(--surface-hover) focus-visible:shadow-(--focus-ring) focus-visible:outline-none pointer-coarse:size-7'
const WAVE_STEP_MS = 60
const WAVE_HEIGHT = 16

/** A capsule in a row of its own above the composer's box while a recording is open: the level scrolling leftwards in the brand color, the elapsed time, and Stop, or a way to discard once it has stopped. */
export function VoiceWaveform({
  voice,
  textareaRef
}: {
  voice: VoiceInput
  textareaRef: RefObject<HTMLTextAreaElement | null>
}) {
  const t = useTranslations('Sessions.voice')
  const { state, startedAt } = useVoiceSnapshot(voice)
  const row = useRef<HTMLSpanElement>(null)
  const bars = useRef<number[]>([])
  useEffect(() => {
    const paint = (): void => {
      const marks = row.current?.children
      if (!marks) return
      for (let i = 0; i < marks.length; i++) {
        const mark = marks[i] as HTMLElement
        const share = bars.current[i] ?? 0
        mark.style.height = `${Math.max(2, Math.round(share * WAVE_HEIGHT))}px`
        // Speech takes the brand color only while the recording runs; what is left once it stops is gray.
        mark.toggleAttribute('data-on', share > 0 && state === 'recording')
      }
    }
    if (state === 'requesting') bars.current = []
    paint()
    if (state !== 'recording' || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    const timer = window.setInterval(() => {
      // The newest bar is the last child, so a short history sits at the right edge.
      bars.current = [...Array<number>(WAVE_BARS).fill(0), ...bars.current, voiceBar(voice.level())].slice(-WAVE_BARS)
      paint()
    }, WAVE_STEP_MS)
    return () => window.clearInterval(timer)
  }, [state, voice])
  if (state !== 'requesting' && state !== 'recording' && state !== 'finishing') return null
  const recording = state === 'recording'
  return (
    <div
      data-voice-wave={state}
      data-voice-capsule=""
      className={`pointer-events-auto flex h-7 w-max flex-none items-center gap-2 rounded-full border border-(--border-default) bg-(--surface-card) pl-3 shadow-(--shadow-sm) pointer-coarse:h-9 ${state === 'requesting' ? 'pr-3' : 'pr-1'}`}
    >
      <span
        aria-hidden="true"
        className={`size-[6px] flex-none rounded-full ${recording ? 'bg-(--brand) motion-safe:animate-pulse' : 'bg-(--text-tertiary)'}`}
      />
      <span
        ref={row}
        aria-hidden="true"
        data-voice-bars=""
        className="flex h-4 flex-none items-center gap-[2px] [mask-image:linear-gradient(90deg,transparent,#000_45%)]"
      >
        {Array.from({ length: WAVE_BARS }, (_, i) => (
          <span
            key={i}
            className="h-[2px] w-[2px] flex-none rounded-full bg-(--text-tertiary) data-[on]:bg-(--brand)"
          />
        ))}
      </span>
      {state !== 'requesting' && <Elapsed since={startedAt} />}
      {recording && (
        <button
          type="button"
          data-voice-stop=""
          aria-label={t('stop')}
          title={t('stop')}
          className={CAPSULE_BUTTON}
          onClick={() => {
            voice.stop()
            textareaRef.current?.focus()
          }}
        >
          <span className="size-2 rounded-[2px] bg-(--text-primary)" />
        </button>
      )}
      {state === 'finishing' && (
        <button
          type="button"
          data-voice-discard=""
          aria-label={t('discard')}
          title={t('discard')}
          className={CAPSULE_BUTTON}
          onClick={() => {
            voice.cancel()
            textareaRef.current?.focus()
          }}
        >
          <Icon name="x" size={12} />
        </button>
      )}
    </div>
  )
}

export function VoiceInputButton({
  voice,
  sessionId,
  openSession,
  daemonFeatures,
  scope,
  textareaRef,
  setDraft,
  disabled = false,
  unreachable = false
}: {
  voice: VoiceInput
  /** The session whose open webchat socket carries the clips; none yet in a composer that opens its conversation on send. */
  sessionId: string | undefined
  /** Such a composer's way to open that conversation early: asked for when the first clip is cut, and again for each clip until it yields an id. */
  openSession?: () => Promise<string | undefined>
  /** What the daemon that owns the page's agent registered, or undefined before it is known. */
  daemonFeatures: readonly string[] | undefined
  /** The draft dictated into; when it changes, a recording and anything held for Retry go with the old one. */
  scope: string
  textareaRef: RefObject<HTMLTextAreaElement | null>
  setDraft: (text: string) => void
  disabled?: boolean
  /** The composer cannot be reached, by the pane's viewer, a drawer over the page or a conversation that can no longer be continued; the toggle is not disabled by it. */
  unreachable?: boolean
}) {
  const t = useTranslations('Sessions.voice')
  const snapshot = useVoiceSnapshot(voice)
  const { getPgRelayFeatures, pgTranscribe } = usePlayground()
  const { activeOrg } = useOrgs()
  // The relay is asked only where the deployment offers voice input and the daemon already serves it.
  const offered = featureFlagEnabled('voice-input')
  const served = offered && daemonFeatures?.includes(WEBCHAT_VOICE_FEATURE) === true
  // Before its conversation is open such a composer cannot ask the relay, which then answers the first clip itself.
  const known = served && sessionId ? getPgRelayFeatures(sessionId) : undefined
  const relayFeatures = known ?? (served && openSession ? PRESUMED_RELAY : undefined)
  // Read after mount: the server render has no microphone to ask about.
  const [canRecord, setCanRecord] = useState(false)
  useEffect(() => setCanRecord(browserCanRecord(globalThis)), [])
  const [refused, setRefused] = useState<string | null>(null)
  const capable = canRecord && served && relayFeatures?.includes(WEBCHAT_VOICE_FEATURE) === true
  // Whether the organization has an OpenAI key, asked only where the daemon and the relay already serve voice input.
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
      organizationOff: voiceInputOff(activeOrg),
      markedUnavailable: sessionId !== undefined && (refused === sessionId || voiceMarkedUnavailable(sessionId))
    })

  // The last insert until the page has put the caret after it: a background page runs no animation frame, and the next phrase must still follow this one.
  const placing = useRef<{ before: string; value: string; caret: number } | null>(null)
  useEffect(() => {
    voice.bind({
      transcribe: async (clip, signal) => {
        const id = sessionId ?? (await openSession?.())
        return id ? pgTranscribe(id, clip, signal) : { ok: false, reason: 'failed' }
      },
      insert: (text) => {
        const box = textareaRef.current
        const shown = box?.value ?? ''
        const last = placing.current
        // Trusted only while the box still shows that insert or the text before it; anything else is the user's edit.
        const held = last && (shown === last.value || shown === last.before) ? last : null
        const value = held?.value ?? shown
        const start = held?.caret ?? box?.selectionStart ?? value.length
        const end = held?.caret ?? box?.selectionEnd ?? value.length
        const next = insertPhrase(value, start, end, text)
        setDraft(next.value)
        const placed = { before: shown, value: next.value, caret: next.caret }
        placing.current = placed
        // After the draft has rendered, or the browser puts the caret at the end of the new value.
        requestAnimationFrame(() => {
          if (placing.current !== placed) return
          placing.current = null
          box?.setSelectionRange(next.caret, next.caret)
        })
      },
      onUnavailable: () => {
        if (!sessionId) return
        markVoiceUnavailable(sessionId)
        setRefused(sessionId)
      }
    })
  })
  useEffect(() => () => voice.reset(), [voice, scope])

  const open = snapshot.state === 'requesting' || snapshot.state === 'recording' || snapshot.state === 'finishing'
  useEffect(() => {
    if (!open) return
    // After the pickers and dialogs, which take their own Escape and mark it handled; an input method's Escape closes its candidates and is not ours.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeKey(event)) return
      // Another composer's recording holds the microphone: the key is its, and this one's last phrases go on arriving.
      const capturing = capturingVoice()
      if (capturing && capturing !== voice) return
      // Marked handled in turn, so a drawer around the composer does not close on the same press.
      event.preventDefault()
      voice.cancel()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, voice])

  const capturing = snapshot.state === 'requesting' || snapshot.state === 'recording'
  // A composer that turns unusable under a recording ends it as Stop does; this runs on that turn, not when a recording starts.
  useEffect(() => {
    const { state } = voice.getSnapshot()
    if ((disabled || unreachable) && (state === 'requesting' || state === 'recording')) voice.stop()
  }, [disabled, unreachable, voice])
  useEffect(() => {
    if (!capturing) return
    const box = textareaRef.current
    if (!box || typeof ResizeObserver === 'undefined') return
    // A composer the page stopped drawing, behind the file viewer or another dock tab, loses its boxes; its capsule and Stop went with it.
    let drawn = box.getClientRects().length > 0
    const watch = new ResizeObserver(() => {
      const now = box.getClientRects().length > 0
      if (drawn && !now) voice.stop()
      drawn = now
    })
    watch.observe(box)
    return () => watch.disconnect()
  }, [capturing, voice, textareaRef])

  if (!available) return null
  const recording = snapshot.state === 'recording'
  return (
    <span className="flex flex-none items-center gap-[6px]">
      <button
        type="button"
        data-voice-input={snapshot.state}
        aria-label={t('name')}
        aria-pressed={recording}
        title={recording ? t('stop') : t('name')}
        disabled={disabled || snapshot.state === 'requesting' || snapshot.state === 'finishing'}
        className={`inline-flex size-[30px] flex-none cursor-pointer items-center justify-center rounded-sm border-0 transition-colors focus-visible:shadow-(--focus-ring) focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:size-10 ${recording ? 'bg-(--brand-soft) text-(--brand-soft-text)' : 'bg-transparent text-(--text-tertiary) hover:enabled:bg-(--surface-hover) hover:enabled:text-(--text-secondary)'}`}
        onClick={() => {
          if (!recording) return voice.start()
          voice.stop()
          textareaRef.current?.focus()
        }}
      >
        <Icon name="mic" size={15} />
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {recording ? t('recording') : snapshot.state === 'finishing' ? t('finishing') : ''}
      </span>
    </span>
  )
}

const NOTE_MS = 8000

/** The waveform's capsule between recordings: the notice before a first one, a failure with its Retry, and why a recording ended by itself. */
export function VoiceInputMessage({
  voice,
  textareaRef
}: {
  voice: VoiceInput
  textareaRef: RefObject<HTMLTextAreaElement | null>
}) {
  const t = useTranslations('Sessions.voice')
  // The capsule leaves with the press that answers it; focus goes to the draft and not to the page.
  const answer = (act: () => void) => () => {
    act()
    textareaRef.current?.focus()
  }
  const snapshot = useVoiceSnapshot(voice)
  const open = snapshot.state === 'requesting' || snapshot.state === 'recording' || snapshot.state === 'finishing'
  // A note is read once: it leaves after a while, or as soon as the user types anywhere.
  const [read, setRead] = useState<VoiceNote>()
  const note = snapshot.note
  useEffect(() => {
    if (!note || open) return
    const leave = (): void => setRead(note)
    const timer = window.setTimeout(leave, NOTE_MS)
    document.addEventListener('input', leave)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('input', leave)
      // A recording that ends the same way later says so again.
      setRead(undefined)
    }
  }, [note, open])
  const failed = snapshot.error !== undefined && !snapshot.confirming
  const text = snapshot.confirming
    ? t('notice')
    : snapshot.error
      ? t(ERROR_KEY[snapshot.error])
      : note && note !== read
        ? t(NOTE_KEY[note])
        : ''
  return (
    <div data-voice-message="" className="contents">
      {/* Always mounted, so a message that appears is announced. */}
      <span role="status" aria-live="polite" className="sr-only">
        {open ? '' : text}
      </span>
      {text && !open ? (
        <div
          data-voice-capsule=""
          // The notice is a sentence too long for one line, so it is a card with its buttons on a row of their own; the rest is a capsule.
          className={`pointer-events-auto flex max-w-full border border-(--border-default) bg-(--surface-card) px-3 font-sans text-[12px] font-normal leading-normal shadow-(--shadow-sm) ${snapshot.confirming ? 'w-[360px] flex-col gap-2 rounded-lg py-[10px]' : 'min-h-7 w-max flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-[14px] py-[5px]'}`}
        >
          {snapshot.confirming ? null : (
            <span
              className={`size-[6px] flex-none rounded-full ${failed ? 'bg-(--status-error)' : 'bg-(--text-tertiary)'}`}
            />
          )}
          <span aria-hidden="true" className={failed ? 'text-(--status-error)' : 'text-(--text-secondary)'}>
            {text}
          </span>
          {snapshot.confirming ? (
            <span className="flex justify-end gap-1">
              <Button size="xs" variant="ghost" onClick={answer(() => voice.dismiss())}>
                {t('noticeCancel')}
              </Button>
              <Button size="xs" onClick={answer(() => voice.confirm())}>
                {t('noticeStart')}
              </Button>
            </span>
          ) : snapshot.retry ? (
            <Button size="xs" variant="secondary" onClick={answer(() => voice.retry())}>
              {t('retry')}
            </Button>
          ) : null}
          {failed ? (
            <button
              type="button"
              data-voice-dismiss=""
              aria-label={t('dismiss')}
              title={t('dismiss')}
              className={CAPSULE_BUTTON}
              onClick={answer(() => voice.withdraw())}
            >
              <Icon name="x" size={12} />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** Both capsules on a layer over the transcript's foot, so nothing moves when one comes or goes; `className` places the layer. */
export function VoiceFloat({
  voice,
  textareaRef,
  className
}: {
  voice: VoiceInput
  textareaRef: RefObject<HTMLTextAreaElement | null>
  className: string
}) {
  return (
    <div
      data-voice-float=""
      className={`pointer-events-none absolute z-10 flex flex-col items-center gap-1 ${className}`}
    >
      <VoiceInputMessage voice={voice} textareaRef={textareaRef} />
      <VoiceWaveform voice={voice} textareaRef={textareaRef} />
    </div>
  )
}
