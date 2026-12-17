'use client'

// "Trigger when": one control set per question type, so no two surfaces describe a condition differently.

import { useTranslations } from 'next-intl'
import type { ReactNode } from 'react'
import { Icon } from '@/components/ui'
import { ToggleGroup, ToggleItem } from '@/components/ui/ToggleGroup'
import type { DecisionCondition, DecisionQuestion, DecisionValidationIssue } from '@agentconnect.md/protocol/decision'

/** A condition pill's look, on or off; `ChipItem` is the same pill inside a `ToggleGroup`. */
function chipClass(on: boolean, disabled?: boolean) {
  const base =
    'inline-flex items-center gap-[5px] rounded-full border px-[9px] py-1 font-mono text-[11.5px] leading-normal'
  const tone = on
    ? 'border-(--border-strong) bg-(--surface-hover) font-semibold text-(--text-primary)'
    : 'border-(--border-default) bg-transparent font-medium text-(--text-secondary)'
  return `${base} ${tone} ${disabled ? 'cursor-default opacity-60' : 'cursor-pointer'}`
}

/** The pill toggle every condition control uses — an enabled answer, a picked value, a level. */
export function Chip({
  on,
  onClick,
  disabled,
  title,
  children
}: {
  on: boolean
  onClick?: () => void
  disabled?: boolean
  title?: string
  children: ReactNode
}) {
  if (!onClick) return <span className={chipClass(on).replace(' cursor-pointer', '')}>{children}</span>
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      aria-pressed={on}
      onClick={onClick}
      className={chipClass(on, disabled)}
    >
      {on && <Icon name="check" size={12} />}
      {children}
    </button>
  )
}

function ChipItem({ value, on, children }: { value: string; on: boolean; children: ReactNode }) {
  return (
    <ToggleItem value={value} className={chipClass(on)}>
      {on && <Icon name="check" size={12} />}
      {children}
    </ToggleItem>
  )
}

/** The interval as the design prints it: half-open, except that the rubric maximum is included. */
export function intervalText(condition: Extract<DecisionCondition, { type: 'score' }>, levels: number): string {
  const maximum = levels - 1
  return `${condition.min} ≤ score ${condition.max >= maximum ? '≤ ' : '< '}${condition.max}`
}

/** How a condition reads in one line everywhere; without its question, a score condition reads as its bounds. */
export function conditionSummary(
  question: DecisionQuestion | undefined,
  when: DecisionCondition,
  labels: { yes: string; no: string; none: string }
): string {
  if (when.type === 'boolean') {
    if (!when.values.length) return labels.none
    return when.values.map((value) => (value ? labels.yes : labels.no)).join(' or ')
  }
  if (when.type === 'score') {
    if (!question) return `${when.min}–${when.max}`
    return intervalText(when, question.type === 'score' ? question.criteria.length : 2)
  }
  const keys = Object.keys(when.thresholds)
  if (!keys.length) return labels.none
  return keys.map((key) => `${key} ≥ ${Math.round((when.thresholds[key] ?? 0) * 100)}%`).join(', ')
}

export function DecisionConditionFields({
  question,
  value,
  onChange,
  issues
}: {
  question: DecisionQuestion
  value: DecisionCondition
  onChange: (next: DecisionCondition) => void
  /** The condition's own validation issues; the editor renders the first one beneath the controls. */
  issues: DecisionValidationIssue[]
}) {
  const t = useTranslations('Decisions.condition')
  const invalid = issues.length > 0

  if (question.type === 'choice' && value.type === 'choice') {
    const thresholds = value.thresholds
    return (
      <div className="flex flex-col gap-[7px]">
        {Object.entries(question.criteria).map(([key, description]) => {
          const enabled = Object.hasOwn(thresholds, key)
          return (
            <div key={key} className="flex flex-wrap items-center gap-2">
              <Chip
                on={enabled}
                title={description}
                onClick={() => {
                  const next = { ...thresholds }
                  if (enabled) delete next[key]
                  else next[key] = 0.3
                  onChange({ type: 'choice', thresholds: next })
                }}
              >
                {key}
              </Chip>
              {enabled && (
                <>
                  <span className="font-sans text-[11.5px] leading-normal text-(--text-tertiary)">{t('min')}</span>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    step={1}
                    value={Math.round((thresholds[key] ?? 0.3) * 100)}
                    aria-label={t('minimumProbability', { answer: key })}
                    onChange={(event) => {
                      const percent = event.target.value === '' ? 0 : Number(event.target.value)
                      const bounded = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0
                      onChange({ type: 'choice', thresholds: { ...thresholds, [key]: bounded / 100 } })
                    }}
                    className="inp mn h-7 w-[66px] min-h-0 text-center"
                  />
                  <span className="font-mono text-[11.5px] leading-normal text-(--text-tertiary)">%</span>
                </>
              )}
            </div>
          )
        })}
        {/* A key the question no longer has stays visible, so a repair can remove it instead of being stuck invalid. */}
        {Object.keys(thresholds)
          .filter((key) => !Object.hasOwn(question.criteria, key))
          .map((key) => (
            <div key={key} className="flex flex-wrap items-center gap-2">
              <Chip
                on
                title={t('removedChoice')}
                onClick={() => {
                  const next = { ...thresholds }
                  delete next[key]
                  onChange({ type: 'choice', thresholds: next })
                }}
              >
                <s>{key}</s>
              </Chip>
              <span className="font-sans text-[11.5px] leading-normal text-(--text-tertiary)">
                {t('removedChoice')}
              </span>
            </div>
          ))}
        <span className="font-sans text-[11px] leading-[1.5] text-(--text-tertiary)">{t('choiceHelp')}</span>
        {invalid && <ConditionIssue issue={issues[0]!} />}
      </div>
    )
  }

  if (question.type === 'boolean' && value.type === 'boolean') {
    return (
      <div className="flex flex-col gap-[7px]">
        <ToggleGroup
          type="multiple"
          aria-label={t('triggeringAnswers')}
          value={value.values.map(String)}
          onValueChange={(next) =>
            onChange({ type: 'boolean', values: [false, true].filter((answer) => next.includes(String(answer))) })
          }
          className="flex flex-wrap gap-[6px]"
        >
          {([true, false] as const).map((answer) => (
            <ChipItem key={String(answer)} value={String(answer)} on={value.values.includes(answer)}>
              {answer ? t('yes') : t('no')}
            </ChipItem>
          ))}
        </ToggleGroup>
        {invalid && <ConditionIssue issue={issues[0]!} />}
      </div>
    )
  }

  if (question.type === 'score' && value.type === 'score') {
    const levels = question.criteria.length
    const maximum = levels - 1
    const bound = (raw: string, fallback: number) => {
      const parsed = Number(raw)
      return raw === '' || !Number.isFinite(parsed) ? fallback : parsed
    }
    return (
      <div className="flex flex-col gap-[7px]">
        <div className="flex flex-wrap items-center gap-[9px]">
          <label className="flex items-center gap-2 font-sans text-[11.5px] leading-normal text-(--text-tertiary)">
            {t('from')}
            <input
              type="number"
              step={0.1}
              value={value.min}
              aria-label={t('intervalStart')}
              onChange={(event) =>
                onChange({ type: 'score', min: bound(event.target.value, value.min), max: value.max })
              }
              className="inp mn h-7 w-[66px] min-h-0 text-center"
            />
          </label>
          <label className="flex items-center gap-2 font-sans text-[11.5px] leading-normal text-(--text-tertiary)">
            {t('to')}
            <input
              type="number"
              step={0.1}
              value={value.max}
              aria-label={t('intervalEnd')}
              onChange={(event) =>
                onChange({ type: 'score', min: value.min, max: bound(event.target.value, value.max) })
              }
              className="inp mn h-7 w-[66px] min-h-0 text-center"
            />
          </label>
          <IntervalSlider value={value} maximum={maximum} onChange={onChange} className="min-w-[150px] flex-1" />
          <span className="flex-none font-mono text-[11.5px] leading-normal text-(--text-secondary)">
            {intervalText(value, levels)}
          </span>
        </div>
        {invalid && <ConditionIssue issue={issues[0]!} />}
      </div>
    )
  }

  return null
}

const THUMB =
  'pointer-events-none absolute inset-0 h-[26px] w-full appearance-none bg-transparent [&::-moz-range-thumb]:pointer-events-auto [&::-moz-range-thumb]:h-4 [&::-moz-range-thumb]:w-4 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-(--surface-card) [&::-moz-range-thumb]:bg-(--brand) [&::-webkit-slider-thumb]:pointer-events-auto [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-(--surface-card) [&::-webkit-slider-thumb]:bg-(--brand)'

/** A score interval as a two-thumb track over the rubric, shared by the condition editor and the rule tables. */
export function IntervalSlider({
  value,
  maximum,
  onChange,
  className = ''
}: {
  value: Extract<DecisionCondition, { type: 'score' }>
  maximum: number
  onChange: (next: Extract<DecisionCondition, { type: 'score' }>) => void
  className?: string
}) {
  const t = useTranslations('Decisions.condition')
  return (
    <div className={`relative h-[26px] min-w-0 ${className}`}>
      <div className="absolute inset-x-0 top-[11px] h-1 rounded-[3px] bg-(--gray-200)" />
      <div
        className="absolute top-[11px] h-1 rounded-[3px] bg-(--brand)"
        style={{ left: `${(value.min / maximum) * 100}%`, width: `${((value.max - value.min) / maximum) * 100}%` }}
      />
      <input
        type="range"
        min={0}
        max={maximum}
        step={0.1}
        value={value.min}
        aria-label={t('intervalStart')}
        onChange={(event) =>
          onChange({ type: 'score', min: Math.min(Number(event.target.value), value.max - 0.1), max: value.max })
        }
        className={THUMB}
      />
      <input
        type="range"
        min={0}
        max={maximum}
        step={0.1}
        value={value.max}
        aria-label={t('intervalEnd')}
        onChange={(event) =>
          onChange({ type: 'score', min: value.min, max: Math.max(Number(event.target.value), value.min + 0.1) })
        }
        className={THUMB}
      />
    </div>
  )
}

function ConditionIssue({ issue }: { issue: DecisionValidationIssue }) {
  return (
    <div className="flex items-start gap-[7px] font-sans text-[11.5px] leading-[1.5] text-(--red-600)">
      <Icon name="triangle-exclamation-point" size={12} className="mt-[2px] flex-none" />
      <span>{issue.message}</span>
    </div>
  )
}
