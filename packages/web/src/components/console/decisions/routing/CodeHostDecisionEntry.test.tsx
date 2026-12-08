// @vitest-environment happy-dom

// A repository family's routing entry: + Decision opens the rules, Save PUTs them, × DELETEs them, and a refusal or a stale routing shows in place.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodeHostRoutingDto } from '@/lib/api'

const mocks = vi.hoisted(() => ({
  mockMode: true,
  fetchCodeHostRouting: vi.fn(),
  saveCodeHostRouting: vi.fn(),
  deleteCodeHostRouting: vi.fn()
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/agents/a1',
  useSearchParams: () => new URLSearchParams()
}))
vi.mock('@/lib/data', async (original) => ({
  ...(await original<object>()),
  get MOCK_MODE() {
    return mocks.mockMode
  }
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-test' }, myRole: 'owner', orgPath: (path: string) => path })
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  const { createDecisionMockApi } = await import('@/lib/decisions/mock-api')
  return {
    ...actual,
    createDecisionApi: () => ({ ...createDecisionMockApi(), mode: 'live' as const }),
    fetchCodeHostRouting: mocks.fetchCodeHostRouting,
    saveCodeHostRouting: mocks.saveCodeHostRouting,
    deleteCodeHostRouting: mocks.deleteCodeHostRouting
  }
})

import { ApiError } from '@/lib/api'
import { DecisionsPrototypeProvider } from '@/lib/decisions/provider'
import {
  codeHostScopeId,
  resetCodeHostRoutingMock,
  routingTargets,
  useCodeHostRoutings,
  type CodeHostRoutingScope
} from '@/lib/decisions/code-host-routing'
import { CodeHostDecisionEntry } from './CodeHostDecisionEntry'

let root: Root | undefined
let container: HTMLDivElement | undefined
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const members = [
  { agentId: 'a1', hookId: 'h1', name: 'review-bot' },
  { agentId: 'a2', hookId: 'h2', name: 'security-bot' }
]
const prScope: CodeHostRoutingScope = {
  provider: 'github',
  repoId: '42',
  family: 'pull_request',
  repoFullName: 'acme/api'
}
const issuesScope: CodeHostRoutingScope = {
  provider: 'github',
  repoId: '42',
  family: 'issues',
  repoFullName: 'acme/api'
}
const gitlabMrScope: CodeHostRoutingScope = {
  provider: 'gitlab',
  repoId: '7',
  family: 'merge_request',
  repoFullName: 'group/api'
}
const giteaPrScope: CodeHostRoutingScope = {
  provider: 'gitea',
  repoId: '9',
  family: 'merge_request',
  repoFullName: 'acme/api'
}
const routed = {
  enabled: true,
  decisionId: 'needs-response',
  rules: [
    { id: 'r1', when: { type: 'boolean' as const, values: [true] }, action: { type: 'agent' as const, agentId: 'a2' } }
  ],
  otherwise: { type: 'default_agent' as const }
}

function dto(scope: CodeHostRoutingScope, partial: Partial<CodeHostRoutingDto> = {}): CodeHostRoutingDto {
  return { ...scope, config: null, status: null, members, evaluationAgentId: 'a1', ...partial }
}

function Harness({ scope }: { scope: CodeHostRoutingScope }) {
  const { routings } = useCodeHostRoutings([scope], members)
  const routing = routings[codeHostScopeId(scope)]
  return (
    <CodeHostDecisionEntry routing={routing} agents={routing ? routingTargets(routing.members, () => undefined) : []} />
  )
}

beforeEach(() => {
  mocks.mockMode = true
  resetCodeHostRoutingMock()
  mocks.fetchCodeHostRouting.mockReset()
  mocks.saveCodeHostRouting.mockReset()
  mocks.deleteCodeHostRouting.mockReset()
})
afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

async function render(scope: CodeHostRoutingScope = prScope) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <DecisionsPrototypeProvider>
          <Harness scope={scope} />
        </DecisionsPrototypeProvider>
      </SWRConfig>
    )
  })
  await act(async () => {})
  await act(async () => {})
}

const all = (selector: string) => [...document.body.querySelectorAll<HTMLElement>(selector)]
async function click(node: Element | undefined | null) {
  if (!node) throw new Error('nothing to click')
  await act(async () => {
    node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
  await act(async () => {})
}
const button = (text: string) => all('button').find((node) => node.textContent?.trim() === text)

async function pickRules() {
  await click(document.body.querySelector<HTMLButtonElement>('button[aria-label="Add decision"]'))
  await click(all('button[aria-haspopup="menu"]').find((node) => node.textContent?.includes('Select a decision…')))
  await click(all('[role="menuitemradio"]').find((node) => node.textContent?.startsWith('Needs a response')))
  await click(document.body.querySelector('button[aria-label="Target for Yes"]'))
  await click(all('[role="menuitemradio"]').find((node) => node.textContent?.includes('security-bot')))
}

describe('CodeHostDecisionEntry', () => {
  it.each([prScope, gitlabMrScope, giteaPrScope])(
    'saves and reopens a child Decision branch for $provider',
    async (scope) => {
      mocks.mockMode = false
      mocks.fetchCodeHostRouting.mockResolvedValue(dto(scope))
      mocks.saveCodeHostRouting.mockImplementation(async (_scope, config) => dto(scope, { config, status: 'enabled' }))
      await render(scope)
      await pickRules()
      await click(document.body.querySelector('button[aria-label="Continue with a decision"]'))
      await click(all('[role="menuitem"]').find((node) => node.textContent?.includes('Needs a response')))
      expect(document.body.querySelector('nav[aria-label="Decision path"]')).toBeTruthy()
      await click(document.body.querySelector('button[aria-label="Target for Yes"]'))
      await click(all('[role="menuitemradio"]').find((node) => node.textContent?.includes('review-bot')))
      await click(document.body.querySelector('nav button'))
      await click(button('Save'))
      expect(mocks.saveCodeHostRouting.mock.calls[0]![0]).toMatchObject(scope)
      const config = mocks.saveCodeHostRouting.mock.calls[0]![1]
      expect(config.rules[0].action).toMatchObject({ type: 'decision', nextStepId: config.steps[0].id })
      expect(config.steps[0]).toMatchObject({
        decisionId: 'needs-response',
        rules: [expect.objectContaining({ action: { type: 'agent', agentId: 'a1' } })]
      })
      await click(button('Needs a response'))
      const next = [...document.body.querySelectorAll('[role="dialog"] button[aria-haspopup="dialog"]')].find(
        (node) => node.textContent?.trim() === 'Needs a response'
      )
      await click(next)
      expect(document.body.querySelector('button[aria-label="Target for Yes"]')?.textContent).toContain('review-bot')
    }
  )

  it('stacks a child Decision in a focused sheet: Cancel drops it, Save keeps it unsaved, Escape returns focus', async () => {
    const sheet = () => all('[role="dialog"]').find((node) => node.getAttribute('aria-label') === 'Needs a response')
    const inSheet = (text: string) =>
      [...(sheet()?.querySelectorAll('button') ?? [])].find((node) => node.textContent?.trim() === text)
    const continuation = () =>
      [...document.body.querySelectorAll('[role="dialog"] button[aria-haspopup="dialog"]')].find(
        (node) => node.textContent?.trim() === 'Needs a response'
      )
    const openChild = async () => {
      await click(document.body.querySelector('button[aria-label="Continue with a decision"]'))
      await click(all('[role="menuitem"]').find((node) => node.textContent?.includes('Needs a response')))
    }
    await render()
    await pickRules()
    await openChild()
    expect(sheet()?.querySelector('nav')?.textContent).toContain('Needs a response')
    await click(inSheet('Cancel'))
    expect(sheet()).toBeUndefined()
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy()
    expect(continuation()).toBeUndefined()
    await openChild()
    await click(inSheet('Save'))
    expect(sheet()).toBeUndefined()
    expect(mocks.saveCodeHostRouting).not.toHaveBeenCalled()
    expect(continuation()).toBeTruthy()
    const chip = continuation() as HTMLButtonElement
    const editor = [...document.body.children].find((node) => node.contains(chip)) as HTMLElement
    chip.focus()
    await click(chip)
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    expect(editor.inert).toBe(true)
    expect(sheet()?.contains(document.activeElement)).toBe(true)
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(sheet()).toBeUndefined()
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy()
    expect(editor.inert).toBe(false)
    expect(document.activeElement).toBe(chip)
  })

  it('picks reviewers per answer among the members and keeps them as the row’s pill until ×', async () => {
    await render()
    await click(document.body.querySelector<HTMLButtonElement>('button[aria-label="Add decision"]'))
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.getAttribute('aria-label')).toBe('acme/api · By decision rules')
    expect(dialog?.textContent).toContain('picks reviewers among review-bot, security-bot')
    expect(dialog?.textContent).not.toContain('Preview')
    await click(button('Cancel'))
    await pickRules()
    await click(button('Save'))
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(all('button').some((node) => node.textContent?.trim() === 'Needs a response')).toBe(true)
    await click(
      document.body.querySelector('button[aria-label="Stop using By decision (every PR will go to all agents)"]')
    )
    await click(button('Cancel'))
    expect(all('button').some((node) => node.textContent?.trim() === 'Needs a response')).toBe(true)
    await click(
      document.body.querySelector('button[aria-label="Stop using By decision (every PR will go to all agents)"]')
    )
    await click(button('Stop using'))
    expect(document.body.querySelector<HTMLButtonElement>('button[aria-label="Add decision"]')).toBeTruthy()
  })

  it('words an issues row for issues', async () => {
    await render(issuesScope)
    expect(
      document.body.querySelector<HTMLButtonElement>('button[aria-label="Add decision"]')?.getAttribute('title')
    ).toBe(
      'Every issue goes to all agents. Add a decision to pick agents on every update. Each row then runs on any update.'
    )
    await click(document.body.querySelector<HTMLButtonElement>('button[aria-label="Add decision"]'))
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(
      'Issues · picks agents among review-bot, security-bot'
    )
  })

  it('words a GitLab merge-request row for MRs', async () => {
    await render(gitlabMrScope)
    expect(
      document.body.querySelector<HTMLButtonElement>('button[aria-label="Add decision"]')?.getAttribute('title')
    ).toBe(
      'Every MR goes to all agents. Add a decision to pick reviewers on every update. Each row then runs on any update.'
    )
    await click(document.body.querySelector<HTMLButtonElement>('button[aria-label="Add decision"]'))
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(
      'Merge requests · picks reviewers among review-bot, security-bot'
    )
  })

  it('words a Gitea merge_request row as the pull request Gitea calls it', async () => {
    await render(giteaPrScope)
    expect(
      document.body.querySelector<HTMLButtonElement>('button[aria-label="Add decision"]')?.getAttribute('title')
    ).toBe(
      'Every PR goes to all agents. Add a decision to pick reviewers on every update. Each row then runs on any update.'
    )
  })

  it('PUTs a GitLab scope with its provider', async () => {
    mocks.mockMode = false
    mocks.fetchCodeHostRouting.mockResolvedValue(dto(gitlabMrScope))
    mocks.saveCodeHostRouting.mockImplementation(async (_scope, config) =>
      dto(gitlabMrScope, { config, status: 'enabled' })
    )
    await render(gitlabMrScope)
    expect(mocks.fetchCodeHostRouting).toHaveBeenCalledWith(gitlabMrScope, 'org-test')
    await pickRules()
    await click(button('Save'))
    expect(mocks.saveCodeHostRouting).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'gitlab', repoId: '7', family: 'merge_request' }),
      expect.objectContaining({ decisionId: 'needs-response' }),
      'org-test'
    )
    expect(
      document.body.querySelector('button[aria-label="Stop using By decision (every MR will go to all agents)"]')
    ).toBeTruthy()
  })

  it('PUTs the rules and DELETEs them against the live API', async () => {
    mocks.mockMode = false
    mocks.fetchCodeHostRouting.mockResolvedValue(dto(prScope))
    mocks.saveCodeHostRouting.mockImplementation(async (_scope, config) => dto(prScope, { config, status: 'enabled' }))
    mocks.deleteCodeHostRouting.mockResolvedValue(undefined)
    await render()
    expect(mocks.fetchCodeHostRouting).toHaveBeenCalledWith(prScope, 'org-test')
    await pickRules()
    await click(button('Save'))
    expect(mocks.saveCodeHostRouting).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'github', repoId: '42', family: 'pull_request' }),
      {
        enabled: true,
        decisionId: 'needs-response',
        rules: [
          expect.objectContaining({
            when: { type: 'boolean', values: [true] },
            action: { type: 'agent', agentId: 'a2' }
          })
        ],
        otherwise: { type: 'default_agent' }
      },
      'org-test'
    )
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    await click(
      document.body.querySelector('button[aria-label="Stop using By decision (every PR will go to all agents)"]')
    )
    const confirm = document.body.querySelector('[role="dialog"]')
    expect(confirm?.textContent).toContain('will handle pull requests using its own trigger settings')
    expect(mocks.deleteCodeHostRouting).not.toHaveBeenCalled()
    await click(button('Stop using'))
    expect(mocks.deleteCodeHostRouting).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'github', repoId: '42', family: 'pull_request' }),
      'org-test'
    )
    expect(document.body.querySelector<HTMLButtonElement>('button[aria-label="Add decision"]')).toBeTruthy()
  })

  it('keeps the modal open with the server’s rule issues on a 400', async () => {
    mocks.mockMode = false
    mocks.fetchCodeHostRouting.mockResolvedValue(dto(prScope))
    mocks.saveCodeHostRouting.mockRejectedValue(
      new ApiError('invalid', 400, 'INVALID_INPUT', {
        issues: [{ path: ['rules', 0, 'action'], message: 'Target must watch this repository.' }]
      })
    )
    await render()
    await pickRules()
    await click(button('Save'))
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('Check the highlighted fields and save again.')
    expect(dialog?.textContent).toContain('Target must watch this repository.')
  })

  it('flags a routing that needs review on its pill and in the modal', async () => {
    mocks.mockMode = false
    mocks.fetchCodeHostRouting.mockResolvedValue(dto(prScope, { config: routed, status: 'needs_review' }))
    await render()
    const pill = all('button').find((node) => node.textContent?.trim() === 'Needs a response')
    expect(pill?.getAttribute('aria-label')).toBe(
      'By decision · Needs a response · Needs review. Click to review the rules.'
    )
    await click(pill)
    expect(document.body.querySelector('[role="status"]')?.textContent).toContain(
      'New pull requests on this repository are paused until you fix and save the rules.'
    )
  })

  it('renders nothing when the CP cannot serve the scope', async () => {
    mocks.mockMode = false
    mocks.fetchCodeHostRouting.mockRejectedValue(new ApiError('not found', 404))
    await render()
    expect(document.body.querySelector<HTMLButtonElement>('button[aria-label="Add decision"]')).toBeNull()
  })
})
