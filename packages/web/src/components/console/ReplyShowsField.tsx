'use client'

// The "Reply shows" choice shared by schedules and webhooks: a run replies in its post's thread, or replaces the post.
import { useTranslations } from 'next-intl'
import { Field } from '@/components/ui/Field'
import { Segmented } from '@/components/ui/Segmented'
import { platformReplacesTriggerPost } from '@/components/console/platforms/registry'
import { targetInput, type Target, type TargetOption } from '@/components/console/TargetChannelField'

/** Whether a run posting to this target can replace its post with its reply. */
export function canReplyInAnchor(target: Target, options: TargetOption[]): boolean {
  return !!target.channel && platformReplacesTriggerPost(targetInput(target, options).targetPlatform)
}

export function ReplyShowsField({
  value,
  onChange,
  className
}: {
  value: boolean
  onChange: (replyInAnchor: boolean) => void
  className?: string
}) {
  const t = useTranslations('Crons.dialog')
  return (
    <Field label={t('replyShows')} hint={value ? t('replyInAnchorHint') : t('replyInThreadHint')} className={className}>
      <Segmented
        ariaLabel={t('replyShows')}
        size="sm"
        value={value}
        onChange={onChange}
        options={[
          { value: false, label: t('replyInThread') },
          { value: true, label: t('replyInAnchor') }
        ]}
        className="self-start"
      />
    </Field>
  )
}
