// @vitest-environment happy-dom

// A conversation's By decision binding against the live channel DTO: offered where the CP accepts it, saved atomically, and its status shown.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecisionApi, DecisionSummary } from '@agentconnect.md/protocol/decision-api'
import { DecisionsPrototypeProvider } from '@/lib/decisions/provider'
import { createDecisionMockSeed } from '@/lib/decisions/fixtures'
import { ApiError, type ChannelDecisionView } from '@/lib/api'
import type { IntegrationChannelRow } from '@/lib/data'

const env = vi.hoisted(() => ({ mock: false, role: 'owner' }))
const evals = vi.hoisted(() => ({ listEvaluations: vi.fn() }))
const data = vi.hoisted(() => ({
  setChannelTrigger: vi.fn(async () => undefined),
  setChannelDecision: vi.fn(async (..._args: unknown[]) => undefined)
}))

vi.mock('@/lib/data', async (original) => ({
  ...(await original<object>()),
  get MOCK_MODE() {
    return env.mock
  }
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/agents/agent-1',
  useSearchParams: () => new URLSearchParams()
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-test' }, myRole: env.role, orgPath: (path: string) => path })
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    ...data,
    setChannelSessionMode: vi.fn(),
    setChannelAgent: vi.fn(),
    forgetChannel: vi.fn(),
    leaveConversation: vi.fn(),
    bots: [
      { id: 'bot-1', name: 'Support bot', agentIds: ['agent-1'] },
      { id: 'bot-shared', name: 'Shared bot', agentIds: ['agent-1'] }
    ],
    agents: [
      { id: 'agent-1', name: 'billing', displayName: 'Billing', runtime: 'claude' },
      { id: 'agent-2', name: 'tech', displayName: 'Technical', runtime: 'codex' }
    ],
    integrations: []
  })
}))
const seed = createDecisionMockSeed()
const summaries: DecisionSummary[] = seed.decisions.slice(0, 2).map((entry) => ({ ...entry, usageCount: 0 }))
vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof import('@/lib/api')>()
  const refuse = async (): Promise<never> => {
    throw new Error('not in this test')
  }
  const live: DecisionApi = {
    mode: 'live',
    listProviders: async () => [],
    listDecisions: async () => summaries,
    getDecision: refuse,
    createDecision: refuse,
    updateDecision: refuse,
    deleteDecision: refuse,
    listBots: refuse,
    listChannels: refuse,
    saveChannel: refuse,
    getRouting: refuse,
    saveRouting: refuse,
    preview: refuse,
    previewGate: refuse,
    listEvaluations: evals.listEvaluations,
    getEvaluation: refuse,
    previewRouting: refuse,
    listRoutingEvaluations: refuse,
    getRoutingEvaluation: refuse
  }
  return { ...actual, createDecisionApi: () => live }
})

import { IntegrationChannelList } from './IntegrationChannelList'

let root: Root | undefined
let container: HTMLDivElement | undefined

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

beforeEach(() => {
  env.mock = false
  env.role = 'owner'
  evals.listEvaluations.mockReset().mockResolvedValue({ items: [], nextCursor: null })
  data.setChannelTrigger.mockReset().mockResolvedValue(undefined)
  data.setChannelDecision.mockReset().mockResolvedValue(undefined)
})

afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

const CHOICE_WHEN = { type: 'choice' as const, thresholds: { billing: 0.5, technical: 0.5, sales: 0.5 } }
const CHOICE_SUMMARY = 'billing ≥ 50%, technical ≥ 50%, sales ≥ 50%'

// The pill's rules moved from its native title into the shared hover card.
async function hoverText(node: Element | null | undefined) {
  await act(async () => node!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
  await act(async () => new Promise((resolve) => setTimeout(resolve, 300)))
  const text = document.body.querySelector('[role="tooltip"]')?.textContent
  await act(async () => node!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })))
  await act(async () => new Promise((resolve) => setTimeout(resolve, 200)))
  return text
}

const group = (over: Partial<IntegrationChannelRow> = {}): IntegrationChannelRow => ({
  channelId: 'C1',
  name: 'general',
  kind: 'channel',
  trigger: 'mention',
  ...over
})

const gated = (decision: Partial<ChannelDecisionView> = {}): IntegrationChannelRow =>
  group({
    trigger: 'decision',
    decisionBinding: { type: 'gate', decisionId: 'support-category', when: CHOICE_WHEN },
    decision: {
      id: 'support-category',
      name: 'Support category',
      enabled: true,
      readiness: { status: 'ready' },
      ...decision
    }
  })

async function render(
  channels: IntegrationChannelRow[],
  props: { platform?: string; shareable?: boolean; botId?: string } = {}
) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <DecisionsPrototypeProvider>
          <IntegrationChannelList
            integrationId="int-1"
            channels={channels}
            botId={props.botId ?? 'bot-1'}
            agentId="agent-1"
            platform={props.platform ?? 'slack'}
            shareable={props.shareable}
          />
        </DecisionsPrototypeProvider>
      </SWRConfig>
    )
  })
  await act(async () => {})
  await act(async () => {})
  return container
}

const all = (selector: string) => [...document.body.querySelectorAll<HTMLElement>(selector)]
const byText = (text: string) => all('button, span, a, b, label, p').find((node) => node.textContent?.trim() === text)
/** The saved gate's in-row pill, whose title carries the condition summary. */
const pill = () =>
  document.body.querySelector<HTMLButtonElement>('button[aria-label="Edit By decision rules: Support category"]')

async function click(node: Element | undefined | null) {
  if (!node) throw new Error('nothing to click')
  await act(async () => {
    node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

/** Open the row's settings popover and read (or pick) its trigger options. */
async function openSettings(name = 'general') {
  await click(all('button[aria-haspopup="menu"]').find((node) => node.getAttribute('aria-label')?.includes(name)))
  return all('[role="menuitemradio"]').map((node) => node.textContent?.trim())
}

/** Open the row's + Decision entry, the one way into a new gate. */
async function addDecision() {
  await click(document.body.querySelector('button[aria-label="Add decision"]'))
  await act(async () => {})
}

async function pick(label: string) {
  await click(all('[role="menuitemradio"]').find((node) => node.textContent?.trim() === label))
  await act(async () => {})
}

/** The Apply to all confirmation, portalled to the body beside the rules editor, and its buttons. */
// The confirmation is drawn inside the rules dialog it belongs to, so the innermost match is the one.
const applyAllDialog = () =>
  [...document.querySelectorAll<HTMLElement>('[role="dialog"]')]
    .reverse()
    .find((d) => d.textContent?.includes('Existing rules on this bot’s channels will be replaced.'))
const inApplyAll = (label: string) =>
  [...(applyAllDialog()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === label)

describe('IntegrationChannelList By decision', () => {
  it('collapses Code channels below DMs and expands them without trigger or session-mode settings', async () => {
    await render([
      group(),
      group({ channelId: 'C2', name: 'Build the page', isCodeSession: true }),
      group({ channelId: 'D1', name: 'Example user', kind: 'im', trigger: 'any' })
    ])
    const toggle = all('button[aria-expanded]').find((node) => node.textContent?.includes('Code channels'))!
    expect(toggle.textContent).toContain('Code channels')
    expect(container!.textContent).toContain('general')
    expect(container!.textContent).toContain('Example user')
    expect(container!.textContent!.indexOf('Example user')).toBeLessThan(
      container!.textContent!.indexOf('Code channels')
    )
    expect(container!.textContent).not.toContain('Build the page')
    const settings = all('button').filter((node) => node.textContent?.includes('Per thread')).length
    expect(settings).toBe(2)
    await click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(container!.textContent).toContain('Build the page')
    expect(all('button').filter((node) => node.textContent?.includes('Per thread'))).toHaveLength(settings)
    await click(toggle)
    expect(container!.textContent).not.toContain('Build the page')
  })

  it('leaves By decision out of Respond to on a single-owner row, whose + Decision entry adds a gate', async () => {
    await render([group()])
    expect(Boolean(document.body.querySelector('button[aria-label="Add decision"]'))).toBe(true)
    expect(await openSettings()).not.toContain('By decision')
  })

  it.each([
    ['a direct conversation', [group({ kind: 'im', name: '@Alice', trigger: 'any' })], {}, 'Alice'],
    ['a shared bot', [group()], { shareable: true, botId: 'bot-shared' }, 'general']
  ])('withholds By decision on %s', async (_, channels, props, name) => {
    await render(channels, props)
    expect(await openSettings(name)).not.toContain('By decision')
  })

  it("offers the + Decision gate on a shared bot whose platform gates each conversation's owner", async () => {
    await render([group()], { platform: 'linear', shareable: true, botId: 'bot-shared' })
    expect(Boolean(document.body.querySelector('button[aria-label="Add decision"]'))).toBe(true)
  })

  it('renders a saved DTO gate as a row pill naming its decision and condition, with no banner when ready', async () => {
    await render([gated()])
    expect(pill()?.textContent).toBe('Support category')
    expect(await hoverText(pill())).toContain(CHOICE_SUMMARY)
    expect(document.body.querySelector('[role="status"]')).toBeNull()
    expect(byText('Trigger when')).toBeUndefined()
  })

  it('offers + Decision on an Off row too, since the gate save sets its trigger', async () => {
    await render([group({ trigger: 'off' })])
    expect(Boolean(document.body.querySelector('button[aria-label="Add decision"]'))).toBe(true)
  })

  it('offers + Decision on a plain row, opening the rules modal named for the channel and its agent', async () => {
    await render([group()])
    await click(document.body.querySelector('button[aria-label="Add decision"]'))
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.getAttribute('aria-label')).toBe('general · By decision rules')
    expect(dialog?.textContent).toContain('Decides when Billing responds in this channel')
    expect(byText('Trigger when')).toBeTruthy()
  })

  it('stops using By decision from the pill with the plain trigger PATCH', async () => {
    await render([gated()])
    await click(document.body.querySelector('button[aria-label="Stop using By decision"]'))
    expect(data.setChannelTrigger).toHaveBeenCalledWith('int-1', 'C1', 'mention')
    expect(data.setChannelDecision).not.toHaveBeenCalled()
  })

  it('lets a read-only viewer open Recent evaluations for the conversation but not edit the gate', async () => {
    env.role = 'viewer'
    evals.listEvaluations.mockResolvedValue({
      items: [
        {
          seq: 9,
          at: '2026-01-01T10:00:00.000Z',
          messageId: 'm9',
          decisionId: 'support-category',
          outcome: 'skipped',
          reason: null,
          answer: { type: 'choice', value: 'sales', confidence: 0.6 },
          matchedKeys: [],
          latencyMs: 300,
          requestedModel: 'jev-1.13.0',
          actualModel: 'jev-1.13.0',
          usage: { inputTokens: 1, outputTokens: 1 },
          detailsExpired: false
        }
      ],
      nextCursor: null
    })
    await render([gated()])
    expect(document.body.querySelector('button[aria-label="Stop using By decision"]')).toBeNull()
    await click(pill())
    expect(byText('Save')).toBeUndefined()
    await click(byText('Recent evaluations'))
    await act(async () => {})
    expect(evals.listEvaluations).toHaveBeenCalledWith({ integrationId: 'int-1', channelId: 'C1' }, { limit: 20 })
    expect(document.body.textContent).toContain('sales · 60%')
  })

  it.each([
    [{ readiness: { status: 'pending_sync' as const } }, 'Pending sync', 'Saved, not applied yet.'],
    [
      { readiness: { status: 'daemon_offline' as const } },
      'Daemon offline',
      'No daemon serving this agent is connected.'
    ],
    [
      { readiness: { status: 'unsupported' as const } },
      'Unsupported',
      "This deployment or the daemon serving this conversation doesn't support By decision yet"
    ],
    [
      { enabled: false, disabledReason: 'access_revoked' as const, readiness: { status: 'ready' as const } },
      'Access revoked',
      'This agent can no longer use the saved decision'
    ]
  ])('shows the %o status with its message', async (decision, badge, body) => {
    await render([gated(decision)])
    expect(byText(badge)).toBeTruthy()
    expect(document.body.querySelector('[role="status"]')?.textContent).toContain(body)
  })

  it('links a Needs review gate to its decision and reopens the saved condition for repair', async () => {
    await render([gated({ enabled: false, disabledReason: 'needs_review', readiness: { status: 'needs_review' } })])
    expect(byText('Needs review')).toBeTruthy()
    expect(document.body.querySelector('[role="status"]')?.textContent).toContain('Support category changed')
    expect(byText('Open decision')?.getAttribute('href')).toBe('/decisions/support-category')
    await click(byText('Repair condition'))
    expect(byText('Trigger when')).toBeTruthy()
    expect(data.setChannelDecision).not.toHaveBeenCalled()
  })

  // Repair never reseeds a match-everything default: the operator picks the answers the PATCH then carries.
  it('reopens a Needs review condition of another question type with nothing selected', async () => {
    const row = gated({ enabled: false, disabledReason: 'needs_review', readiness: { status: 'needs_review' } })
    await render([
      {
        ...row,
        decisionBinding: { type: 'gate', decisionId: 'support-category', when: { type: 'boolean', values: [true] } }
      }
    ])
    await click(byText('Repair condition'))
    expect(document.body.querySelector('input[aria-label="Minimum probability for billing"]')).toBeNull()
    expect(byText('Condition type must match the question.')).toBeUndefined()
    expect(byText('Save')?.closest('button')?.disabled).toBe(true)
    await click(all('button[aria-pressed]').find((node) => node.textContent?.trim() === 'billing'))
    expect(byText('Save')?.closest('button')?.disabled).toBe(false)
    await click(byText('Save'))
    expect(data.setChannelDecision).toHaveBeenCalledWith('int-1', 'C1', {
      type: 'gate',
      decisionId: 'support-category',
      when: { type: 'choice', thresholds: { billing: 0.3 } }
    })
  })

  it('lets a revoked gate choose another decision without picking one for the user', async () => {
    await render([gated({ enabled: false, disabledReason: 'access_revoked' })])
    await click(all('button').find((node) => node.textContent?.trim() === 'Choose another decision'))
    await act(async () => {})
    // The editor waits on the placeholder with Save off until a decision is chosen.
    expect(byText('Select a decision…')).toBeTruthy()
    expect(byText('Trigger when')).toBeUndefined()
    expect(byText('Save')?.closest('button')?.disabled).toBe(true)
    await click(all('button[aria-haspopup="menu"]').find((node) => node.textContent?.includes('Select a decision…')))
    await click(all('[role="menuitemradio"]').find((node) => node.textContent?.startsWith('Needs a response')))
    expect(byText('Trigger when')).toBeTruthy()
    expect(byText('Save')?.closest('button')?.disabled).toBe(false)
    expect(data.setChannelDecision).not.toHaveBeenCalled()
  })

  it('returns focus to the row pill after Cancel', async () => {
    await render([gated()])
    await click(pill())
    await click(byText('Cancel'))
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))
    })
    expect(document.activeElement).toBe(pill())
  })

  it('saves the pick as one trigger-and-gate PATCH and refuses a second submission while it runs', async () => {
    let finish: () => void = () => undefined
    data.setChannelDecision.mockImplementation(
      () => new Promise<undefined>((resolve) => (finish = () => resolve(undefined)))
    )
    await render([group()])
    await addDecision()
    expect(byText('Support category')).toBeTruthy()
    expect(data.setChannelTrigger).not.toHaveBeenCalled()
    await click(byText('Save'))
    expect(byText('Saving…')).toBeTruthy()
    await click(byText('Saving…'))
    expect(data.setChannelDecision).toHaveBeenCalledTimes(1)
    expect(data.setChannelDecision).toHaveBeenCalledWith('int-1', 'C1', {
      type: 'gate',
      decisionId: 'support-category',
      when: CHOICE_WHEN
    })
    await act(async () => finish())
    expect(byText('Trigger when')).toBeUndefined()
  })

  it('applies the rules to every channel of the bot but its DMs, after a confirm', async () => {
    await render([
      group(),
      group({ channelId: 'C2', name: 'random' }),
      group({ channelId: 'D1', kind: 'im', name: '@Alice' })
    ])
    await addDecision()
    await click(byText('Apply to all channels'))
    expect(applyAllDialog()?.textContent).toContain('Apply to all 2 channels?')
    await click(inApplyAll('Cancel'))
    expect(applyAllDialog()).toBeUndefined()
    expect(data.setChannelDecision).not.toHaveBeenCalled()
    await click(byText('Apply to all channels'))
    await click(inApplyAll('Apply'))
    const gate = { type: 'gate', decisionId: 'support-category', when: CHOICE_WHEN }
    expect(data.setChannelDecision.mock.calls).toEqual([
      ['int-1', 'C1', gate],
      ['int-1', 'C2', gate]
    ])
    expect(byText('Trigger when')).toBeUndefined()
  })

  it('names the channels an Apply to all could not save and retries them all', async () => {
    data.setChannelDecision.mockImplementation(async (...args: unknown[]) => {
      if (args[1] === 'C2') throw new Error('network down')
      return undefined
    })
    await render([group(), group({ channelId: 'C2', name: 'random' })])
    await addDecision()
    await click(byText('Apply to all channels'))
    await click(inApplyAll('Apply'))
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("1 channel couldn't be saved (random)")
    data.setChannelDecision.mockReset().mockResolvedValue(undefined)
    await click(byText('Retry'))
    expect(data.setChannelDecision.mock.calls.map((call) => call[1])).toEqual(['C1', 'C2'])
  })

  it('offers no Apply to all from a group DM, whose rules stay its own', async () => {
    await render([
      group({ channelId: 'G1', kind: 'mpim', name: 'alice, bob' }),
      group({ channelId: 'C2', name: 'random' })
    ])
    // Direct rows render after the channels, so the group DM's entry is the last one.
    await click(all('button[aria-label="Add decision"]').at(-1))
    await act(async () => {})
    expect(document.body.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toContain('alice, bob')
    expect(byText('Apply to all channels')).toBeUndefined()
  })

  it('offers no Apply to all when the bot has no other channel', async () => {
    await render([group(), group({ channelId: 'D1', kind: 'im', name: '@Alice' })])
    await addDecision()
    expect(byText('Apply to all channels')).toBeUndefined()
  })

  it('keeps the draft and shows the server field issue when the condition is refused', async () => {
    data.setChannelDecision.mockRejectedValue(
      new ApiError('The condition does not match the Decision question', 400, undefined, {
        issues: [{ path: ['thresholds', 'billing'], message: 'Server rejects billing.' }]
      })
    )
    await render([group()])
    await addDecision()
    await click(byText('Save'))
    expect(byText("The condition doesn't fit this decision. Fix the highlighted field and save again.")).toBeTruthy()
    expect(byText('Server rejects billing.')).toBeTruthy()
    expect(byText('Trigger when')).toBeTruthy()
    expect(byText('Retry')).toBeUndefined()
  })

  it('says the decision is not available when it vanished', async () => {
    data.setChannelDecision.mockRejectedValue(new ApiError('decision not found', 404, 'DECISION_NOT_FOUND'))
    await render([group()])
    await addDecision()
    await click(byText('Save'))
    expect(byText('Decision unavailable. It was deleted or is no longer shared with you. Choose another.')).toBeTruthy()
    expect(byText('Trigger when')).toBeTruthy()
  })

  it('explains an unsupported consumer and retries the identical gate', async () => {
    data.setChannelDecision.mockRejectedValueOnce(new ApiError('upgrade', 409, 'DECISION_UNSUPPORTED_CONSUMER'))
    await render([group()])
    await addDecision()
    await click(byText('Save'))
    expect(
      byText(
        "This deployment or the daemon serving this conversation doesn't support By decision yet. Upgrade and try again."
      )
    ).toBeTruthy()
    await click(byText('Retry'))
    expect(data.setChannelDecision).toHaveBeenCalledTimes(2)
    expect(data.setChannelDecision.mock.calls[1]).toEqual(data.setChannelDecision.mock.calls[0])
    expect(byText('Trigger when')).toBeUndefined()
  })

  it('cancels a fresh pick without a PATCH and an edit back to the saved summary', async () => {
    await render([group()])
    await addDecision()
    await click(byText('Cancel'))
    expect(byText('Trigger when')).toBeUndefined()
    expect(byText('Support category')).toBeUndefined()
    expect(data.setChannelTrigger).not.toHaveBeenCalled()
    expect(data.setChannelDecision).not.toHaveBeenCalled()
    await act(async () => root?.unmount())
    root = undefined

    await render([gated()])
    await click(pill())
    expect(byText('Trigger when')).toBeTruthy()
    await click(byText('Cancel'))
    expect(await hoverText(pill())).toContain(CHOICE_SUMMARY)
    expect(byText('Trigger when')).toBeUndefined()
  })

  it('keeps a saved gate’s Respond to listed but inert, since its pill owns the trigger', async () => {
    await render([gated()])
    // Off is left by the pill's own ×, so the menu leaves it out.
    expect(await openSettings()).toEqual(['Per thread', 'Single session', '@-mentions', 'All messages'])
    const plain = all('[role="menuitemradio"][aria-disabled="true"]').map((node) => node.textContent?.trim())
    expect(plain).toEqual(['@-mentions', 'All messages'])
    expect(document.body.textContent).toContain('Respond to unavailable: By decision chooses which messages')
    await pick('@-mentions')
    expect(data.setChannelTrigger).not.toHaveBeenCalled()
    // The button reads the session mode alone.
    expect(all('button[aria-haspopup="menu"]').some((node) => node.textContent?.trim() === 'Per thread')).toBe(true)
  })

  it('keeps mock mode on local prototype gates', async () => {
    env.mock = true
    await render([group()])
    await addDecision()
    await click(byText('Save'))
    expect(await hoverText(pill())).toContain(CHOICE_SUMMARY)
    expect(data.setChannelDecision).not.toHaveBeenCalled()
    expect(data.setChannelTrigger).not.toHaveBeenCalled()
  })
})
