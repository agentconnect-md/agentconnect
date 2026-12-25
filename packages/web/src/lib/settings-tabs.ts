// The organization settings page's tabs: General is the bare `/settings`, the others are `?tab=<id>`.

export type SettingsTab = 'general' | 'members' | 'sso' | 'audit'

export function settingsTabs(ssoShown: boolean, auditShown = false): SettingsTab[] {
  const tabs: SettingsTab[] = ['general', 'members']
  if (ssoShown) tabs.push('sso')
  if (auditShown) tabs.push('audit')
  return tabs
}

/** The tab a `?tab=` value opens; anything unknown or not on offer is General. */
export function resolveSettingsTab(raw: string | null, available: readonly SettingsTab[]): SettingsTab {
  return available.find((tab) => tab === raw) ?? 'general'
}

/** The org-relative path of a tab, with an optional card anchor. */
export function settingsTabHref(tab: SettingsTab, anchor?: string): string {
  return `/settings${tab === 'general' ? '' : `?tab=${tab}`}${anchor ? `#${anchor}` : ''}`
}
