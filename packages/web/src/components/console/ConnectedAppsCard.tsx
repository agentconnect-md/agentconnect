'use client'

// OAuth grants that are not app devices (claude.ai, Claude Code, the VS Code extension), with Disconnect (mobile-devices-qr-login.md §5.5).
import { useState } from 'react'
import useSWR from 'swr'
import { useFormatter, useTranslations } from 'next-intl'
import { MOCK_MODE } from '@/lib/data'
import { fetchMyOAuthGrants, disconnectOAuthGrant, type OAuthGrantDto, type OrgDto } from '@/lib/api'
import { profileKeys } from '@/lib/swr-keys'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import {
  ConnectedCard,
  ConnectedChip,
  ConnectedNote,
  ConnectedRow,
  isViewOnly,
  orgDisplayName
} from '@/components/console/ConnectedRow'

type T = ReturnType<typeof useTranslations<'Profile.connectedApps'>>

/** Like a device's chip, the default (changes allowed) carries no label. */
function scopeLabel(scopes: string[], t: T): string | null {
  if (scopes.includes('ahp')) return t('agentChat')
  return isViewOnly(scopes) ? t('viewOnly') : null
}

/** Renders nothing while there are no connected apps, so the profile stays quiet for people who never connected one. */
export default function ConnectedAppsCard({ orgs, mobile = false }: { orgs: OrgDto[]; mobile?: boolean }) {
  const t = useTranslations('Profile.connectedApps')
  const format = useFormatter()
  const [disconnecting, setDisconnecting] = useState<OAuthGrantDto | null>(null)
  const { data, error, mutate } = useSWR<OAuthGrantDto[]>(
    MOCK_MODE ? null : profileKeys.oauthGrants,
    fetchMyOAuthGrants
  )
  const apps = (data ?? []).filter((g) => g.deviceId === null)
  const failed = error && data === undefined
  if (!failed && apps.length === 0) return null

  const name = (g: OAuthGrantDto) => g.clientName || t('unnamedApp')
  const rows = apps.map((g) => {
    const scope = scopeLabel(g.scopes, t)
    const org = orgDisplayName(g.orgId, g.orgName, orgs)
    return (
      <ConnectedRow
        key={g.id}
        icon="plug"
        title={name(g)}
        lastUsed={
          g.lastUsedAt
            ? t('lastUsed', { time: format.relativeTime(new Date(g.lastUsedAt), { now: Date.now(), style: 'narrow' }) })
            : t('neverUsed')
        }
        chips={<ConnectedChip>{scope ? `${org} · ${scope}` : org}</ConnectedChip>}
        actions={
          <button type="button" className="lnk text-(--red-600)" onClick={() => setDisconnecting(g)}>
            {t('disconnect')}
          </button>
        }
      />
    )
  })

  return (
    <ConnectedCard title={t('title')} mobile={mobile}>
      {failed ? <ConnectedNote error>{t('loadError')}</ConnectedNote> : rows}
      {disconnecting && (
        <DisconnectDialog
          grant={disconnecting}
          appName={name(disconnecting)}
          orgName={orgDisplayName(disconnecting.orgId, disconnecting.orgName, orgs)}
          onClose={() => setDisconnecting(null)}
          onDone={() => void mutate().catch(() => undefined)}
        />
      )}
    </ConnectedCard>
  )
}

function DisconnectDialog({
  grant,
  appName,
  orgName,
  onClose,
  onDone
}: {
  grant: OAuthGrantDto
  appName: string
  orgName: string
  onClose: () => void
  onDone: () => void
}) {
  const t = useTranslations('Profile.connectedApps')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const confirm = async () => {
    setBusy(true)
    setErr(null)
    try {
      await disconnectOAuthGrant(grant.id)
      onDone()
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }
  return (
    <ConfirmationDialog
      title={t('disconnectTitle', { app: appName })}
      confirmLabel={t('disconnect')}
      busy={busy}
      busyLabel={t('disconnecting')}
      error={err}
      destructive
      onConfirm={() => void confirm()}
      onClose={onClose}
    >
      {t('disconnectBody', { app: appName, org: orgName })}
    </ConfirmationDialog>
  )
}
