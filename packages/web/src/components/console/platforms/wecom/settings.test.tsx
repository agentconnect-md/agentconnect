// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type BotDto } from '@/lib/api'
import type { WeComApp, WeComArchive, WeComArchiveStatus } from './api'

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  fetchArchive: vi.fn(),
  saveArchive: vi.fn(),
  clearArchive: vi.fn(),
  fetchApp: vi.fn(),
  saveApp: vi.fn(),
  clearApp: vi.fn(),
  role: 'owner' as string
}))

vi.mock('./api', () => ({
  replaceWeComBotSecret: mocks.replace,
  fetchWeComArchive: mocks.fetchArchive,
  saveWeComArchive: mocks.saveArchive,
  clearWeComArchive: mocks.clearArchive,
  fetchWeComApp: mocks.fetchApp,
  saveWeComApp: mocks.saveApp,
  clearWeComApp: mocks.clearApp,
  weComAppPath: (botId: string, orgId: string) => `/orgs/${orgId}/bots/${botId}/wecom/app`,
  weComArchivePath: (botId: string, orgId: string) => `/orgs/${orgId}/bots/${botId}/wecom/archive`
}))

vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-1' }, myRole: mocks.role })
}))

import { WeComAgentCardSettings, weComSettingsFragments } from './settings'

function bot(over: Partial<BotDto> = {}): BotDto {
  return {
    id: 'bot-1',
    name: 'WeCom · aibot-example',
    platform: 'wecom',
    prebuilt: false,
    slackAppId: null,
    discordAppId: null,
    createdBy: null,
    transport: 'socket',
    shareable: false,
    inUseByAgentId: 'agent-a',
    agentIds: ['agent-a'],
    lastUsedAt: null,
    freedFromAgent: null,
    createdAt: '2026-11-11T00:00:00.000Z',
    ...over
  }
}

const SERVER = 'https://archive.example.test'

const EMPTY: WeComArchive = { serverUrl: null, tokenSet: false, notes: null, status: null }

function status(over: Partial<WeComArchiveStatus> = {}): WeComArchiveStatus {
  return {
    checkedAt: '2026-12-02T08:16:00.000Z',
    failure: null,
    state: 'pulling',
    lastPulledAt: '2026-12-02T08:15:30.123Z',
    errorCode: null,
    gap: null,
    egressAddresses: [],
    ...over
  }
}

const archive = (over: Partial<WeComArchive> = {}): WeComArchive => ({
  serverUrl: SERVER,
  tokenSet: true,
  notes: { enabled: true, quietMinutes: 30 },
  status: status(),
  ...over
})

const { CardProvider, RowActions } = weComSettingsFragments.lifecycleActions!
const CardNotice = weComSettingsFragments.lifecycleActions!.CardNotice!
const RowSettings = weComSettingsFragments.botCard!.RowSettings!

let host: HTMLDivElement
let root: Root

async function render(row: BotDto, canWrite = true): Promise<void> {
  await act(async () =>
    root.render(
      <CardProvider>
        <RowActions bot={row} canWrite={canWrite} />
        <CardNotice bot={row} />
      </CardProvider>
    )
  )
}

async function flush(): Promise<void> {
  await act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0)
    else await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function renderArchive(saved: WeComArchive, role = 'owner'): Promise<void> {
  mocks.role = role
  mocks.fetchArchive.mockResolvedValue(saved)
  await act(async () =>
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <RowSettings bot={bot()} canWrite={role !== 'viewer'} />
      </SWRConfig>
    )
  )
  await flush()
  await expand()
}

const disclosure = () => host.querySelector<HTMLButtonElement>('[data-wecom-advanced] > button')

/** Open the Advanced section, collapsed by default. */
async function expand(): Promise<void> {
  const header = disclosure()
  if (header?.getAttribute('aria-expanded') === 'false') await click(header)
}

const buttonWith = (label: string, scope: ParentNode = document.body) =>
  [...scope.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
/** The innermost dialog with this title; a confirmation portals to the body. */
const confirmation = (title: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].filter((d) => d.textContent?.includes(title)).at(-1)

const inputs = () => [...host.querySelectorAll<HTMLInputElement>('input')]
const addressInput = () => inputs()[0]!
const tokenInput = () => inputs()[1]!
const dialog = () => document.body.querySelector('[role="dialog"]')
// The error that describes the invalid field.
const fieldError = () => {
  const ids = host.querySelector('[aria-invalid="true"]')?.getAttribute('aria-describedby')?.split(' ') ?? []
  return ids.length ? document.getElementById(ids[ids.length - 1]!)?.textContent : undefined
}
const statusLine = () => host.querySelector('p[role="status"]')?.textContent

async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function click(button: HTMLButtonElement | undefined): Promise<void> {
  expect(button).toBeDefined()
  await act(async () => button!.click())
  await flush()
}

async function typeSecret(value: string): Promise<void> {
  await type(host.querySelector<HTMLInputElement>('input')!, value)
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  mocks.replace.mockReset().mockResolvedValue(undefined)
  mocks.fetchArchive.mockReset()
  mocks.saveArchive.mockReset()
  mocks.clearArchive.mockReset()
  // Each describe renders one section: the other one never loads.
  mocks.fetchApp.mockReset().mockReturnValue(new Promise(() => {}))
  mocks.saveApp.mockReset()
  mocks.clearApp.mockReset()
  mocks.role = 'owner'
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.useRealTimers()
})

describe('WeCom bot settings', () => {
  it('offers no secret replacement to a member who cannot write', async () => {
    await render(bot(), false)
    expect(buttonWith('Replace secret')).toBeUndefined()
  })

  it('says plainly that the new Secret is not tested and that the bot reconnects with it', async () => {
    await render(bot())
    await act(async () => buttonWith('Replace secret')!.click())
    expect(host.textContent).toContain('AgentConnect doesn’t verify the new Secret')
    expect(host.textContent).toContain('to avoid disconnecting the running bot')
    expect(host.textContent).toContain('It will reconnect automatically')
    expect(host.querySelector('input')!.type).toBe('password')
    // Nothing is checked, so the button never claims to be checking.
    expect(buttonWith('Checking')).toBeUndefined()
  })

  it('saves the trimmed Secret for this bot and confirms the reconnect', async () => {
    await render(bot())
    await act(async () => buttonWith('Replace secret')!.click())
    await typeSecret(' secret-placeholder ')
    await act(async () => buttonWith('Save')!.click())
    expect(mocks.replace).toHaveBeenCalledWith('bot-1', 'secret-placeholder')
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Secret saved. The bot reconnects with it.')
    expect(host.querySelector('input')!.value).toBe('')
  })

  it('shows the Control Plane’s refusal and keeps the form open', async () => {
    mocks.replace.mockRejectedValue(new Error('WeCom bot not found.'))
    await render(bot())
    await act(async () => buttonWith('Replace secret')!.click())
    await typeSecret('secret-placeholder')
    await act(async () => buttonWith('Save')!.click())
    expect(host.querySelector('[role="status"]')?.textContent).toBe('WeCom bot not found.')
    expect(host.querySelector('input')).not.toBeNull()
  })
})

describe('WeCom conversation archive settings', () => {
  it('reads the archive of this bot in the active organization', async () => {
    await renderArchive(EMPTY)
    expect(mocks.fetchArchive).toHaveBeenCalledWith('/orgs/org-1/bots/bot-1/wecom/archive')
    // No archive, no Notes.
    expect(host.querySelector('[role="switch"]')).toBeNull()
  })

  it('shows a non-owner nothing while no archive server is set', async () => {
    await renderArchive(EMPTY, 'admin')
    expect(host.textContent).toBe('')
  })

  it('shows a non-owner the address and status once set, with no controls', async () => {
    await renderArchive(archive(), 'member')
    expect(host.textContent).toContain('Conversation archive')
    expect(host.textContent).toContain(SERVER)
    expect(host.textContent).toContain('Pulling')
    expect(host.querySelector('input')).toBeNull()
    // The section's header and the info hint are the only controls.
    const controls = [...host.querySelectorAll('button')].filter(
      (b) => !b.getAttribute('aria-label')?.startsWith('About ')
    )
    expect(controls).toEqual([disclosure()])
  })

  it('has the owner confirm the first save once, then saves both fields', async () => {
    await renderArchive(EMPTY)
    expect(buttonWith('Remove', host)).toBeUndefined()
    await type(addressInput(), ` ${SERVER} `)
    expect(buttonWith('Save', host)!.disabled).toBe(true)
    await type(tokenInput(), ' token-placeholder ')

    await click(buttonWith('Save', host))
    expect(dialog()?.textContent).toContain('Connect the conversation archive?')
    expect(dialog()?.textContent).toContain('read every archived conversation')
    expect(dialog()?.textContent).toContain('visible to whoever can see the schedule.')
    // Only a chat whose access is synced keeps its own audience; any other takes the schedule's.
    expect(dialog()?.textContent).toContain(
      'A run delivered into a chat whose access the organization syncs is visible to whoever can see that chat’s sessions instead.'
    )
    expect(dialog()?.textContent).not.toContain('members.')
    await click(buttonWith('Cancel'))
    expect(dialog()).toBeNull()
    expect(mocks.saveArchive).not.toHaveBeenCalled()

    mocks.saveArchive.mockResolvedValue(archive({ status: null }))
    await click(buttonWith('Save', host))
    await click(buttonWith('Connect'))
    expect(mocks.saveArchive).toHaveBeenCalledWith('bot-1', { serverUrl: SERVER, token: 'token-placeholder' })
    expect(statusLine()).toBe('Archive server saved.')
    expect(tokenInput().value).toBe('')
    expect(tokenInput().placeholder).toBe('Saved · enter a new one to replace it')
    expect(host.textContent).toContain('Not checked yet')

    // Replacing the token later needs no confirmation.
    await type(tokenInput(), 'token-placeholder-2')
    await click(buttonWith('Save', host))
    expect(dialog()).toBeNull()
    expect(mocks.saveArchive).toHaveBeenLastCalledWith('bot-1', { serverUrl: SERVER, token: 'token-placeholder-2' })
  })

  it('shows a refused address on its field, and a retry is not confirmed again', async () => {
    mocks.saveArchive.mockRejectedValueOnce(
      new ApiError('This archive server address is not allowed.', 400, 'WECOM_ARCHIVE_SERVER_URL_INVALID')
    )
    await renderArchive(EMPTY)
    await type(addressInput(), 'http://169.254.169.254')
    await type(tokenInput(), 'token-placeholder')
    await click(buttonWith('Save', host))
    await click(buttonWith('Connect'))
    expect(fieldError()).toBe('This archive server address is not allowed.')
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('This archive server address is not allowed.')
    expect(addressInput().getAttribute('aria-invalid')).toBe('true')
    expect(tokenInput().value).toBe('')

    mocks.saveArchive.mockResolvedValue(archive())
    await type(addressInput(), SERVER)
    await type(tokenInput(), 'token-placeholder')
    await click(buttonWith('Save', host))
    expect(dialog()).toBeNull()
    expect(mocks.saveArchive).toHaveBeenLastCalledWith('bot-1', { serverUrl: SERVER, token: 'token-placeholder' })
    expect(fieldError()).toBeUndefined()
  })

  it('needs the token again for a new address', async () => {
    await renderArchive(archive())
    expect(addressInput().value).toBe(SERVER)
    expect(buttonWith('Save', host)!.disabled).toBe(true)

    await type(addressInput(), 'https://archive-2.example.test')
    expect(tokenInput().placeholder).toBe('Required again for a new address')
    expect(buttonWith('Save', host)!.disabled).toBe(true)

    // Should the address change elsewhere first, the Control Plane's refusal lands on the token field.
    mocks.saveArchive.mockRejectedValueOnce(
      new ApiError('Enter the access token.', 400, 'WECOM_ARCHIVE_TOKEN_REQUIRED')
    )
    await type(tokenInput(), 'token-placeholder')
    await click(buttonWith('Save', host))
    expect(dialog()).toBeNull()
    expect(fieldError()).toBe('Enter the access token again for this address.')

    mocks.saveArchive.mockResolvedValue(archive({ serverUrl: 'https://archive-2.example.test', status: null }))
    await type(tokenInput(), 'token-placeholder')
    await click(buttonWith('Save', host))
    expect(mocks.saveArchive).toHaveBeenLastCalledWith('bot-1', {
      serverUrl: 'https://archive-2.example.test',
      token: 'token-placeholder'
    })
    expect(tokenInput().placeholder).toBe('Saved · enter a new one to replace it')
  })

  it('re-reads a missing status for two minutes after a save, then stops', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await renderArchive(archive({ status: null }))
    expect(mocks.fetchArchive).toHaveBeenCalledTimes(1)
    await act(async () => vi.advanceTimersByTimeAsync(5_000))
    expect(mocks.fetchArchive).toHaveBeenCalledTimes(2)
    await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000))
    const settled = mocks.fetchArchive.mock.calls.length
    expect(settled).toBeLessThanOrEqual(26)
    await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000))
    expect(mocks.fetchArchive).toHaveBeenCalledTimes(settled)

    // A save waits afresh for its own status.
    mocks.saveArchive.mockResolvedValue(archive({ status: null }))
    await type(tokenInput(), 'token-placeholder')
    await click(buttonWith('Save', host))
    expect(mocks.saveArchive).toHaveBeenCalledTimes(1)
    await act(async () => vi.advanceTimersByTimeAsync(5_000))
    expect(mocks.fetchArchive).toHaveBeenCalledTimes(settled + 1)
  })

  it('offers the Notes switch and interval only once an archive is set, saved through the archive', async () => {
    await renderArchive(archive())
    const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!
    const interval = () => host.querySelector<HTMLSelectElement>('select')
    expect(toggle().getAttribute('aria-checked')).toBe('true')
    expect(interval()?.value).toBe('30')

    mocks.saveArchive.mockResolvedValue(archive({ notes: { enabled: true, quietMinutes: 240 } }))
    await act(async () => {
      interval()!.value = '240'
      interval()!.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()
    expect(mocks.saveArchive).toHaveBeenLastCalledWith('bot-1', {
      serverUrl: SERVER,
      notes: { enabled: true, quietMinutes: 240 }
    })
    expect(interval()?.value).toBe('240')

    mocks.saveArchive.mockResolvedValue(archive({ notes: { enabled: false, quietMinutes: 240 } }))
    await click(toggle())
    expect(mocks.saveArchive).toHaveBeenLastCalledWith('bot-1', {
      serverUrl: SERVER,
      notes: { enabled: false, quietMinutes: 240 }
    })
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    expect(interval()).toBeNull()
  })

  it('removes the address and token after the owner confirms', async () => {
    mocks.clearArchive.mockResolvedValue(EMPTY)
    await renderArchive(archive())
    await click(buttonWith('Remove', host))
    const asking = () => confirmation('Remove the archive server?')
    expect(asking()?.textContent).toContain('Its address and access token are removed from this bot.')
    await click(buttonWith('Cancel', asking()!))
    expect(asking()).toBeUndefined()
    expect(mocks.clearArchive).not.toHaveBeenCalled()

    await click(buttonWith('Remove', host))
    await click(buttonWith('Remove', asking()!))
    expect(mocks.clearArchive).toHaveBeenCalledWith('bot-1')
    expect(statusLine()).toBe('Archive server removed.')
    expect(addressInput().value).toBe('')
    expect(buttonWith('Remove', host)).toBeUndefined()
    expect(host.textContent).not.toContain('Status')
  })

  it.each([
    ['no report yet', null, ['Not checked yet'], ['Last successful pull']],
    [
      'an unreachable server',
      status({ failure: 'unreachable', state: null, lastPulledAt: null }),
      ['Archive server unreachable'],
      ['Last successful pull']
    ],
    [
      'a rejected token',
      status({ failure: 'unauthorized', state: null, lastPulledAt: null }),
      ['Access token rejected'],
      []
    ],
    [
      'a refused address',
      status({ failure: 'address_refused', state: null, lastPulledAt: null }),
      ['Address not allowed'],
      []
    ],
    [
      'an answer outside the contract',
      status({ failure: 'invalid_response', state: null, lastPulledAt: null }),
      ['Unexpected response from the archive server'],
      []
    ],
    ['a pulling server', status(), ['Pulling', 'Last successful pull', '2026'], ['None yet', 'Possible gap']],
    ['no pull yet', status({ lastPulledAt: null }), ['Pulling', 'None yet'], []],
    [
      'an egress address WeCom does not trust',
      status({ state: 'failing', errorCode: 'ip_not_allowed', egressAddresses: ['203.0.113.7', '198.51.100.4'] }),
      ['Egress IP not trusted in WeCom', 'Trusted IPs to list in WeCom', '203.0.113.7, 198.51.100.4'],
      ['Pulling']
    ],
    [
      'a rejected archive Secret',
      status({ state: 'failing', errorCode: 'secret_rejected' }),
      ['WeCom rejected the archive Secret'],
      []
    ],
    [
      'a missing key version',
      status({ state: 'failing', errorCode: 'key_version_missing' }),
      ['Private key missing for a key version'],
      []
    ],
    [
      'an unavailable SDK',
      status({ state: 'failing', errorCode: 'sdk_unavailable' }),
      ['WeCom archive SDK unavailable'],
      []
    ],
    ['a failed pull', status({ state: 'failing', errorCode: 'pull_failed' }), ['Pull from WeCom failed'], []],
    [
      'a code the console does not name',
      status({ state: 'failing', errorCode: 'quota_exceeded' }),
      ['quota_exceeded'],
      []
    ],
    [
      'a gap',
      status({ gap: { from: '2026-11-20T00:00:00.000Z', to: '2026-11-27T00:00:00.000Z' } }),
      ['Possible gap', '–'],
      []
    ]
  ] as const)('shows the status for %s', async (_, reported, shown, hidden) => {
    await renderArchive(archive({ status: reported }), 'member')
    for (const text of shown) expect(host.textContent).toContain(text)
    for (const text of hidden) expect(host.textContent).not.toContain(text)
  })
})

describe('WeCom app settings', () => {
  const CORP = 'ww-example-corp'
  const app = (over: Partial<WeComApp> = {}): WeComApp => ({
    corpId: CORP,
    secretSet: true,
    status: { checkedAt: '2026-12-02T08:16:00.000Z', status: 'ok' },
    ...over
  })

  async function renderApp(saved: WeComApp, role = 'owner'): Promise<void> {
    mocks.role = role
    mocks.fetchApp.mockResolvedValue(saved)
    mocks.fetchArchive.mockReturnValue(new Promise(() => {}))
    await act(async () =>
      root.render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <RowSettings bot={bot()} canWrite={role !== 'viewer'} />
        </SWRConfig>
      )
    )
    await flush()
    await expand()
  }

  const corpInput = () => inputs()[0]!
  const secretInput = () => inputs()[1]!

  it('reads this bot’s app and shows the stored state', async () => {
    await renderApp(app())
    expect(mocks.fetchApp).toHaveBeenCalledWith('/orgs/org-1/bots/bot-1/wecom/app')
    expect(host.textContent).toContain('WeCom app')
    expect(corpInput().value).toBe(CORP)
    expect(secretInput().value).toBe('')
    expect(secretInput().placeholder).toBe('Saved · enter a new one to replace it')
    expect(host.textContent).toContain('Connected')
  })

  it('saves the trimmed enterprise ID and secret', async () => {
    mocks.saveApp.mockResolvedValue(app({ status: null }))
    await renderApp({ corpId: null, secretSet: false, status: null })
    expect(buttonWith('Remove', host)).toBeUndefined()
    await type(corpInput(), ` ${CORP} `)
    expect(buttonWith('Save', host)!.disabled).toBe(true)
    await type(secretInput(), ' secret-placeholder ')
    await click(buttonWith('Save', host))
    expect(mocks.saveApp).toHaveBeenCalledWith('bot-1', { corpId: CORP, secret: 'secret-placeholder' })
    expect(statusLine()).toBe('WeCom app saved.')
    expect(secretInput().value).toBe('')
    expect(host.textContent).toContain('Not checked yet')
  })

  it('needs the secret again for a new enterprise ID', async () => {
    await renderApp(app())
    await type(corpInput(), 'ww-example-other')
    expect(secretInput().placeholder).toBe('Required again for a new enterprise ID')
    expect(buttonWith('Save', host)!.disabled).toBe(true)

    mocks.saveApp.mockRejectedValueOnce(new ApiError('Enter the app secret.', 400, 'WECOM_APP_SECRET_REQUIRED'))
    await type(secretInput(), 'secret-placeholder')
    await click(buttonWith('Save', host))
    expect(fieldError()).toBe('Enter the app secret again for this enterprise ID.')
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Enter the app secret again for this enterprise ID.')
  })

  it('removes the credential after the owner confirms', async () => {
    mocks.clearApp.mockResolvedValue({ corpId: null, secretSet: false, status: null })
    await renderApp(app())
    const asking = () => confirmation('Remove the app credentials?')
    await click(buttonWith('Remove', host))
    expect(asking()?.textContent).toContain('from this bot')
    await click(buttonWith('Cancel', asking()!))
    expect(mocks.clearApp).not.toHaveBeenCalled()
    await click(buttonWith('Remove', host))
    await click(buttonWith('Remove', asking()!))
    expect(mocks.clearApp).toHaveBeenCalledWith('bot-1')
    expect(statusLine()).toBe('WeCom app removed.')
    expect(corpInput().value).toBe('')
    expect(host.textContent).not.toContain('Status')
  })

  it.each([
    ['ok', 'Connected · '],
    ['secret_rejected', 'Wrong enterprise ID or app secret'],
    ['ip_not_allowed', 'This daemon’s address is not on the app’s trusted IP list'],
    ['unreachable', 'Could not reach WeCom'],
    ['wecom_60020', 'wecom_60020']
  ])('shows the status %s', async (code, shown) => {
    await renderApp(app({ status: { checkedAt: '2026-12-02T08:16:00.000Z', status: code } }))
    expect(host.textContent).toContain(shown)
  })

  it('is not read for a non-owner, whom the Control Plane refuses', async () => {
    await renderApp(app(), 'admin')
    expect(mocks.fetchApp).not.toHaveBeenCalled()
    expect(host.textContent).toBe('')
  })
})

describe('WeCom Advanced section', () => {
  async function renderBoth(saved: { archive: WeComArchive; app: WeComApp }, agentCard = false): Promise<void> {
    mocks.fetchArchive.mockResolvedValue(saved.archive)
    mocks.fetchApp.mockResolvedValue(saved.app)
    await act(async () =>
      root.render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          {agentCard ? (
            <WeComAgentCardSettings integration={{ botId: 'bot-1' } as never} padX={16} />
          ) : (
            <RowSettings bot={bot()} canWrite />
          )}
        </SWRConfig>
      )
    )
    await flush()
  }

  const NONE: WeComApp = { corpId: null, secretSet: false, status: null }

  it('starts collapsed, then shows the archive server and the app together', async () => {
    await renderBoth({ archive: EMPTY, app: NONE })
    expect(disclosure()?.textContent).toBe('Advanced')
    expect(disclosure()?.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('input')).toBeNull()
    await expand()
    expect(host.textContent).toContain('Conversation archive')
    expect(host.textContent).toContain('WeCom app')
    expect(inputs()).toHaveLength(4)
  })

  it('names what is already set on the collapsed header', async () => {
    await renderBoth({ archive: archive(), app: { corpId: 'ww-example-corp', secretSet: true, status: null } })
    expect(disclosure()?.getAttribute('aria-expanded')).toBe('false')
    expect(disclosure()?.textContent).toContain('Archive server set · App set')
  })

  it('explains each part behind its info button', async () => {
    await renderBoth({ archive: EMPTY, app: NONE })
    await expand()
    // Each info button is described by a hidden copy of its hint.
    const tips = [...host.querySelectorAll('button[aria-label^="About"]')].map(
      (button) => document.getElementById(button.getAttribute('aria-describedby')!)?.textContent
    )
    expect(tips).toHaveLength(2)
    expect(tips[0]).toContain('archived WeCom conversations')
    expect(tips[1]).toContain('trusted IPs')
    expect(host.querySelector('button[aria-label="About WeCom app"]')).not.toBeNull()
  })

  it('shows the same section on the agent page’s card for the bot', async () => {
    await renderBoth({ archive: EMPTY, app: NONE }, true)
    expect(mocks.fetchArchive).toHaveBeenCalledWith('/orgs/org-1/bots/bot-1/wecom/archive')
    expect(mocks.fetchApp).toHaveBeenCalledWith('/orgs/org-1/bots/bot-1/wecom/app')
    expect(disclosure()?.textContent).toBe('Advanced')
  })
})
