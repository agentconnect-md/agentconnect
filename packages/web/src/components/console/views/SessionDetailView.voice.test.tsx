// @vitest-environment happy-dom

// The conversation's composer with a recording open: Send and Enter wait for the last dictated phrase (webchat-voice-input.md §6.2).

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Session } from '@/lib/data'

const live = vi.hoisted(() => ({
  steps: [] as unknown[],
  pgSend: vi.fn(() => true),
  pgTranscribe: vi.fn()
}))

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'session-1' }),
  usePathname: () => '/acme/sessions/session-1',
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({
    replace: () => {},
    push: () => {},
    prefetch: () => {},
    back: () => {},
    forward: () => {},
    refresh: () => {}
  })
}))

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    fetchSessionMessages: vi.fn(() => Promise.resolve({ messages: [], nextCursor: null })),
    fetchSessionDetail: vi.fn(() => Promise.reject(new Error('no detail'))),
    fetchMySessionIdentity: vi.fn(() => Promise.reject(new Error('no identity'))),
    fetchConversationByKey: vi.fn(() => Promise.reject(new Error('no conversation'))),
    fetchAgentTasks: vi.fn(() =>
      Promise.resolve({ sessionId: 'session-1', tracked: true, tasks: [], truncated: false })
    ),
    fetchSessionPullRequest: vi.fn(() => Promise.reject(new actual.ApiError('pull request not found', 404))),
    fetchWorkspaceFiles: vi.fn((_agentId: string, opts: { path: string }) =>
      Promise.resolve({ path: opts.path, exists: true, entries: [], nextCursor: null })
    ),
    fetchWorkspaceGitStatus: vi.fn(() => Promise.resolve({ isRepo: false })),
    fetchProviderKeys: vi.fn(() => Promise.resolve([{ provider: 'openai', configured: true }])),
    fetchWorkspaceGitLog: vi.fn(() => Promise.resolve({ isRepo: false, commits: [], truncated: false, tracking: null }))
  }
})

const agent = {
  id: 'agent-1',
  name: 'Ops bot',
  runtime: 'claude',
  model: 'sonnet',
  status: 'online',
  statusLabel: 'online',
  icon: 'bot',
  daemon: 'daemon-1',
  workdir: './services/api',
  workspace: { mode: 'scratch' },
  canEdit: false
} as unknown as Agent

const session = {
  id: 'session-1',
  title: 'Usage report',
  status: 'idle',
  statusLabel: 'idle',
  platform: 'webchat',
  channel: 'Chat',
  channelId: 'conv-1',
  user: 'sam',
  agentId: 'agent-1',
  agentName: 'Ops bot',
  steps: []
} as unknown as Session

vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [agent],
    allSessions: [session],
    getSessions: () => [session],
    sessionsLoading: false,
    crons: [],
    integrations: [],
    bots: [],
    daemons: [
      {
        daemonId: 'daemon-1',
        name: 'edge-1',
        status: 'online',
        runtimeModels: [],
        mcpServers: [],
        caps: { features: ['webchat-voice-v1'] }
      }
    ],
    memberSets: [],
    members: [],
    sessionActivityVersionById: {},
    sessionStreamGeneration: 0,
    revalidateSessionLists: () => {}
  })
}))

vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({
    activeOrg: { id: 'org-1', slug: 'acme' },
    myRole: 'collaborator',
    orgPath: (p: string) => `/acme${p}`
  })
}))

vi.mock('@/lib/profile', () => ({ useProfile: () => ({ user: { name: 'Sam' }, me: null }) }))
vi.mock('@/lib/acp-registry', () => ({ useAcpRegistry: () => ({}), acpRuntime: () => undefined }))
vi.mock('@/lib/stick-to-bottom', () => ({ useStickToBottom: () => ({ pin: () => {}, awayFromBottom: false }) }))
vi.mock('@/lib/auth', () => ({ isAuthConfigured: () => false }))
vi.mock('@/lib/use-session-list', () => ({
  useSessionList: () => ({ sessions: [], total: 0, isLoading: false, nextCursor: null, loadingMore: false })
}))

vi.mock('@/components/console/Shell', () => ({
  useCrumbSlot: () => ({ register: () => {} }),
  useMobileActionSlot: () => ({ action: null, register: () => {} })
}))

// Frozen: the transcript effect keys on `reconcileLiveSteps` by identity.
vi.mock('@/components/console/PlaygroundProvider', () => {
  const playground = {
    getPgSuggestion: () => undefined,
    getPgSession: () => undefined,
    getLiveSteps: () => live.steps,
    getBusyLaneAgentIds: () => [],
    reconcileLiveSteps: () => {},
    getPgImage: () => null,
    getPgFiles: () => [],
    setPgFiles: () => {},
    getPgWorktree: () => false,
    isPgBusy: () => false,
    isPgTurnUnstreamed: () => false,
    getPgRelayFeatures: () => ['webchat-voice-v1'],
    pgTranscribe: live.pgTranscribe,
    setPgImage: () => {},
    openPlayground: () => 'pg_new',
    pgSend: live.pgSend,
    pgAttach: () => {},
    getPgQueue: () => [],
    pgCancelQueued: () => {},
    pgAddAgent: () => {},
    pgSetModel: () => {},
    pgSetEffort: () => {},
    pgSetPermissionPreset: () => {},
    pgSetFast: () => {},
    pgSetWorktree: () => {},
    pgCancel: () => {},
    pgAnswerElicitation: () => {},
    setPgInput: () => {}
  }
  return { usePlayground: () => playground, usePgDraft: () => 'ship it', usePgDraftHasText: () => true }
})

import SessionDetailView from './SessionDetailView'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let container: HTMLDivElement | undefined
let root: ReturnType<typeof createRoot> | undefined

async function render() {
  await act(async () => {
    root?.render(<SessionDetailView />)
    await Promise.resolve()
  })
  await act(async () => {
    await Promise.resolve()
  })
}

const sendButton = () => container!.querySelector<HTMLButtonElement>('button.sendbtn')!
const mic = () => container!.querySelector<HTMLButtonElement>('button[data-voice-input]')
const box = () => container!.querySelector<HTMLTextAreaElement>('textarea[aria-autocomplete="list"]')!
const settle = (ms = 60) => act(async () => void (await new Promise((resolve) => setTimeout(resolve, ms))))
const enter = () =>
  act(async () => void box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))

const track = { stop: vi.fn() }
class FakeMediaRecorder {
  static isTypeSupported = (): boolean => true
  mimeType: string
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  constructor(_stream: unknown, options: { mimeType: string }) {
    this.mimeType = options.mimeType
  }
  start(): void {}
  stop(): void {
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob([new Uint8Array([7])]) })
      this.onstop?.()
    })
  }
}

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false
  })) as unknown as typeof window.matchMedia
  Object.assign(globalThis, { isSecureContext: true, MediaRecorder: FakeMediaRecorder })
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [track] }) }
  })
  window.__AC_ENV = { FEATURE_FLAGS: 'voice-input' }
  localStorage.setItem('ac.voice-notice', '1')
  live.steps = []
  live.pgSend.mockClear()
  live.pgTranscribe.mockReset()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = undefined
  root = undefined
  delete window.__AC_ENV
})

describe('the conversation composer with a recording open', () => {
  it('ends the recording on Enter and sends once the last phrase has arrived', async () => {
    let answer!: (outcome: { ok: true; text: string }) => void
    live.pgTranscribe.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await render()
    await settle()
    expect(mic()?.getAttribute('aria-label')).toBe('Voice input')
    expect(sendButton().disabled).toBe(false)

    await act(async () => mic()!.click())
    await settle()
    expect(mic()?.getAttribute('aria-pressed')).toBe('true')
    expect(sendButton().disabled).toBe(false)
    expect(sendButton().title).toBe('')
    await enter()
    await settle()
    expect(live.pgSend).not.toHaveBeenCalled()
    expect(mic()?.getAttribute('data-voice-input')).toBe('finishing')
    expect(sendButton().disabled).toBe(true)
    expect(sendButton().title).toContain('Esc')
    expect(live.pgTranscribe).toHaveBeenCalledWith(
      'session-1',
      { mimeType: 'audio/webm', data: btoa('\u0007') },
      expect.any(AbortSignal)
    )
    await enter()
    expect(live.pgSend).not.toHaveBeenCalled()

    await act(async () => answer({ ok: true, text: 'on Friday' }))
    await settle()
    expect(live.pgSend).toHaveBeenCalledTimes(1)
    expect(sendButton().title).toBe('')
    expect(track.stop).toHaveBeenCalled()
  })

  it('forgets the waiting send on Escape, and Enter then sends what is visible', async () => {
    let answer!: (outcome: { ok: true; text: string }) => void
    live.pgTranscribe.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await render()
    await settle()
    await act(async () => mic()!.click())
    await settle()
    await enter()
    await settle()
    expect(live.pgSend).not.toHaveBeenCalled()
    await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    await settle()
    expect(live.pgSend).not.toHaveBeenCalled()
    await enter()
    expect(live.pgSend).toHaveBeenCalledTimes(1)
    // The clip already on the wire keeps its turn until it is answered; the answer comes too late to send anything.
    await act(async () => answer({ ok: true, text: 'late' }))
    await settle()
    expect(live.pgSend).toHaveBeenCalledTimes(1)
  })
})
