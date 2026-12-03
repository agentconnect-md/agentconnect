'use client'

// The row Profile → Devices and Connected apps share, with its ⋯ menu (mobile-devices-qr-login.md §5.5, §8.1).
import type { ReactNode } from 'react'
import { Icon } from '@/components/ui'
import { AnchoredFlyout } from '@/components/ui/AnchoredFlyout'
import type { DevicePlatform, OrgDto } from '@/lib/api'

export const DEVICE_PLATFORM_NAMES: Record<DevicePlatform, string> = { ios: 'iOS', android: 'Android', macos: 'macOS' }

/** Read-only sign-ins show as "View only"; `mcp:write` is the default and shows nothing. */
export const isViewOnly = (scopes: string[]) => scopes.includes('mcp:read') && !scopes.includes('mcp:write')

/** An organization's display name, falling back to the caller's org list, then its id. */
export function orgDisplayName(orgId: string, orgName: string | null, orgs: OrgDto[]): string {
  if (orgName) return orgName
  const org = orgs.find((o) => o.id === orgId)
  return org?.name ?? org?.slug ?? orgId
}

export interface ConnectedRowAction {
  key: string
  label: string
  icon: string
  danger?: boolean
  onSelect: () => void
}

/** The card around the rows, styled like `ApiKeysCard` on each form factor; `action` sits in its header. */
export function ConnectedCard({
  title,
  mobile,
  action,
  children
}: {
  title: string
  mobile: boolean
  action?: ReactNode
  children: ReactNode
}) {
  if (mobile)
    return (
      <div className="overflow-hidden rounded-lg border border-(--border-subtle) bg-(--surface-card) shadow-(--shadow-xs)">
        <div className="flex items-center justify-between gap-3 border-b border-(--border-subtle) px-4 py-3">
          <span className="font-sans text-[14px] font-semibold leading-normal">{title}</span>
          {action}
        </div>
        <div className="py-1">{children}</div>
      </div>
    )
  return (
    <div className="card mt-[18px]">
      <div className="cardhead justify-between">
        <span className="cardtitle">{title}</span>
        {action}
      </div>
      {children}
    </div>
  )
}

/** A one-line state inside the card: loading, a load failure, or empty. */
export function ConnectedNote({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return (
    <div
      className={
        error
          ? 'px-4 py-[18px] font-sans text-[12.5px] font-normal leading-normal text-(--status-error)'
          : 'px-4 py-[18px] font-sans text-[12.5px] font-normal leading-normal text-(--text-tertiary)'
      }
    >
      {children}
    </div>
  )
}

export function ConnectedRow({
  icon,
  title,
  lastUsed,
  meta,
  chips,
  actions,
  highlighted = false
}: {
  icon: string
  title: string
  lastUsed: string
  meta?: ReactNode
  chips?: ReactNode
  actions: ReactNode
  /** The row a sign-in just added, marked until the card lets go of it. */
  highlighted?: boolean
}) {
  return (
    <div
      className={
        highlighted
          ? 'row grid-cols-[auto_1fr_auto] items-start gap-3 bg-(--brand-soft)'
          : 'row grid-cols-[auto_1fr_auto] items-start gap-3'
      }
      data-connected-row=""
      data-highlighted={highlighted ? '' : undefined}
    >
      <span className="mt-[1px] flex h-8 w-8 flex-none items-center justify-center rounded-md bg-(--surface-active)">
        <Icon name={icon} size={16} color="var(--text-secondary)" />
      </span>
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-[2px]">
          <span className="min-w-0 font-sans text-[13.5px] font-semibold leading-normal [overflow-wrap:anywhere]">
            {title}
          </span>
          <span className="ml-auto font-sans text-[11.5px] font-normal leading-normal whitespace-nowrap text-(--text-tertiary)">
            {lastUsed}
          </span>
        </div>
        {meta ? (
          <div className="mt-[3px] font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
            {meta}
          </div>
        ) : null}
        {chips ? <div className="mt-[7px] flex flex-wrap gap-[6px]">{chips}</div> : null}
      </div>
      <div className="flex items-center">{actions}</div>
    </div>
  )
}

/** A small tag under a row's name: an organization, with its scope and push state. */
export function ConnectedChip({ children }: { children: ReactNode }) {
  return <span className="badge bg-(--surface-active) font-medium text-(--text-secondary)">{children}</span>
}

export function ConnectedRowMenu({ label, items }: { label: string; items: ConnectedRowAction[] }) {
  return (
    <AnchoredFlyout
      ariaLabel={label}
      width={240}
      estimatedHeight={items.length * 38 + 12}
      triggerClassName="flex flex-none"
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="iconbtn h-8 w-8"
          aria-label={label}
          title={label}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
        >
          <Icon name="ellipsis" size={16} />
        </button>
      )}
    >
      {({ close }) =>
        items.map((item) => (
          <button
            key={item.key}
            type="button"
            role="menuitem"
            className={item.danger ? 'dmi danger' : 'dmi'}
            data-action={item.key}
            onClick={() => {
              close()
              item.onSelect()
            }}
          >
            <Icon name={item.icon} size={15} />
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
          </button>
        ))
      }
    </AnchoredFlyout>
  )
}
