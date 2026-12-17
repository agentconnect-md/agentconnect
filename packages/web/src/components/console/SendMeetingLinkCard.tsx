'use client'

// "Send meeting link" on the agent's page (meeting-notetaker.md §7): a new conversation with the agent, its composer holding the link.
import { useId, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { usePlayground } from '@/components/console/PlaygroundProvider'
import { writeComposerDraft } from '@/lib/composer-draft'
import { agentLabel, type Agent } from '@/lib/data'
import { featureFlagEnabled } from '@/lib/feature-flags'
import { meetingServiceEnabled, useMeetingIntegration } from '@/lib/meeting-integration'
import { meetingLink } from '@/lib/meetings'
import { useOrgs } from '@/lib/org-context'
import { Button, Icon } from '@/components/ui'

/** Shown while the agent may join: Google Meeting on for it and its organization, or the first build's Meetings with a place to join from. */
export function SendMeetingLinkCard({ agent }: { agent: Agent }) {
  if (agent.meetings?.enabled !== true) return null
  if (meetingServiceEnabled()) return <ServiceMeetingLink agent={agent} />
  if (!featureFlagEnabled('meetings') || !agent.meetings.location) return null
  return <SendMeetingLink agent={agent} />
}

function ServiceMeetingLink({ agent }: { agent: Agent }) {
  const { data } = useMeetingIntegration()
  return data?.enabled ? <SendMeetingLink agent={agent} /> : null
}

function SendMeetingLink({ agent }: { agent: Agent }) {
  const t = useTranslations('Agents.detail.meetings.send')
  const fid = useId()
  const router = useRouter()
  const { orgPath } = useOrgs()
  const { openPlayground, setPgInput } = usePlayground()
  const [value, setValue] = useState('')
  const [invalid, setInvalid] = useState(false)
  const name = agentLabel(agent)

  const send = () => {
    const link = meetingLink(value)
    if (!link) return setInvalid(true)
    // Filled in, not sent: the person may add when to join before sending (§7).
    const text = t('prompt', { link })
    const sessionId = openPlayground(agent)
    setPgInput(sessionId, text)
    writeComposerDraft(sessionId, text)
    router.push(orgPath(`/sessions/${sessionId}`))
  }

  return (
    <div className="card overflow-hidden max-desktop:rounded-lg" data-send-meeting-link>
      <div className="cardhead flex-wrap gap-2">
        <span className="cardtitle">{t('title')}</span>
      </div>
      <form
        className="flex flex-col gap-2 p-4"
        onSubmit={(event) => {
          event.preventDefault()
          send()
        }}
      >
        <label className="fldlbl" htmlFor={`${fid}-link`}>
          {t('label', { name })}
        </label>
        <div className="flex flex-col gap-2 desktop:flex-row desktop:items-center">
          <input
            id={`${fid}-link`}
            className="inp min-w-0 flex-1 placeholder:text-(--text-tertiary)"
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            value={value}
            placeholder="https://meet.google.com/abc-defg-hij"
            aria-invalid={invalid}
            aria-describedby={`${fid}-hint`}
            onChange={(event) => {
              setValue(event.target.value)
              setInvalid(false)
            }}
          />
          <Button type="submit" size="sm" disabled={!value.trim()}>
            <Icon name="send" size={14} />
            {t('submit')}
          </Button>
        </div>
        <span
          id={`${fid}-hint`}
          role={invalid ? 'alert' : undefined}
          className={
            invalid
              ? 'font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)'
              : 'font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)'
          }
        >
          {invalid ? t('invalid') : t('hint')}
        </span>
      </form>
    </div>
  )
}
