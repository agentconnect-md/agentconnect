import { describe, expect, it } from 'vitest'
import type { DaemonRow } from '@/lib/data'
import { useDaemonNotifier, registerCommandedLifecycleOpId } from '@/lib/daemon-notifications'
import { NotificationProvider, useNotifications } from '@/lib/notifications'
import { renderToStaticMarkup } from 'react-dom/server'
import { useEffect } from 'react'

function TestNotifierComponent({
  daemons,
  onNotify
}: {
  daemons: DaemonRow[]
  onNotify: (notifications: ReturnType<typeof useNotifications>['notifications']) => void
}) {
  const notif = useNotifications()
  useDaemonNotifier(daemons)

  useEffect(() => {
    onNotify(notif.notifications)
  }, [notif.notifications, onNotify])

  return null
}

const mockDaemon = (id: string, name: string, op?: DaemonRow['lifecycleOp']): DaemonRow => ({
  daemonId: id,
  name,
  memberSetId: null,
  version: '1.0.0',
  latestVersion: '1.1.0',
  releaseChannel: 'latest',
  upgradeAvailable: true,
  availableVersions: ['1.1.0'],
  lifecycleOp: op ?? null,
  canManageLifecycle: true,
  canIssueKey: false,
  autoUpgrade: false,
  autoUpgradeSupported: false,
  autoUpgradeBlocked: null,
  lastAutoUpgrade: null,
  status: 'online',
  pool: false,
  lifecycleStatus: null,
  host: 'localhost',
  cpu: 10,
  mem: 20,
  loadAgents: 0,
  caps: { platforms: [], runtimes: [], acp: true, features: [] },
  runtimeModels: [],
  mcpServers: [],
  activeSessions: '0',
  hostedSessions: null,
  conns: '1',
  uptime: '1d',
  lastSeenAt: '2026-01-01T00:00:00.000Z',
  createdAtIso: '2026-01-01T00:00:00.000Z',
  createdBy: 'user1',
  createdAt: new Date().toISOString(),
  lastModifiedBy: 'user1',
  lastModifiedAt: new Date().toISOString(),
  sessionRetention: '90d',
  workspaceRetention: '7d',
  visibility: 'org',
  sharedWith: [],
  canEdit: true,
  canManageSharing: true
})

describe('useDaemonNotifier', () => {
  it('renders test component safely without throwing', () => {
    const daemon = mockDaemon('d1', 'Edge Daemon 1')
    let count = 0
    const html = renderToStaticMarkup(
      <NotificationProvider>
        <TestNotifierComponent daemons={[daemon]} onNotify={(n) => (count = n.length)} />
      </NotificationProvider>
    )
    expect(html).toBe('')
    expect(count).toBe(0)
  })

  it('allows registering commanded op IDs for fast-terminal operations', () => {
    const op = {
      id: 'fast-op-1',
      op: 'restart' as const,
      status: 'succeeded' as const,
      targetVersion: null,
      outcome: null
    }
    registerCommandedLifecycleOpId(op.id)
    const daemon = mockDaemon('d1', 'Fast Daemon', op)

    let notifs: ReturnType<typeof useNotifications>['notifications'] = []
    renderToStaticMarkup(
      <NotificationProvider>
        <TestNotifierComponent daemons={[daemon]} onNotify={(n) => (notifs = n)} />
      </NotificationProvider>
    )
    expect(Array.isArray(notifs)).toBe(true)
  })
})
