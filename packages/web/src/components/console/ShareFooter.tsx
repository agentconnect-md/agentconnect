// The footer every Share dialog draws, so the session and artifact dialogs keep one layout.
import { Button, Icon } from '@/components/ui'
import { useCopy } from '@/lib/use-copy'

/** Copy link on the left, reading Copied for a moment, and Done on the right; a null `link` disables Copy link. */
export function ShareFooter({
  link,
  labels,
  onCopyFailed,
  onDone
}: {
  link: string | null
  labels: { copyLink: string; copied: string; done: string }
  /** The clipboard refused, so the caller shows the link to copy by hand. */
  onCopyFailed: () => void
  onDone: () => void
}) {
  const { copied, copy } = useCopy()
  return (
    <div className="modalfoot">
      <Button
        variant="secondary"
        disabled={!link}
        className="flex-none"
        onClick={() => link && void copy(link).then((ok) => ok || onCopyFailed())}
      >
        <Icon name={copied ? 'check' : 'link'} size={15} />
        {copied ? labels.copied : labels.copyLink}
      </Button>
      <div className="flex-1" />
      <Button variant="primary" onClick={onDone}>
        {labels.done}
      </Button>
    </div>
  )
}
