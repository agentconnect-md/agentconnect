'use client'

import { AgentIconView } from '@/components/marks'
import { useTranslations } from 'next-intl'
import type { AgentIcon } from '@/lib/agent-icon'
import { MENTION_MENU_MAX_HEIGHT, type MentionCoords } from '@/components/console/useMentionAutocomplete'

const MENU_WIDTH = 220

export interface MentionOption {
  id: string
  name: string
  icon: AgentIcon | null | undefined
  runtime: string
  /** Already a conversation participant — picking it only inserts the name.
   *  Not yet in the roster — picking it also joins the conversation. */
  inRoster: boolean
  /** Offline / no signed-in runtime — shown, with `description` as the
   *  reason, but not reachable by mouse or keyboard: useMentionAutocomplete's
   *  arrow-nav skips it and `pick()` refuses it, so — unlike ComposerMenu's
   *  add-agent options, which ARE still selectable — this can't silently
   *  disable Send with no visible cause (the mention picker has no per-member
   *  blocked banner the way HomeView's primary-agent composer does). */
  dimmed?: boolean
  description?: string
}

/** The @mention picker's floating list (webchat-multi-agents.md §9.1/§9.2); the textarea keeps focus and names the highlighted row. */
export function MentionMenu({
  id,
  options,
  activeIndex,
  coords,
  onHover,
  onPick
}: {
  /** The list's id (useMentionAutocomplete's `listId`); a row's is this plus its index. */
  id: string
  options: readonly MentionOption[]
  activeIndex: number
  /** Where the triggering `@` sits in the textarea; the list opens under that line, or above it near the viewport's bottom. */
  coords: MentionCoords | null
  onHover: (index: number) => void
  onPick: (option: MentionOption) => void
}) {
  const t = useTranslations('Common.mentionMenu')
  if (options.length === 0 || !coords) return null
  const position = coords.openUpward
    ? { bottom: coords.elHeight - coords.top + 4 }
    : { top: coords.top + coords.height + 4 }
  // Clamp the left edge too: `max-w` bounds the menu's width, not how far `left` pushes it past a narrow composer.
  const left = Math.min(Math.max(0, coords.left - 4), Math.max(0, coords.elWidth - MENU_WIDTH))
  return (
    <div
      id={id}
      role="listbox"
      aria-label={t('mentionAgent')}
      style={{ ...position, left, maxHeight: MENTION_MENU_MAX_HEIGHT }}
      className="absolute z-50 w-[220px] max-w-[calc(100%-15px)] overflow-y-auto rounded-[9px] border border-(--border-default) bg-(--surface-card) p-1 shadow-(--shadow-lg)"
    >
      {options.map((option, index) => (
        <button
          key={option.id}
          id={`${id}-${index}`}
          type="button"
          role="option"
          // A dimmed option is never the selected one, even at activeIndex when every match is dimmed.
          aria-selected={index === activeIndex && !option.dimmed}
          aria-disabled={option.dimmed}
          disabled={option.dimmed}
          title={option.description}
          className={`fopt min-h-8 w-full gap-2 rounded-md px-2 py-[5px] text-[12px] ${
            index === activeIndex && !option.dimmed ? 'bg-(--surface-hover)' : ''
          } ${option.dimmed ? 'cursor-not-allowed opacity-55' : ''}`}
          onMouseEnter={() => {
            if (!option.dimmed) onHover(index)
          }}
          onMouseDown={(event) => {
            // preventDefault keeps focus in the textarea so pick() can restore the caret.
            event.preventDefault()
            if (!option.dimmed) onPick(option)
          }}
        >
          <span className="av h-[18px] w-[18px] flex-none rounded-xs">
            <AgentIconView icon={option.icon} runtime={option.runtime} size={18} />
          </span>
          <span className="min-w-0 flex-1 truncate text-left">{option.name}</span>
          {!option.inRoster && (
            <span className="flex-none font-sans text-[10.5px] text-(--text-tertiary)">{t('add')}</span>
          )}
        </button>
      ))}
    </div>
  )
}
