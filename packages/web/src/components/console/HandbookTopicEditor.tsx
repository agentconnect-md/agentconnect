'use client'

// An owner's edit of a topic page (organization-handbook.md §6.5): the line the map shows and the page's text, checked as the Control Plane checks them, with a reload when the page moved on meanwhile.

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { ApiError, getHandbookTopic, updateOrganizationKnowledge, type HandbookTopicPageDto } from '@/lib/api'
import {
  TOPIC_PAGE_MAX_BYTES,
  topicDescriptionProblem,
  topicLineProblems,
  utf8Bytes
} from '@/components/console/handbook-topic-text'
import { Button } from '@/components/ui'
import { CopyButton } from '@/components/ui/CopyButton'
import { Dialog, DialogHeader } from '@/components/ui/Dialog'
import { Field } from '@/components/ui/Field'

/** How many refused lines are named at once. */
const NAMED_LINES = 3

export function HandbookTopicEditor({
  topic,
  onClose,
  onSaved
}: {
  topic: HandbookTopicPageDto
  onClose: () => void
  onSaved: () => Promise<unknown>
}) {
  const t = useTranslations('Knowledge.handbook.topic')
  const th = useTranslations('Knowledge.handbook')
  // The page this edit is made on; a refetch behind the dialog must not move it.
  const [base, setBase] = useState(topic)
  const [description, setDescription] = useState(topic.description ?? '')
  const [text, setText] = useState(topic.content)
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [newer, setNewer] = useState<HandbookTopicPageDto | null>(null)

  const descriptionProblem = topicDescriptionProblem(description)
  const problems = topicLineProblems(text)
  const tooLarge = utf8Bytes(text) > TOPIC_PAGE_MAX_BYTES
  const textError =
    problems.length > 0 ? (
      <>
        {t('lineRule')}
        {problems.slice(0, NAMED_LINES).map((problem) => (
          <span key={problem.line} className="block truncate font-mono text-[11.5px]">
            {t('badLine', { line: problem.line, text: problem.text.trim() })}
          </span>
        ))}
        {problems.length > NAMED_LINES && (
          <span className="block">{t('moreBadLines', { count: problems.length - NAMED_LINES })}</span>
        )}
      </>
    ) : tooLarge ? (
      t('tooLarge')
    ) : null

  const save = async () => {
    setChecked(true)
    if (busy || descriptionProblem || textError) return
    setBusy(true)
    setError(null)
    try {
      await updateOrganizationKnowledge(base.id, {
        title: base.title,
        content: text,
        description: description.trim() || null,
        expectedRevision: base.currentRevision
      })
    } catch (cause) {
      const current =
        cause instanceof ApiError && cause.status === 409 ? await getHandbookTopic(base.id).catch(() => null) : null
      if (current && current.currentRevision !== base.currentRevision) setNewer(current)
      else setError(cause instanceof Error ? cause.message : String(cause))
      setBusy(false)
      return
    }
    await onSaved()
    onClose()
  }
  const reload = (current: HandbookTopicPageDto) => {
    setBase(current)
    setDescription(current.description ?? '')
    setText(current.content)
    setChecked(false)
    setNewer(null)
  }

  return (
    <Dialog onClose={onClose} busy={busy} className="max-w-[780px]" data-topic-editor="">
      <DialogHeader>{th('editTitle', { name: base.title })}</DialogHeader>
      <div className="modalbody flex flex-col gap-4">
        <Field
          label={t('description')}
          hint={t('descriptionHint')}
          error={checked && descriptionProblem ? t(`descriptionProblems.${descriptionProblem}`) : null}
        >
          {(control) => (
            <input
              {...control}
              className="inp"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              onBlur={() => setChecked(true)}
            />
          )}
        </Field>
        <Field label={t('text')} hint={t('textHint')} error={checked ? textError : null}>
          {(control) => (
            <textarea
              {...control}
              className="inp mn min-h-[280px] w-full resize-y py-3"
              spellCheck={false}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onBlur={() => setChecked(true)}
            />
          )}
        </Field>
        {newer && (
          <div
            role="alert"
            data-topic-stale
            className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md bg-(--status-paused-soft) px-3 py-2 font-sans text-[12px] font-normal leading-[1.5] text-(--text-primary)"
          >
            <span className="min-w-0 flex-1 basis-[240px]">{t('stale')}</span>
            {description !== (base.description ?? '') && (
              <CopyButton className="lnk text-[12px]" icon={null} text={description} label={t('copyDescription')} />
            )}
            {text !== base.content && (
              <CopyButton className="lnk text-[12px]" icon={null} text={text} label={t('copyMine')} />
            )}
            <Button variant="secondary" size="xs" onClick={() => reload(newer)}>
              {t('reload')}
            </Button>
          </div>
        )}
        {error && (
          <div role="alert" className="font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">
            {error}
          </div>
        )}
      </div>
      <div className="modalfoot">
        <div className="flex-1" />
        <Button variant="ghost" disabled={busy} onClick={onClose}>
          {th('cancel')}
        </Button>
        <Button variant="primary" disabled={busy || newer !== null} onClick={() => void save()}>
          {busy ? th('saving') : th('save')}
        </Button>
      </div>
    </Dialog>
  )
}
