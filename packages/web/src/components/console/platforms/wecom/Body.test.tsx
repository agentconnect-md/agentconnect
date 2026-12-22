// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import type { Agent } from '@/lib/data'
import type { WizardFooterState, WizardHost } from '../contract'
import { channelListSemantics, platformRegistry } from '../registry'
import { WeComWizardBody } from './Body'

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  claim: vi.fn(),
  saveArchive: vi.fn(),
  saveApp: vi.fn(),
  role: 'owner' as string
}))
vi.mock('./api', () => ({
  weComScanApi: { start: mocks.start, claim: mocks.claim },
  saveWeComArchive: mocks.saveArchive,
  saveWeComApp: mocks.saveApp
}))
vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ activeOrg: { id: 'org-1' }, myRole: mocks.role }) }))

const agent = { id: 'agent-a', name: 'deploy-bot', displayName: 'Deploy Bot' } as unknown as Agent
const QR_URL = 'https://work.weixin.qq.com/ai/qc/c?s=scodeExample0001'

let host: HTMLDivElement
let root: Root
let footer: WizardFooterState | null

function wizardHost(over: Partial<WizardHost> = {}): WizardHost {
  return {
    createIntegration: vi.fn(async () => undefined),
    relayCapability: { available: false, publicUrl: null },
    mode: 'create',
    selectedBot: null,
    transport: 'socket',
    setTransport: vi.fn(),
    shared: false,
    mockMode: false,
    setFooter: (state) => {
      footer = state
    },
    setIdentityChrome: vi.fn(),
    setRegionLocked: vi.fn(),
    setError: vi.fn(),
    close: vi.fn(),
    invalidate: vi.fn(),
    ...over
  }
}

async function render(over: Partial<WizardHost> = {}): Promise<WizardHost> {
  const state = wizardHost(over)
  await act(async () => root.render(<WeComWizardBody agent={agent} host={state} />))
  return state
}

/** The button whose text is `label`. */
function button(label: string): HTMLButtonElement {
  return [...host.querySelectorAll('button')].find((el) => el.textContent?.includes(label))!
}

/** Renders the wizard and switches to the paste pane. */
async function renderManual(over: Partial<WizardHost> = {}): Promise<WizardHost> {
  const state = await render(over)
  await act(async () => button('I already have a bot').click())
  return state
}

/** The input under the field label that reads `label`. */
function field(label: string): HTMLInputElement {
  const fld = [...host.querySelectorAll('.fld')].find((el) => el.querySelector('.fldlbl')?.textContent === label)
  return fld!.querySelector('input')!
}

async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** Fills both credentials and submits a create whose answer is `refusal`. */
async function submitRefused(refusal: unknown): Promise<WizardHost> {
  const state = await renderManual({ createIntegration: vi.fn(async () => Promise.reject(refusal)) })
  await type(field('BotID'), 'aibot-example')
  await type(field('Secret'), 'secret-placeholder')
  await act(async () => footer?.onSubmit())
  return state
}

beforeEach(() => {
  mocks.start.mockReset()
  mocks.claim.mockReset()
  mocks.start.mockResolvedValue({
    scode: 'scodeExample0001',
    qrUrl: QR_URL,
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString()
  })
  mocks.claim.mockResolvedValue({ status: 'waiting' })
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  footer = null
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  vi.useRealTimers()
  await act(async () => root.unmount())
  host.remove()
})

describe('WeComWizardBody', () => {
  it('links the smart bot creation page, states the long-connection step, and asks for both credentials', async () => {
    await renderManual()
    const portal = host.querySelector<HTMLAnchorElement>(
      'a[href="https://work.weixin.qq.com/wework_admin/frame#/aiHelper/create"]'
    )
    expect(portal?.textContent).toContain('Open WeCom admin console')
    expect(host.textContent).toContain('set its API mode to long connection')
    // No walkthrough of WeCom's admin screens: its menus are not verified.
    const walkthrough = [...host.querySelectorAll('[role="group"], [aria-expanded]')].filter(
      (el) => !el.parentElement?.hasAttribute('data-wecom-advanced')
    )
    expect(walkthrough).toEqual([])
    expect([...host.querySelectorAll('.fldlbl')].map((el) => el.textContent)).toEqual(['Bot name', 'BotID', 'Secret'])
    expect(field('Secret').type).toBe('password')
    expect(footer?.enabled).toBe(false)
  })

  it('connects with the trimmed credentials and the name once the BotID is well formed', async () => {
    const state = await renderManual()
    await type(field('BotID'), 'aibot example')
    await type(field('Secret'), ' secret-placeholder ')
    expect(field('BotID').getAttribute('aria-invalid')).toBe('true')
    expect(footer?.enabled).toBe(false)

    await type(field('BotID'), ' aibot-example ')
    expect(field('BotID').getAttribute('aria-invalid')).toBeNull()
    expect(footer?.enabled).toBe(true)
    await act(async () => footer?.onSubmit())
    expect(state.createIntegration).toHaveBeenCalledWith({
      platform: 'wecom',
      agentId: 'agent-a',
      wecom: { botId: 'aibot-example', secret: 'secret-placeholder', name: 'Deploy Bot' }
    })
    expect(state.close).toHaveBeenCalled()
  })

  it('sends no name from the paste pane when the field is cleared, and goes back to scanning', async () => {
    const state = await renderManual()
    await type(field('Bot name'), '  ')
    await type(field('BotID'), 'aibot-example')
    await type(field('Secret'), 'secret-placeholder')
    await act(async () => footer?.onSubmit())
    expect(state.createIntegration).toHaveBeenCalledWith({
      platform: 'wecom',
      agentId: 'agent-a',
      wecom: { botId: 'aibot-example', secret: 'secret-placeholder' }
    })
    await act(async () => button('Create a bot by scanning instead').click())
    expect(host.querySelector('[role="img"]')).not.toBeNull()
  })

  it.each([
    [
      'WECOM_CREDENTIALS_INVALID',
      400,
      'WeCom rejected this BotID or Secret. Copy both again from the smart bot in WeCom, then connect again.'
    ],
    [
      'WECOM_LONG_CONNECTION_DISABLED',
      400,
      'This smart bot doesn’t use long connection. Set its API mode to long connection in WeCom, then try again.'
    ],
    [
      'WECOM_CHECK_UNAVAILABLE',
      503,
      'AgentConnect couldn’t reach WeCom to verify this bot, so nothing was saved. Try again in a moment.'
    ]
  ])('explains %s in the console’s own words', async (code, status, expected) => {
    const state = await submitRefused(new ApiError('Control Plane wording', status, code))
    expect(state.setError).toHaveBeenLastCalledWith(expected)
    expect(state.close).not.toHaveBeenCalled()
    expect(footer?.enabled).toBe(true)
  })

  it('points an already installed BotID at reusing the existing bot', async () => {
    const coded = await submitRefused(new ApiError('Control Plane wording', 409, 'WECOM_BOT_ALREADY_INSTALLED'))
    expect(coded.setError).toHaveBeenLastCalledWith(
      expect.stringContaining('Disconnect it from any agent using it, then choose “An unused WeCom bot” to reuse it.')
    )
    expect(coded.setError).toHaveBeenLastCalledWith(expect.stringContaining('“An unused WeCom bot”'))
  })

  it('reads the duplicate fence of a racing install the same way, by its message', async () => {
    const refusal = new ApiError('This WeCom bot is already installed. Reuse the existing bot.', 409)
    const state = await submitRefused(refusal)
    expect(state.setError).toHaveBeenLastCalledWith(
      expect.stringContaining('Disconnect it from any agent using it, then choose “An unused WeCom bot” to reuse it.')
    )
  })

  it('shows any other refusal as the Control Plane words it, a different 409 included', async () => {
    const message = 'agent move is in progress; retry the integration change'
    const state = await submitRefused(new ApiError(message, 409))
    expect(state.setError).toHaveBeenLastCalledWith(message)
  })

  it('scans by default: the name prefilled, the QR shown, waiting until completed, then the rename hint', async () => {
    vi.useFakeTimers()
    const state = await render()
    expect(field('Bot name').value).toBe('Deploy Bot')
    expect(footer?.hidden).toBe(true)
    expect(host.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('WeCom QR code')
    await type(field('Bot name'), 'Release helper')

    await act(async () => vi.advanceTimersByTime(3000))
    expect(mocks.claim).toHaveBeenLastCalledWith({
      agentId: 'agent-a',
      scode: 'scodeExample0001',
      name: 'Release helper'
    })
    expect(host.querySelector('[role="status"]')).toBeNull()

    mocks.claim.mockResolvedValue({ status: 'completed', integrationId: 'int-1', botId: 'bot-1' })
    await act(async () => vi.advanceTimersByTime(3000))
    expect(mocks.claim).toHaveBeenCalledTimes(2)
    const status = host.querySelector('[role="status"]')!
    expect(status.textContent).toContain('“Release helper” is connected.')
    expect(status.textContent).toContain('rename it to “Release helper”')
    expect(state.invalidate).toHaveBeenCalled()
    await act(async () => vi.advanceTimersByTime(9000))
    expect(mocks.claim).toHaveBeenCalledTimes(2)
    expect(footer).toMatchObject({ label: 'Done', enabled: true, done: true })
    expect(footer?.hidden).toBeFalsy()
    await act(async () => footer?.onSubmit())
    expect(state.close).toHaveBeenCalled()
  })

  it('stops at an expired code and starts a new one on refresh', async () => {
    vi.useFakeTimers()
    mocks.start.mockResolvedValueOnce({
      scode: 'scodeExample0001',
      qrUrl: QR_URL,
      expiresAt: new Date(Date.now() + 4000).toISOString()
    })
    await render()
    await act(async () => vi.advanceTimersByTime(5000))
    expect(host.textContent).toContain('Code expired')
    // Claims continue through the grace period past the shown expiry, then stop.
    for (let i = 0; i < 14; i++) await act(async () => vi.advanceTimersByTime(3000))
    const claims = mocks.claim.mock.calls.length
    expect(claims).toBeGreaterThan(5)
    await act(async () => vi.advanceTimersByTime(9000))
    expect(mocks.claim).toHaveBeenCalledTimes(claims)
    await act(async () => button('New code').click())
    expect(mocks.start).toHaveBeenCalledTimes(2)
    expect(host.textContent).not.toContain('Code expired')
    expect(host.querySelector('[role="img"]')).not.toBeNull()
  })

  it('completes a scan confirmed during the grace period after the shown expiry', async () => {
    vi.useFakeTimers()
    mocks.start.mockResolvedValueOnce({
      scode: 'scodeExample0001',
      qrUrl: QR_URL,
      expiresAt: new Date(Date.now() + 4000).toISOString()
    })
    await render()
    await act(async () => vi.advanceTimersByTime(7000))
    expect(host.textContent).toContain('Code expired')
    mocks.claim.mockResolvedValue({ status: 'completed', integrationId: 'int-1', botId: 'bot-1' })
    await act(async () => vi.advanceTimersByTime(3000))
    expect(host.querySelector('[role="status"]')?.textContent).toContain('is connected')
  })

  it('opens the paste pane with a note when a scan cannot start, and scanning again retries', async () => {
    mocks.start.mockRejectedValueOnce(new ApiError('unreachable', 503, 'WECOM_SCAN_UNAVAILABLE'))
    await render()
    expect(host.textContent).toContain('Scanning isn’t available right now')
    expect(field('BotID')).toBeTruthy()
    await act(async () => button('Create a bot by scanning instead').click())
    expect(mocks.start).toHaveBeenCalledTimes(2)
    expect(host.querySelector('[role="img"]')).not.toBeNull()
  })

  it('offers the paste pane with the BotID when a created bot could not be connected', async () => {
    vi.useFakeTimers()
    mocks.claim.mockRejectedValue(
      new ApiError('Control Plane wording', 502, 'WECOM_SCAN_INSTALL_FAILED', { botId: 'aibot-example' })
    )
    await render()
    await act(async () => vi.advanceTimersByTime(3000))
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('BotID (aibot-example)')
    await act(async () => button('Paste BotID and Secret').click())
    expect(field('BotID').value).toBe('aibot-example')
  })

  it('says the outcome is unknown when the Control Plane cannot tell', async () => {
    vi.useFakeTimers()
    mocks.claim.mockRejectedValue(
      new ApiError('Control Plane wording', 502, 'WECOM_SCAN_INSTALL_UNKNOWN', { botId: 'aibot-example' })
    )
    await render()
    await act(async () => vi.advanceTimersByTime(3000))
    const alert = host.querySelector('[role="alert"]')?.textContent ?? ''
    expect(alert).toContain('couldn’t tell whether it was connected')
    expect(alert).toContain('BotID (aibot-example)')
  })

  it('renders nothing when reusing an existing bot', async () => {
    await render({ mode: 'existing' })
    expect(host.textContent).toBe('')
  })
})

describe('the create form’s Advanced section', () => {
  const ARCHIVE = 'https://archive.example.test'
  const created = () => vi.fn(async () => ({ botId: 'bot-1' }) as never)
  const advancedHeader = () => host.querySelector<HTMLButtonElement>('[data-wecom-advanced] > button')!

  async function fillAll(): Promise<void> {
    await type(field('BotID'), 'aibot-example')
    await type(field('Secret'), 'secret-placeholder')
    expect(advancedHeader().getAttribute('aria-expanded')).toBe('false')
    await act(async () => advancedHeader().click())
    await type(field('Archive server address'), ` ${ARCHIVE} `)
    await type(field('Access token'), 'token-placeholder')
    await type(field('Enterprise ID'), 'ww-example-corp')
    await type(field('App secret'), 'app-secret-placeholder')
  }

  beforeEach(() => {
    mocks.saveArchive.mockReset().mockResolvedValue({})
    mocks.saveApp.mockReset().mockResolvedValue({})
    mocks.role = 'owner'
  })

  it('starts collapsed, with the archive server and app explained behind their info buttons', async () => {
    await renderManual()
    expect(host.querySelector('[data-wecom-advanced] input')).toBeNull()
    await act(async () => advancedHeader().click())
    // Each info button is described by a hidden copy of its hint.
    const tips = [...host.querySelectorAll('button[aria-label^="About"]')].map(
      (button) => document.getElementById(button.getAttribute('aria-describedby')!)?.textContent
    )
    expect(tips[0]).toContain('conversation archive server')
    expect(tips[1]).toContain('trusted IPs')
  })

  const dialog = () => document.body.querySelector('[role="dialog"]')
  const dialogButton = (label: string) =>
    [...(dialog()?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === label)!

  it('saves the app at once and the archive only once the owner confirms, then closes', async () => {
    const state = await renderManual({ createIntegration: created() })
    await fillAll()
    await act(async () => footer?.onSubmit())
    expect(mocks.saveApp).toHaveBeenCalledWith('bot-1', { corpId: 'ww-example-corp', secret: 'app-secret-placeholder' })
    expect(mocks.saveArchive).not.toHaveBeenCalled()
    expect(dialog()?.textContent).toContain('Connect the conversation archive?')
    expect(state.close).not.toHaveBeenCalled()
    await act(async () => dialogButton('Connect').click())
    expect(mocks.saveArchive).toHaveBeenCalledWith('bot-1', { serverUrl: ARCHIVE, token: 'token-placeholder' })
    expect(state.close).toHaveBeenCalled()
  })

  it('keeps the bot without an archive when the owner declines, and says so', async () => {
    const state = await renderManual({ createIntegration: created() })
    await fillAll()
    await act(async () => footer?.onSubmit())
    await act(async () => dialogButton('Cancel').click())
    expect(dialog()).toBeNull()
    expect(mocks.saveArchive).not.toHaveBeenCalled()
    expect(mocks.saveApp).toHaveBeenCalled()
    expect(state.createIntegration).toHaveBeenCalledTimes(1)
    expect(state.close).not.toHaveBeenCalled()
    expect(state.setError).toHaveBeenLastCalledWith(
      'The bot was created without the conversation archive. Set it in the bot’s settings.'
    )
    expect(footer).toMatchObject({ done: true, enabled: true })
  })

  it.each([
    ['confirmed', 'Connect', true],
    ['declined', 'Cancel', false]
  ])('asks before saving the archive of a scanned bot too: %s', async (_case, choice, saved) => {
    vi.useFakeTimers()
    const state = await render()
    await act(async () => advancedHeader().click())
    await type(field('Archive server address'), ARCHIVE)
    await type(field('Access token'), 'token-placeholder')
    mocks.claim.mockResolvedValue({ status: 'completed', integrationId: 'int-1', botId: 'bot-1' })
    await act(async () => vi.advanceTimersByTime(3000))
    expect(mocks.saveArchive).not.toHaveBeenCalled()
    expect(dialog()).not.toBeNull()
    await act(async () => dialogButton(choice).click())
    expect(mocks.saveArchive).toHaveBeenCalledTimes(saved ? 1 : 0)
    if (!saved)
      expect(state.setError).toHaveBeenLastCalledWith(expect.stringContaining('without the conversation archive'))
  })

  it('holds the create back while a pair is half filled, and saves nothing when both are empty', async () => {
    const state = await renderManual({ createIntegration: created() })
    await type(field('BotID'), 'aibot-example')
    await type(field('Secret'), 'secret-placeholder')
    await act(async () => advancedHeader().click())
    await type(field('Enterprise ID'), 'ww-example-corp')
    expect(footer?.enabled).toBe(false)
    await type(field('Enterprise ID'), '')
    await act(async () => footer?.onSubmit())
    expect(mocks.saveArchive).not.toHaveBeenCalled()
    expect(mocks.saveApp).not.toHaveBeenCalled()
    expect(state.close).toHaveBeenCalled()
  })

  it('keeps the created bot when a save fails: reports it and only closes from there', async () => {
    mocks.saveApp.mockRejectedValue(new Error('Enter the app secret.'))
    const state = await renderManual({ createIntegration: created() })
    await fillAll()
    await act(async () => footer?.onSubmit())
    expect(state.createIntegration).toHaveBeenCalledTimes(1)
    expect(state.close).not.toHaveBeenCalled()
    expect(state.setError).toHaveBeenLastCalledWith(
      'The bot was created, but its advanced settings were not saved: Enter the app secret. Set them in the bot’s settings.'
    )
    expect(footer).toMatchObject({ done: true, enabled: true })
    await act(async () => footer?.onSubmit())
    expect(state.createIntegration).toHaveBeenCalledTimes(1)
    expect(state.close).toHaveBeenCalled()
  })

  it('is not offered to a non-owner, whom the routes refuse', async () => {
    mocks.role = 'admin'
    await renderManual()
    expect(host.querySelector('[data-wecom-advanced]')).toBeNull()
  })
})

describe('the WeCom module', () => {
  it('puts the bot’s settings on the agent card as settings, not as a notice', () => {
    const card = platformRegistry.get('wecom')?.agentCard
    expect(card?.Settings).toBeDefined()
    expect(card?.Notice).toBeUndefined()
  })

  it('offers group rows only off and mention, with a mention sentence that promises no threads', () => {
    const semantics = channelListSemantics('wecom')
    expect(semantics.roomNoun).toBe('group')
    expect(semantics.leave).toBe('none')
    expect(semantics.triggers).toEqual(['off', 'mention'])
    expect(semantics.mentionHint).toEqual({ key: 'wecomMentionHint' })
    expect(semantics.sessionModes).toBeUndefined()
    expect(semantics.dmSessionModes).toBeUndefined()
  })

  it('sits behind the wecom flag, links its guide, and reuses any freed bot without a transport', () => {
    const module = platformRegistry.get('wecom')!
    expect(module.requires).toBe('wecom')
    expect(module.docsPath).toBe('connect-automate/chat-platforms/wecom')
    expect(module.wizard.freeBotFilter({ platform: 'wecom' } as never, { agentId: 'agent-a', shared: false })).toBe(
      true
    )
    expect(module.wizard.buildReuseInput({ id: 'bot-1' } as never, { agentId: 'agent-a', shared: false })).toEqual({
      platform: 'wecom',
      agentId: 'agent-a',
      botId: 'bot-1'
    })
  })
})
