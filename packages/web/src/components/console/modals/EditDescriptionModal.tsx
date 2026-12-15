// No 'use client' here: rendered only by ModalProvider (the client boundary).

import { useEffect, useId, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import type { Agent } from '@/lib/data'
import { fetchAgentDto } from '@/lib/api'
import { useConsoleData } from '@/lib/data-context'
import { Spinner } from '@/components/marks'
import { Button, Icon } from '@/components/ui'
import { DialogHeader } from '@/components/ui/Dialog'

// The Description card's dedicated editor (design: isEditDescModal) — description
// left the Edit-agent form when it became its own card on the config tab.
export default function EditDescriptionModal({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  const fid = useId()
  const t = useTranslations('Agents.descriptionEdit')
  const { updateAgent } = useConsoleData()
  const [loaded, setLoaded] = useState(false)
  const [description, setDescription] = useState('')
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const fetched = useRef(false)

  // Prefill from the raw spec (GET /agents/:id) — the UI `Agent` carries a '—'
  // placeholder for a missing description, never the raw value.
  useEffect(() => {
    if (fetched.current) return
    fetched.current = true
    fetchAgentDto(agent.id).then(
      (dto) => {
        setDescription(dto.description ?? '')
        setLoaded(true)
      },
      (e) => {
        setErr(e instanceof Error ? e.message : String(e))
        setLoaded(true)
      }
    )
  }, [agent.id])

  const save = async () => {
    if (saving || !loaded) return
    setSaving(true)
    setErr(null)
    try {
      await updateAgent(agent.id, { description: description.trim() ? description.trim() : null })
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      setSaving(false)
    }
  }

  return (
    <>
      <DialogHeader icon="pencil" tone="brand" onClose={onClose}>
        {t('title')}
      </DialogHeader>
      <div className="modalbody">
        {!loaded ? (
          <div className="flex justify-center py-8">
            <Spinner size={28} />
          </div>
        ) : (
          <div className="fld">
            <label className="fldlbl" htmlFor={`${fid}-description`}>
              {t('description')}
            </label>
            <textarea
              id={`${fid}-description`}
              className="inp resize-y px-3 py-[10px] leading-[1.6]"
              rows={6}
              placeholder={t('placeholder')}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              autoFocus
            />
          </div>
        )}
        {err && (
          <div className="mt-[14px] flex items-start gap-2 rounded-md border border-(--status-error) bg-(--status-error-soft) px-3 py-[11px] font-sans text-[12.5px] font-normal leading-[1.5] text-(--status-error)">
            <Icon name="triangle-exclamation-point" size={15} />
            {err}
          </div>
        )}
      </div>
      <div className="modalfoot">
        <div className="flex-1" />
        <Button variant="ghost" onClick={onClose}>
          {t('cancel')}
        </Button>
        <Button onClick={() => void save()} className={!saving && loaded ? undefined : 'cursor-default opacity-50'}>
          {saving ? t('saving') : t('save')}
        </Button>
      </div>
    </>
  )
}
