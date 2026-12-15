import { Segmented } from '@/components/ui/Segmented'
import { CompactFieldLabel } from '@/components/console/CompactFieldLabel'
import { OutputModeHelp } from '@/components/console/OutputModeHelp'
import { OUTPUT_CHROME_COPY, OUTPUT_MODE_OPTIONS, type OutputMode } from '@/lib/output-mode'

export function OutputModeField({
  value,
  onChange,
  showFooter,
  onShowFooterChange,
  showStatusBar,
  onShowStatusBarChange,
  className
}: {
  value: OutputMode | ''
  onChange: (mode: OutputMode) => void
  showFooter: boolean
  onShowFooterChange: (show: boolean) => void
  showStatusBar: boolean
  onShowStatusBarChange: (show: boolean) => void
  className?: string
}) {
  const t = useTranslations('Agents.outputMode')
  const toggleOptions = [
    { value: true, label: t('on') },
    { value: false, label: t('off') }
  ]
  return (
    <div
      className={
        className
          ? `grid grid-cols-1 gap-[14px] desktop:grid-cols-[minmax(0,1fr)_auto_auto] desktop:items-end ${className}`
          : 'grid grid-cols-1 gap-[14px] desktop:grid-cols-[minmax(0,1fr)_auto_auto] desktop:items-end'
      }
    >
      <div className="fld min-w-0">
        {/* The help card's positioning context: it opens from this row's left edge and stays inside its width. */}
        <div className="relative flex items-center gap-[6px]">
          <span className="fldlbl">{t('outputMode')}</span>
          <OutputModeHelp activeMode={value} />
        </div>
        <Segmented
          ariaLabel={t('outputMode')}
          value={value || null}
          onChange={onChange}
          options={OUTPUT_MODE_OPTIONS.map(({ key, label }) => ({ value: key, label }))}
          size="sm"
          className="self-start"
        />
      </div>
      <div className="fld min-w-0 desktop:items-end">
        <CompactFieldLabel
          label={t('showFooter')}
          tooltipAlign="right"
          detail={showFooter ? OUTPUT_CHROME_COPY.footer.on : OUTPUT_CHROME_COPY.footer.off}
        />
        <Segmented
          ariaLabel={t('showFooter')}
          value={showFooter}
          onChange={onShowFooterChange}
          options={toggleOptions}
          size="sm"
          className="self-start desktop:self-end"
        />
      </div>
      <div className="fld min-w-0 desktop:items-end">
        <CompactFieldLabel
          label={t('showStatusBar')}
          tooltipAlign="right"
          detail={showStatusBar ? OUTPUT_CHROME_COPY.statusBar.on : OUTPUT_CHROME_COPY.statusBar.off}
        />
        <Segmented
          ariaLabel={t('showStatusBar')}
          value={showStatusBar}
          onChange={onShowStatusBarChange}
          options={toggleOptions}
          size="sm"
          className="self-start desktop:self-end"
        />
      </div>
    </div>
  )
}
import { useTranslations } from 'next-intl'
