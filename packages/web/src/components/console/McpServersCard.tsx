'use client'

// Connectors & MCP servers card (Tools & Skills page) — the org-level MCP-provider
// registry (centralized-tool-management.md §4-§7). Each provider is an upstream
// MCP server the CP proxies to agents through a relay; agents receive a proxy URL
// + a bearer grant key and never see the upstream url/credential. This card shows
// the providers as a 3-up tile grid (mark / name / kind / access / added date) and
// drives create / edit / delete; transport, url, and header names stay in the edit
// dialog. The "Add" button opens a source menu (the open-connector browser first,
// then "Custom MCP provider" by URL).
//
// SECRET DISCIPLINE mirrors the CP: upstream header VALUES are write-only (blank on
// edit = keep the current set) and the bearer grant key is shown EXACTLY ONCE on
// create — never retrievable afterward. Self-contained (own create/edit/delete
// dialogs in a scrim, like the API-keys card).

import { useEffect, useId, useRef, useState } from 'react'
import useSWR from 'swr'
import { CompactToggleField } from '@/components/console/CompactToggleField'
import { useConsoleData } from '@/lib/data-context'
import { useProfile } from '@/lib/profile'
import {
  fetchConnectorCatalog,
  fmtDate,
  startMcpProviderOauth,
  disconnectMcpProviderOauth,
  type McpProviderDto,
  type McpProviderCreatedDto,
  type McpHeaderInput,
  type ConnectorAuthDefinition
} from '@/lib/api'
import { credentialFieldsFor, initialAuthType, type CredentialField } from '@/lib/connectors'
import { MCP_OAUTH_MESSAGE, MCP_OAUTH_RETURN_PATH, isMcpOauthResult } from '@/lib/mcp-provider-oauth'
import { VisibilityField, VisibilityValue, sameSharing, type SharingValue } from '@/components/console/VisibilityField'
import { ProviderMark, ToolTile, ToolTileGrid, useConnectorIcons } from '@/components/console/ToolTile'
import { ConnectorsModal } from '@/components/console/ConnectorsModal'
import { AnchoredFlyout } from '@/components/ui/AnchoredFlyout'
import { LoadingState } from '@/components/marks'
import { Button, Icon } from '@/components/ui'
import { useTranslations } from 'next-intl'
import { Dialog, DialogHeader } from '@/components/ui/Dialog'

export function McpServersCard({ canWrite }: { canWrite: boolean }) {
  const t = useTranslations('Tools')
  const tResult = useTranslations('Tools.mcp.oauthResult')
  const { mcpProviders, mcpProvidersLoading, connectorsEnabled, refresh } = useConsoleData()
  const [creating, setCreating] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [editing, setEditing] = useState<McpProviderDto | null>(null)
  const [deleting, setDeleting] = useState<McpProviderDto | null>(null)
  const [addingConnectors, setAddingConnectors] = useState(false)
  const canAddConnectors = connectorsEnabled

  // Resolve open_connector providers' icons from the connector catalog (same source
  // the Add-connectors browser uses). Fetched once, only when there's a connector row
  // to decorate — custom providers keep the generic plug glyph.
  const hasConnectorRows = mcpProviders.some((p) => p.kind === 'open_connector' && p.service)
  const iconByService = useConnectorIcons(connectorsEnabled && hasConnectorRows)

  // The authorization popup reports its outcome from MCP_OAUTH_RETURN_PATH before it closes.
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.data?.type !== MCP_OAUTH_MESSAGE) return
      const result: unknown = event.data.result
      if (!isMcpOauthResult(result)) return
      refresh()
      setNotice(result === 'connected' ? null : tResult(result))
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [refresh, tResult])

  const empty = (
    <div className="px-4 py-7 text-center">
      <div className="font-sans text-[13px] font-semibold leading-normal">{t('mcp.emptyTitle')}</div>
      <div className="mx-auto mt-1 max-w-[430px] font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-tertiary)">
        {t('mcp.emptyDescription')}
      </div>
    </div>
  )

  return (
    <div className="card mb-[18px]">
      <div className="cardhead justify-between">
        <span className="cardtitle">{t('mcp.title')}</span>
        {canWrite && (
          <AnchoredFlyout
            ariaLabel={t('mcp.addAria')}
            estimatedHeight={canAddConnectors ? 154 : 78}
            trigger={({ open, menuId, toggle }) => (
              <Button
                variant="secondary"
                size="xs"
                onClick={toggle}
                ariaExpanded={open}
                ariaHasPopup="menu"
                ariaControls={open ? menuId : undefined}
              >
                <Icon name="plus" size={14} />
                {t('add')}
                <Icon name="chevron-down" size={13} color="var(--text-tertiary)" />
              </Button>
            )}
          >
            {({ close }) => (
              <>
                {canAddConnectors && (
                  <button
                    role="menuitem"
                    onClick={() => {
                      close()
                      setAddingConnectors(true)
                    }}
                    className="flex w-full cursor-pointer items-start gap-[9px] rounded-[6px] border-0 bg-transparent p-[10px] text-left hover:bg-(--surface-hover)"
                  >
                    <span className="flex h-8 w-8 flex-none items-center justify-center rounded-[7px] bg-(--brand-soft)">
                      <Icon name="blocks" size={16} color="var(--brand)" />
                    </span>
                    <span className="flex min-w-0 flex-col">
                      <span className="font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">
                        {t('mcp.addConnectors')}
                      </span>
                      <span className="mt-[2px] font-sans text-[12px] font-normal leading-[1.45] text-(--text-tertiary)">
                        {t('mcp.browseConnectors')}
                      </span>
                    </span>
                  </button>
                )}
                <button
                  role="menuitem"
                  onClick={() => {
                    close()
                    setCreating(true)
                  }}
                  className="flex w-full cursor-pointer items-start gap-[9px] rounded-[6px] border-0 bg-transparent p-[10px] text-left hover:bg-(--surface-hover)"
                >
                  <span className="flex h-8 w-8 flex-none items-center justify-center rounded-[7px] bg-(--brand-soft)">
                    <Icon name="plug" size={16} color="var(--brand)" />
                  </span>
                  <span className="flex min-w-0 flex-col">
                    <span className="font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">
                      {t('mcp.customProvider')}
                    </span>
                    <span className="mt-[2px] font-sans text-[12px] font-normal leading-[1.45] text-(--text-tertiary)">
                      {t('mcp.customProviderDescription')}
                    </span>
                  </span>
                </button>
              </>
            )}
          </AnchoredFlyout>
        )}
      </div>

      {notice && (
        <div className="flex items-center gap-2 border-b border-(--border-subtle) px-4 py-[9px]">
          <span className="flex-1 font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">{notice}</span>
          <button className="iconbtn h-6 w-6" title={tResult('close')} onClick={() => setNotice(null)}>
            <Icon name="x" size={12} />
          </button>
        </div>
      )}

      {mcpProvidersLoading && mcpProviders.length === 0 ? (
        <LoadingState size={22} padding={20} />
      ) : mcpProviders.length === 0 ? (
        empty
      ) : (
        <ToolTileGrid>
          {mcpProviders.map((p) => (
            <ProviderTile
              key={p.id}
              p={p}
              iconUrl={p.service ? iconByService.get(p.service) : undefined}
              canWrite={canWrite}
              onEdit={() => setEditing(p)}
              onDelete={() => setDeleting(p)}
              onConnectFailed={setNotice}
            />
          ))}
        </ToolTileGrid>
      )}

      {creating && (
        <Dialog onClose={() => setCreating(false)}>
          <CreateMcpProviderModal onClose={() => setCreating(false)} />
        </Dialog>
      )}
      {editing && (
        <Dialog onClose={() => setEditing(null)}>
          {editing.kind === 'open_connector' ? (
            <EditConnectorModal provider={editing} onClose={() => setEditing(null)} />
          ) : (
            <EditMcpProviderModal provider={editing} onClose={() => setEditing(null)} />
          )}
        </Dialog>
      )}
      {deleting && (
        <Dialog onClose={() => setDeleting(null)}>
          <DeleteMcpProviderModal provider={deleting} onClose={() => setDeleting(null)} />
        </Dialog>
      )}
      {addingConnectors && (
        <Dialog onClose={() => setAddingConnectors(false)} className="max-w-[920px]">
          <ConnectorsModal onClose={() => setAddingConnectors(false)} />
        </Dialog>
      )}
    </div>
  )
}

// One provider tile — the shared ToolTile (see ToolTile.tsx), with edit/delete as its
// action. The upstream url, transport, and header names are intentionally not surfaced
// here — they live in the edit dialog. open_connector tiles show the provider's catalog
// icon (falls back to the generic plug glyph).
function ProviderTile({
  p,
  iconUrl,
  canWrite,
  onEdit,
  onDelete,
  onConnectFailed
}: {
  p: McpProviderDto
  iconUrl?: string
  canWrite: boolean
  onEdit: () => void
  onDelete: () => void
  onConnectFailed: (message: string) => void
}) {
  const t = useTranslations('Tools')
  return (
    <ToolTile
      mark={<ProviderMark iconUrl={iconUrl} />}
      name={p.name}
      subtitle={p.kind === 'open_connector' ? t('mcp.openConnector') : t('mcp.customServer')}
      action={
        canWrite ? (
          <>
            {p.kind === 'open_connector' &&
              (p.connectorStatus === 'reauth_required' || p.connectorStatus === 'pending') && (
                <button className="iconbtn h-6 w-6" title={t('mcp.reconnect')} onClick={onEdit}>
                  <Icon name="plug" size={12} />
                </button>
              )}
            {p.auth === 'oauth2' && p.oauth?.status !== 'connected' && (
              <button
                className="iconbtn h-6 w-6"
                title={p.oauth?.status === 'reauth_required' ? t('mcp.reconnect') : t('mcp.connect')}
                onClick={() =>
                  void beginProviderOauth(p.id).catch((e: unknown) =>
                    onConnectFailed(e instanceof Error ? e.message : String(e))
                  )
                }
              >
                <Icon name="plug" size={12} />
              </button>
            )}
            <button className="iconbtn h-6 w-6" title={t('edit')} onClick={onEdit}>
              <Icon name="pencil" size={12} />
            </button>
            <button className="iconbtn h-6 w-6" title={t('remove')} onClick={onDelete}>
              <Icon name="trash" size={12} />
            </button>
          </>
        ) : undefined
      }
      footer={
        <div className="flex min-w-0 items-center gap-2">
          <VisibilityValue visibility={p.visibility} sharedWith={p.sharedWith} />
          <OauthStatusBadge provider={p} />
          <span className="mono ml-auto flex-none text-[10.5px] text-(--text-disabled)">
            {t('added', { date: fmtDate(p.createdAt) })}
          </span>
        </div>
      }
    />
  )
}

/**
 * An OAuth provider edits its CONNECTION, not a credential: the token is the CP's and is
 * replaced on every refresh, so there is nothing here for an operator to type. Reconnect
 * re-runs the funnel (the only repair for `reauth_required`); Disconnect drops the grant
 * while leaving the provider and its grant key alone, so no agent has to re-select it.
 */
function OauthConnectionField({ provider }: { provider: McpProviderDto }) {
  const t = useTranslations('Tools.mcp.oauthField')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const status = provider.oauth?.status ?? 'pending'

  const run = async (what: 'connect' | 'disconnect') => {
    if (busy) return
    setBusy(true)
    setNote(null)
    try {
      if (what === 'connect') {
        await beginProviderOauth(provider.id)
        setNote(t('completeSignIn'))
      } else {
        await disconnectMcpProviderOauth(provider.id)
        setNote(t('disconnectedNote'))
      }
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fld">
      <span className="fldlbl">{t('connection')}</span>
      <div className="flex items-center justify-between gap-3 rounded-md border border-(--border-subtle) bg-(--surface-sunken) px-3 py-[11px]">
        <span className="font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
          {status === 'connected'
            ? t('signedInTo', { issuer: provider.oauth?.issuer ?? t('authServerFallback') })
            : status === 'reauth_required'
              ? t('reauthNotAccepted')
              : t('notConnectedYet')}
        </span>
        <div className="flex flex-none items-center gap-3">
          <button
            type="button"
            onClick={() => void run('connect')}
            className="inline-flex w-fit cursor-pointer items-center gap-[6px] border-0 bg-transparent p-0 font-sans text-[12.5px] font-medium leading-normal text-(--brand)"
          >
            <Icon name="plug" size={14} />
            {status === 'connected' ? t('reconnect') : t('connect')}
          </button>
          {status === 'connected' && (
            <button
              type="button"
              onClick={() => void run('disconnect')}
              className="inline-flex w-fit cursor-pointer items-center border-0 bg-transparent p-0 font-sans text-[12.5px] font-medium leading-normal text-(--text-tertiary)"
            >
              {t('disconnect')}
            </button>
          )}
        </div>
      </div>
      <span className="mt-1 font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
        {note ?? t('tokenHint')}
      </span>
    </div>
  )
}

// Credential custody supplies the state; access-token expiry alone does not mean authorization failed.
function OauthStatusBadge({ provider }: { provider: McpProviderDto }) {
  const t = useTranslations('Tools')
  if (provider.auth !== 'oauth2' && provider.kind !== 'open_connector') return null
  const status =
    provider.kind === 'open_connector' ? (provider.connectorStatus ?? 'unknown') : (provider.oauth?.status ?? 'pending')
  if (status === 'connected') return null
  if (status === 'unknown') {
    return (
      <span className="font-sans text-[10.5px] font-medium leading-normal text-(--text-tertiary)">
        {t('mcp.statusUnavailable')}
      </span>
    )
  }
  return (
    <span
      className="flex-none font-sans text-[10.5px] font-medium leading-normal text-(--status-error)"
      title={status === 'reauth_required' ? t('mcp.reauthHint') : t('mcp.notConnectedHint')}
    >
      {status === 'reauth_required' ? t('mcp.reconnectNeeded') : t('mcp.notConnected')}
    </span>
  )
}

// ── header rows editor ────────────────────────────────────────────────────────
// The write-only upstream auth headers. Each row is a name + value pair; blank rows
// are dropped on submit. Reused by the create and edit dialogs.
interface HeaderRow {
  name: string
  value: string
}

function HeadersEditor({
  rows,
  onChange,
  valuePlaceholder
}: {
  rows: HeaderRow[]
  onChange: (rows: HeaderRow[]) => void
  valuePlaceholder?: string
}) {
  const t = useTranslations('Tools.mcp.headers')
  const set = (i: number, patch: Partial<HeaderRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const add = () => onChange([...rows, { name: '', value: '' }])
  const remove = (i: number) => onChange(rows.filter((_, j) => j !== i))
  return (
    <div className="fld">
      <span className="fldlbl">
        {t('label')} <span className="font-normal tracking-normal normal-case text-(--text-tertiary)">{t('hint')}</span>
      </span>
      <div className="flex flex-col gap-2">
        {rows.map((r, i) => (
          <div key={i} className="flex items-center gap-2">
            <input
              className="inp mn min-w-0 flex-1"
              placeholder={t('namePlaceholder')}
              value={r.name}
              onChange={(e) => set(i, { name: e.target.value })}
              aria-label={t('nameAriaLabel')}
            />
            <input
              className="inp mn min-w-0 flex-1"
              placeholder={valuePlaceholder ?? t('valuePlaceholder')}
              value={r.value}
              onChange={(e) => set(i, { value: e.target.value })}
              aria-label={t('valueAriaLabel')}
            />
            <button
              type="button"
              className="iconbtn flex-none"
              onClick={() => remove(i)}
              aria-label={t('remove')}
              title={t('remove')}
            >
              <Icon name="x" size={15} />
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={add}
          className="inline-flex w-fit cursor-pointer items-center gap-[6px] border-0 bg-transparent p-0 font-sans text-[12.5px] font-medium leading-normal text-(--brand)"
        >
          <Icon name="plus" size={14} />
          {t('add')}
        </button>
      </div>
    </div>
  )
}

/**
 * The daemon-hosting toggle (docs/designs/webchat-mcp-apps.md §4).
 *
 * Explicit rather than detected, and the wording says why in the reader's terms: turning it on
 * moves who connects to this server, and with it the names its tools are called by. The console
 * cannot detect the answer either — only the daemon learns whether an upstream ships interfaces,
 * and only once it has connected, which is the very thing this decides.
 */
function McpAppsField({
  checked,
  onChange,
  disabled
}: {
  checked: boolean
  onChange: (v: boolean) => void
  disabled?: boolean
}) {
  const t = useTranslations('Tools.mcp.apps')
  return (
    <CompactToggleField
      label={t('label')}
      checked={checked}
      onChange={onChange}
      {...(disabled ? { disabled } : {})}
      status={checked ? t('statusOn') : t('statusOff')}
      detail={t('detail')}
    />
  )
}

// Drop blank rows and shape into the API's header input list.
function cleanHeaders(rows: HeaderRow[]): McpHeaderInput[] {
  return rows.filter((r) => r.name.trim() && r.value.length > 0).map((r) => ({ name: r.name.trim(), value: r.value }))
}

// ── create dialog (form → mint; the grant key is minted server-side and pushed to
// the relay, but never surfaced here — agents enable the provider by name) ────────
/** Register an upstream MCP server. Reused by the agent detail view's Tools card,
 *  which passes `onCreated` to attach the new provider to that agent right away. */
export function CreateMcpProviderModal({
  onClose,
  onCreated,
  onFailed
}: {
  onClose: () => void
  onCreated?: (created: McpProviderCreatedDto) => void
  /** Why a submitted registration did not land — a native card reports a refusal as well as a save. */
  onFailed?: (message: string) => void
}) {
  const fid = useId()
  const t = useTranslations('Tools.mcp.create')
  const { createMcpProvider } = useConsoleData()
  const { me } = useProfile()
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [transport, setTransport] = useState<'http' | 'sse'>('http')
  const [headers, setHeaders] = useState<HeaderRow[]>([{ name: '', value: '' }])
  const [auth, setAuth] = useState<'headers' | 'oauth2'>('headers')
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [sharing, setSharing] = useState<SharingValue>({ visibility: 'org', sharedWith: [] })
  const [ui, setUi] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const valid = !!(name.trim() && url.trim())

  const submit = async () => {
    if (!valid || busy) return
    setBusy(true)
    setErr(null)
    try {
      const input = {
        name: name.trim(),
        url: url.trim(),
        transport,
        auth,
        // An oauth2 provider has no credential to store: the funnel supplies it.
        headers: auth === 'oauth2' ? [] : cleanHeaders(headers),
        ...(ui ? { ui: true } : {}),
        // Atomic restricted-create: the CP intersects sharedWith with org members.
        ...(sharing.visibility === 'restricted'
          ? { visibility: 'restricted' as const, sharedWith: sharing.sharedWith }
          : {})
      }
      const created = await createMcpProvider(input)
      // An oauth2 provider is not usable until it is connected, so go straight there
      // rather than leaving the operator on a tile that silently does nothing.
      if (auth === 'oauth2') {
        await beginProviderOauth(created.id, {
          ...(clientId.trim() ? { clientId: clientId.trim() } : {}),
          ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {})
        })
      }
      onCreated?.(created)
      onClose()
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setErr(message)
      onFailed?.(message)
      setBusy(false)
    }
  }

  return (
    <>
      <DialogHeader icon="plug" tone="brand" onClose={onClose}>
        {t('title')}
      </DialogHeader>

      <div className="modalbody">
        <div className="flex flex-col gap-[14px]">
          <div className="fld">
            <label className="fldlbl" htmlFor={`${fid}-name`}>
              {t('name')}
            </label>
            <input
              id={`${fid}-name`}
              className="inp mn"
              placeholder={t('namePlaceholder')}
              value={name}
              maxLength={64}
              onChange={(e) => setName(e.target.value)}
              autoFocus
            />
          </div>
          <div className="fld">
            <label className="fldlbl" htmlFor={`${fid}-url`}>
              {t('url')}
            </label>
            <input
              id={`${fid}-url`}
              className="inp mn"
              placeholder={t('urlPlaceholder')}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
            <span className="mt-1 font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
              {t('urlHint')}
            </span>
          </div>
          <div className="fld">
            <span className="fldlbl">{t('transport')}</span>
            <div className="flex gap-2">
              {(
                [
                  ['http', t('transportHttp')],
                  ['sse', t('transportSse')]
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  className={
                    transport === value
                      ? 'chip border-(--border-strong) bg-(--surface-hover) text-(--text-primary)'
                      : 'chip'
                  }
                  onClick={() => setTransport(value)}
                  type="button"
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="fld">
            <span className="fldlbl">{t('authentication')}</span>
            <div className="flex gap-2">
              {(
                [
                  ['headers', t('authHeaders')],
                  ['oauth2', t('authOauth')]
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  className={
                    auth === value ? 'chip border-(--border-strong) bg-(--surface-hover) text-(--text-primary)' : 'chip'
                  }
                  onClick={() => setAuth(value)}
                  type="button"
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {auth === 'headers' ? (
            <HeadersEditor rows={headers} onChange={setHeaders} />
          ) : (
            <details className="fld">
              <summary className="fldlbl cursor-pointer">{t('advancedOauth')}</summary>
              <div className="mt-2 flex flex-col gap-2">
                <input
                  aria-label={t('clientIdPlaceholder')}
                  className="inp mn"
                  placeholder={t('clientIdPlaceholder')}
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                />
                <input
                  aria-label={t('clientSecretPlaceholder')}
                  className="inp mn"
                  placeholder={t('clientSecretPlaceholder')}
                  type="password"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                />
                <span className="font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
                  {t('oauthClientHint')}
                </span>
              </div>
            </details>
          )}
          <McpAppsField checked={ui} onChange={setUi} />
          <VisibilityField value={sharing} onChange={setSharing} />
        </div>
        {err && <div className="mt-3 font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">{err}</div>}
      </div>

      <div className="modalfoot">
        <div className="flex-1" />
        <Button variant="ghost" onClick={onClose}>
          {t('cancel')}
        </Button>
        <Button
          variant="primary"
          onClick={() => void submit()}
          className={valid && !busy ? undefined : 'pointer-events-none opacity-50'}
        >
          <Icon name="plug" size={14} />
          {busy ? t('adding') : t('add')}
        </Button>
      </div>
    </>
  )
}

// ── edit dialog (url + headers; headers are write-only — blank keeps them) ─────
export function EditMcpProviderModal({
  provider,
  requestedHeader,
  onSaved,
  onClose
}: {
  provider: McpProviderDto
  /** A header a capability request asks for: the editor opens on it, with the stored names to re-enter beside it. */
  requestedHeader?: string
  /** Fired once the save went through, before the dialog closes. */
  onSaved?: () => void
  onClose: () => void
}) {
  const fid = useId()
  const t = useTranslations('Tools.mcp.edit')
  const { updateMcpProvider, saveSharing } = useConsoleData()
  const [url, setUrl] = useState(provider.url)
  // Start empty: the stored values are never returned, so a blank editor means
  // "keep the current headers". Adding rows REPLACES the whole set on save.
  // Header names are case-insensitive: a stored `x-api-key` is the requested `X-Api-Key`, kept as stored.
  const isRequested = (name: string) => !!requestedHeader && name.trim().toLowerCase() === requestedHeader.toLowerCase()
  const requestedName = provider.headerNames.find(isRequested) ?? requestedHeader
  const [headers, setHeaders] = useState<HeaderRow[]>(() =>
    requestedName
      ? [
          { name: requestedName, value: '' },
          ...provider.headerNames.filter((n) => !isRequested(n)).map((n) => ({ name: n, value: '' }))
        ]
      : []
  )
  const [replaceHeaders, setReplaceHeaders] = useState(requestedHeader !== undefined)
  const otherHeaders = requestedHeader ? provider.headerNames.filter((n) => !isRequested(n)) : []
  const [ui, setUi] = useState(provider.ui)
  const [sharing, setSharing] = useState<SharingValue>({
    visibility: provider.visibility,
    sharedWith: provider.sharedWith
  })
  const initialSharing = useRef<SharingValue>({ visibility: provider.visibility, sharedWith: provider.sharedWith })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  // A requested header is the point of this edit, and the save replaces the set: every kept row needs its value, so dropping one is removing its row.
  const requestedFilled =
    !requestedHeader ||
    (headers.some((r) => isRequested(r.name) && r.value.length > 0) &&
      headers.every((r) => !r.name.trim() || r.value.length > 0))
  const valid = !!url.trim() && requestedFilled

  const startEditingHeaders = () => {
    setReplaceHeaders(true)
    setHeaders([{ name: '', value: '' }])
  }

  const submit = async () => {
    if (!valid || busy) return
    setBusy(true)
    setErr(null)
    try {
      const contentChanged = url.trim() !== provider.url || replaceHeaders || ui !== provider.ui
      if (contentChanged) {
        await updateMcpProvider(provider.id, {
          // Name is the agent-binding key and there's no atomic rename yet
          // (renaming would orphan every agent's stored selection), so it's fixed
          // here — recreate under a new name to change it. (centralized-tool-management v1)
          ...(url.trim() !== provider.url ? { url: url.trim() } : {}),
          // Only touch headers when the user opted to replace them.
          ...(replaceHeaders ? { headers: cleanHeaders(headers) } : {}),
          // Sent only on a real change: flipping this re-homes the provider and renames its
          // tools, so an edit that did not touch it must not restate it.
          ...(ui !== provider.ui ? { ui } : {})
        })
      }
      // Sharing rides its own gated endpoint (canManageSharing).
      if (provider.canManageSharing && !sameSharing(sharing, initialSharing.current)) {
        await saveSharing('mcp', provider.id, sharing)
      }
      onSaved?.()
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  return (
    <>
      <DialogHeader icon="plug" tone="brand" onClose={onClose}>
        {t('title')}
      </DialogHeader>

      <div className="modalbody">
        <div className="flex flex-col gap-[14px]">
          <div className="fld">
            <label className="fldlbl" htmlFor={`${fid}-name`}>
              {t('name')}
            </label>
            <input id={`${fid}-name`} className="inp mn opacity-60" value={provider.name} readOnly disabled />
            <span className="mt-1 font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
              {t('nameLocked')}
            </span>
          </div>
          <div className="fld">
            <label className="fldlbl" htmlFor={`${fid}-url`}>
              {t('url')}
            </label>
            <input id={`${fid}-url`} className="inp mn" value={url} onChange={(e) => setUrl(e.target.value)} />
          </div>
          {provider.auth === 'oauth2' ? (
            <OauthConnectionField provider={provider} />
          ) : replaceHeaders ? (
            <>
              <HeadersEditor rows={headers} onChange={setHeaders} valuePlaceholder={t('newValuePlaceholder')} />
              {requestedHeader && (
                <div className="-mt-1 flex flex-col gap-1 font-sans text-[12px] font-normal leading-[1.5] text-(--text-secondary)">
                  <span>{t('requestedHeaderHint', { header: requestedHeader })}</span>
                  {otherHeaders.length > 0 && (
                    <span>{t('requestedHeaderOthers', { names: otherHeaders.join(', ') })}</span>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="fld">
              <span className="fldlbl">{t('headers')}</span>
              <div className="flex items-center justify-between gap-3 rounded-md border border-(--border-subtle) bg-(--surface-sunken) px-3 py-[11px]">
                <span className="font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
                  {provider.headerNames.length > 0
                    ? t('headersConfigured', {
                        count: provider.headerNames.length,
                        names: provider.headerNames.join(', ')
                      })
                    : t('noHeaders')}
                </span>
                <button
                  type="button"
                  onClick={startEditingHeaders}
                  className="inline-flex w-fit flex-none cursor-pointer items-center gap-[6px] border-0 bg-transparent p-0 font-sans text-[12.5px] font-medium leading-normal text-(--brand)"
                >
                  <Icon name="pencil" size={14} />
                  {t('replace')}
                </button>
              </div>
              <span className="mt-1 font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
                {t('replaceHint')}
              </span>
            </div>
          )}
          <McpAppsField checked={ui} onChange={setUi} disabled={!provider.canEdit} />
          <VisibilityField value={sharing} onChange={setSharing} disabled={!provider.canManageSharing} />
        </div>
        {err && <div className="mt-3 font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">{err}</div>}
      </div>

      <div className="modalfoot">
        <div className="flex-1" />
        <Button variant="ghost" onClick={onClose}>
          {t('cancel')}
        </Button>
        <Button
          variant="primary"
          onClick={() => void submit()}
          className={valid && !busy ? undefined : 'pointer-events-none opacity-50'}
        >
          {busy ? t('saving') : t('save')}
        </Button>
      </div>
    </>
  )
}

// ── edit connector dialog (open_connector only) ───────────────────────────────
// An open_connector row's url (the shared open-connector /mcp endpoint) and headers
// (the x-oomol-connector-* binding markers) are CP-managed — editing them would sever
// the connection. So instead of the url/headers editor, a connector connection edits
// its AUTH material, and the surface adapts to the connection's auth type:
//   • oauth2 → RECONNECT: re-run the sign-in popup to refresh the token.
//   • api_key / custom_credential → EDIT the stored credential and re-save it.
//   • no_auth → nothing to edit.
// Either way only the upstream auth material changes; the row/grant/binding stay put.
// The auth type comes from the catalog: a single-method service is definitive; a rare
// multi-method one is ambiguous (the row doesn't record which was used), so we let the
// user pick. Visibility stays editable regardless.
export function EditConnectorModal({ provider, onClose }: { provider: McpProviderDto; onClose: () => void }) {
  const fid = useId()
  const t = useTranslations('Tools.mcp.editConnector')
  const { reconnectConnectorConnection, saveSharing } = useConsoleData()
  const { data: catalog, error: catalogErr } = useSWR('connector-catalog', () => fetchConnectorCatalog(), {
    revalidateOnFocus: false
  })
  const cp = catalog?.providers.find((p) => p.service === provider.service)

  // Resolve the connection's auth method. One method ⇒ definitive; multiple ⇒ ambiguous,
  // so let the user pick (defaulting to the service's preferred method).
  const ambiguous = !!cp && cp.auth.length > 1
  const [picked, setPicked] = useState<ConnectorAuthDefinition['type'] | undefined>(undefined)
  const effectiveType = picked ?? (cp ? initialAuthType(cp) : undefined)
  const auth = cp?.auth.find((a) => a.type === effectiveType) ?? cp?.auth[0]
  const isOauth = auth?.type === 'oauth2'
  const isCredential = auth?.type === 'api_key' || auth?.type === 'custom_credential'
  const isNoAuth = auth?.type === 'no_auth'
  const fields = auth ? credentialFieldsFor(auth) : []
  const [values, setValues] = useState<Record<string, string>>({})

  const [sharing, setSharing] = useState<SharingValue>({
    visibility: provider.visibility,
    sharedWith: provider.sharedWith
  })
  const initialSharing = useRef<SharingValue>({ visibility: provider.visibility, sharedWith: provider.sharedWith })

  const [reconnecting, setReconnecting] = useState(false) // the oauth popup action
  const [status, setStatus] = useState<string | null>(null)
  const [saving, setSaving] = useState(false) // the footer save (credential + sharing)
  const [err, setErr] = useState<string | null>(null)

  const credsEntered = fields.some((f) => (values[f.key] ?? '').trim().length > 0)
  const requiredFilled = fields.filter((f) => f.required).every((f) => (values[f.key] ?? '').trim().length > 0)
  const sharingChanged = provider.canManageSharing && !sameSharing(sharing, initialSharing.current)

  const title = isOauth ? t('reconnectTitle') : auth?.type === 'api_key' ? t('editApiKeyTitle') : t('editTitle')

  // OAuth: re-run the authorization popup (its own action, independent of the footer).
  const reconnectOauth = async () => {
    if (!auth || reconnecting) return
    setReconnecting(true)
    setStatus(t('openingAuthorization'))
    try {
      const res = await reconnectConnectorConnection(provider.id, { authType: auth.type })
      if (res.authorizationUrl) {
        window.open(res.authorizationUrl, 'connectors_oauth', oauthPopupFeatures())
        setStatus(t('completeSignIn'))
      } else {
        setStatus(t('reconnectStartedNoAuth'))
      }
    } catch (e) {
      setStatus(e instanceof Error ? e.message : t('reconnectFailed'))
    } finally {
      setReconnecting(false)
    }
  }

  // Footer: re-save the credential (when new values were entered) then persist any
  // visibility change. A blank credential form with only a sharing change is allowed.
  const save = async () => {
    if (saving) return
    if (isCredential && credsEntered && !requiredFilled) {
      setErr(t('requiredFieldsError'))
      return
    }
    setSaving(true)
    setErr(null)
    try {
      if (auth && isCredential && credsEntered) {
        await reconnectConnectorConnection(provider.id, { authType: auth.type, values })
      }
      if (sharingChanged) await saveSharing('mcp', provider.id, sharing)
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      setSaving(false)
    }
  }

  const hint = isOauth ? t('hintOauth') : isCredential ? t('hintCredential') : t('hintDefault')

  return (
    <>
      <DialogHeader icon="plug" tone="brand" onClose={onClose}>
        {title}
      </DialogHeader>

      <div className="modalbody">
        <div className="flex flex-col gap-[14px]">
          <div className="fld">
            <label className="fldlbl" htmlFor={`${fid}-connection`}>
              {t('connection')}
            </label>
            <input id={`${fid}-connection`} className="inp mn opacity-60" value={provider.name} readOnly disabled />
            <span className="mt-1 font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
              {provider.service
                ? t('openConnectorService', { service: provider.service })
                : t('openConnectorConnection')}{' '}
              — {hint}
            </span>
          </div>

          {catalogErr ? (
            <div className="flex items-start gap-[9px] rounded-md border border-(--border-subtle) bg-(--surface-sunken) px-3 py-[11px]">
              <Icon
                name="triangle-exclamation-point"
                size={15}
                color="var(--status-error)"
                className="mt-[1px] flex-none"
              />
              <span className="font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
                {t('catalogLoadError')}
              </span>
            </div>
          ) : !catalog ? (
            <LoadingState size={20} padding={16} />
          ) : !cp || !auth ? (
            <div className="flex items-start gap-[9px] rounded-md border border-(--border-subtle) bg-(--surface-sunken) px-3 py-[11px]">
              <Icon
                name="triangle-exclamation-point"
                size={15}
                color="var(--text-tertiary)"
                className="mt-[1px] flex-none"
              />
              <span className="font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
                {t('catalogMissing')}
              </span>
            </div>
          ) : (
            <div className="fld">
              <span className="fldlbl">{isOauth ? t('authorizationLabel') : t('credentialLabel')}</span>
              {ambiguous && (
                <div className="mb-1 flex gap-1 rounded-[8px] bg-(--surface-sunken) p-[3px]">
                  {cp.auth.map((a) => (
                    <button
                      key={a.type}
                      type="button"
                      onClick={() => setPicked(a.type)}
                      className={`flex-1 cursor-pointer rounded-[6px] border-0 px-3 py-[6px] font-sans text-[12.5px] font-medium leading-normal ${
                        a.type === auth.type
                          ? 'bg-(--surface-card) text-(--text-primary) shadow-(--shadow-sm)'
                          : 'bg-transparent text-(--text-secondary)'
                      }`}
                    >
                      {t(`authTypes.${a.type}`)}
                    </button>
                  ))}
                </div>
              )}

              {isNoAuth ? (
                <div className="flex items-start gap-[9px] rounded-md border border-(--border-subtle) bg-(--surface-sunken) px-3 py-[11px]">
                  <Icon
                    name="circle-check"
                    size={15}
                    color="var(--status-online-text)"
                    className="mt-[1px] flex-none"
                  />
                  <span className="font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
                    {t('noAuthNote')}
                  </span>
                </div>
              ) : isOauth ? (
                <div className="flex flex-col gap-[12px]">
                  <div className="flex items-start gap-[9px] rounded-md border border-(--border-subtle) bg-(--surface-sunken) px-3 py-[11px]">
                    <Icon name="shield-check" size={15} color="var(--brand)" className="mt-[1px] flex-none" />
                    <span className="font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
                      {t('signInAgain', { name: cp.displayName })}
                    </span>
                  </div>
                  <div>
                    <Button
                      variant="secondary"
                      onClick={() => void reconnectOauth()}
                      className={reconnecting ? 'pointer-events-none opacity-50' : undefined}
                    >
                      <Icon name="external-link" size={14} />
                      {reconnecting ? t('reconnecting') : t('reconnectButton', { name: cp.displayName })}
                    </Button>
                  </div>
                  {status && (
                    <div className="font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
                      {status}
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-col gap-[12px]">
                  {fields.map((f) => (
                    <ConnectorCredentialInput
                      key={f.key}
                      field={f}
                      value={values[f.key] ?? ''}
                      onChange={(v) => setValues((cur) => ({ ...cur, [f.key]: v }))}
                    />
                  ))}
                  <span className="font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
                    {t('keepCurrentValue')}
                  </span>
                </div>
              )}
            </div>
          )}

          <VisibilityField value={sharing} onChange={setSharing} disabled={!provider.canManageSharing} />
        </div>
        {err && <div className="mt-3 font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">{err}</div>}
      </div>

      <div className="modalfoot">
        <div className="flex-1" />
        <Button variant="ghost" onClick={onClose}>
          {t('cancel')}
        </Button>
        <Button
          variant="primary"
          onClick={() => void save()}
          className={saving ? 'pointer-events-none opacity-50' : undefined}
        >
          {saving ? t('saving') : isCredential && credsEntered ? t('save') : t('done')}
        </Button>
      </div>
    </>
  )
}

// One credential field for the connector credential form (mirrors ConnectorsModal's CredentialInput).
function ConnectorCredentialInput({
  field,
  value,
  onChange
}: {
  field: CredentialField
  value: string
  onChange: (value: string) => void
}) {
  return (
    <label className="fld">
      <span className="fldlbl">{field.label}</span>
      {field.inputType === 'textarea' || field.inputType === 'json' ? (
        <textarea
          className="inp mn min-h-24 resize-y text-xs leading-relaxed"
          value={value}
          placeholder={field.placeholder}
          onChange={(e) => onChange(e.target.value)}
          spellCheck={false}
        />
      ) : (
        <input
          className="inp"
          type={field.secret ? 'password' : 'text'}
          placeholder={field.placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {field.description && (
        <span className="mt-1 font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
          {field.description}
        </span>
      )}
    </label>
  )
}

/** Open the CP's authorization funnel in a popup, which ends on MCP_OAUTH_RETURN_PATH and posts its outcome back here. */
async function beginProviderOauth(
  providerId: string,
  client: { clientId?: string; clientSecret?: string } = {}
): Promise<void> {
  const { url } = await startMcpProviderOauth(providerId, {
    returnPath: MCP_OAUTH_RETURN_PATH,
    ...client
  })
  window.open(url, 'mcp_provider_oauth', oauthPopupFeatures())
}

// Centered OAuth popup window features (mirrors ConnectorsModal.oauthPopupFeatures).
function oauthPopupFeatures(): string {
  const width = 520
  const height = 720
  const left = Math.round(window.screenX + (window.outerWidth - width) / 2)
  const top = Math.round(window.screenY + (window.outerHeight - height) / 2)
  return `popup=yes,width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes`
}

// ── delete confirm ─────────────────────────────────────────────────────────────
function DeleteMcpProviderModal({ provider, onClose }: { provider: McpProviderDto; onClose: () => void }) {
  const t = useTranslations('Tools.mcp.delete')
  const { deleteMcpProvider } = useConsoleData()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const onDelete = async () => {
    if (busy) return
    setBusy(true)
    setErr(null)
    try {
      await deleteMcpProvider(provider.id)
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  return (
    <>
      <DialogHeader icon="trash" tone="danger" onClose={onClose}>
        {t('title')}
      </DialogHeader>
      <div className="modalbody">
        <p className="m-0 font-sans text-[13.5px] font-normal leading-[1.6] text-(--text-secondary)">
          {t.rich('body', { name: () => <span className="mono text-(--text-primary)">{provider.name}</span> })}
        </p>
        {err && (
          <div className="mt-[10px] font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">{err}</div>
        )}
      </div>
      <div className="modalfoot">
        <div className="flex-1" />
        <Button variant="ghost" onClick={onClose}>
          {t('cancel')}
        </Button>
        <Button
          variant="danger"
          onClick={() => void onDelete()}
          className={busy ? 'pointer-events-none opacity-50' : undefined}
        >
          <Icon name="trash" size={15} />
          {busy ? t('deleting') : t('delete')}
        </Button>
      </div>
    </>
  )
}
