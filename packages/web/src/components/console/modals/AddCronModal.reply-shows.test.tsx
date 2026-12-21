// @vitest-environment happy-dom
// A schedule offers to show its reply in its post only where the target's platform can edit that post.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { CronDto } from '@/lib/api'

const agent = (id: string, canEdit: boolean) => ({
  id,
  name: id,
  displayName: null,
  icon: null,
  runtime: 'claude',
  canEdit,
  canManageSharing: canEdit
})

vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: { id: 'user-1' } }) }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [agent('acme-editor', true), agent('acme-chat', false)],
    integrations: [],
    members: [],
    serviceAccounts: [],
    saveCron: vi.fn(),
    saveSharing: vi.fn()
  })
}))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
// The form's background lookups stay pending; nothing here depends on them.
vi.stubGlobal(
  'fetch',
  vi.fn(() => new Promise<Response>(() => undefined))
)

const AddCronModal = (await import('./AddCronModal')).default

let root: Root | undefined
let host: HTMLDivElement | undefined

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  host?.remove()
  root = undefined
})

async function open(cron?: CronDto) {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(<AddCronModal cron={cron ?? null} onClose={() => undefined} />))
}

const cron = (targetPlatform: string): CronDto => ({
  id: 'cron-1',
  orgId: 'org-1',
  agentId: 'acme-editor',
  name: 'Morning brief',
  schedule: '0 9 * * 1',
  timezone: 'UTC',
  targetPlatform,
  targetChannel: 'C1',
  targetIntegrationId: null,
  trigger: 'Write the brief',
  enabled: true,
  until: null,
  lastRunAt: null,
  createdBy: null,
  createdAt: '2026-01-01T00:00:00Z',
  lastModifiedBy: null,
  lastModifiedAt: '2026-01-01T00:00:00Z',
  visibility: 'org',
  sharedWith: [],
  canEdit: true,
  canManageSharing: true,
  replyInAnchor: true
})

const offersReplyInPost = () => !!host!.querySelector('[aria-label="Reply shows"]')

it('offers the choice for a Slack target', async () => {
  const slackCron = cron('slack')

  await open(slackCron)

  expect(offersReplyInPost()).toBe(true)
})

it('hides the choice for a target whose platform cannot edit the post', async () => {
  const mattermostCron = cron('mattermost')

  await open(mattermostCron)

  expect(offersReplyInPost()).toBe(false)
})
