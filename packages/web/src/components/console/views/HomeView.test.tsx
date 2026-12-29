// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Uses the REAL lib/data catalog helpers (modelCapability / effortChoicesFor /
// permissionModeChoicesFor / preferredModelFor) so the P1 logic actually runs;
// only the providers + heavy child components are stubbed. Each ComposerMenu
// records its props so tests can assert which run-selectors render and with what.
const mocks = vi.hoisted(() => ({
  agents: [] as Array<Record<string, unknown>>,
  daemons: [] as Array<Record<string, unknown>>,
  memberSets: [] as Array<Record<string, unknown>>,
  allSessions: [] as Array<Record<string, unknown>>,
  sessionRows: [] as Array<Record<string, unknown>>,
  menus: [] as Array<{ title: string; value: string; options: string[] }>,
  openPlayground: vi.fn(() => 'pg_1'),
  pgSend: vi.fn(),
  pgSetModel: vi.fn(),
  pgStageRuntime: vi.fn(),
  pgSetEffort: vi.fn(),
  pgSetPermissionPreset: vi.fn(),
  push: vi.fn(),
  openCoordinator: vi.fn(async (): Promise<{ conversationId: string; sessionId?: string }> => ({
    conversationId: 'conv-co'
  })),
  upload: vi.fn(),
  members: [] as Array<Record<string, unknown>>,
  picker: null as null | {
    primaryId: string
    people: Array<{ member: { userId: string }; cantUse?: string }>
    onTogglePerson(id: string): void
    onToggleAgent(id: string): void
  },
  stagePendingShare: vi.fn(),
  pgAttach: vi.fn(),
  pgDiscard: vi.fn(),
  voice: null as null | { sessionId: string | undefined; openSession(): Promise<string | undefined> }
}))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  openCoordinatorConversation: mocks.openCoordinator
}))

vi.mock('@/lib/session-share', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session-share')>()),
  stagePendingShare: mocks.stagePendingShare
}))

vi.mock('@/lib/decisions/provider', () => ({ useDecisionsPrototype: () => ({ decisions: [] }) }))
vi.mock('@/components/console/RuntimeModelSelect', () => ({
  RuntimeModelSelect: (props: {
    value: { runtime: string; model: string }
    source?: { runtimeModels: Array<{ runtime: string; models: string[] }> }
    decision?: { selected: boolean }
    settings?: Partial<Record<'effort' | 'approval', { value: string; options: readonly { value: string }[] }>>
    onChange(value: { runtime: string; model: string }): void
  }) => {
    mocks.menus.push({
      title: 'Model',
      value: props.decision?.selected ? 'By decision' : props.value.model,
      options: props.source?.runtimeModels.find((item) => item.runtime === props.value.runtime)?.models ?? []
    })
    // Effort and approval now live in the picker footer; report them the way the old chips did.
    for (const [key, title] of [
      ['effort', 'Effort'],
      ['approval', 'Permission']
    ] as const) {
      const control = props.decision?.selected ? undefined : props.settings?.[key]
      if (control) mocks.menus.push({ title, value: control.value, options: control.options.map((o) => o.value) })
    }
    return (
      <button data-runtime-choice onClick={() => props.onChange({ runtime: 'codex', model: 'code-model' })}>
        Choose runtime
      </button>
    )
  }
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }))
vi.mock('next/link', () => ({
  default: ({ children }: { children: React.ReactNode }) => <a>{children}</a>
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ orgPath: (p: string) => `/acme${p}`, activeOrg: { id: 'org-1' } })
}))
// Answers as the Control Plane does: `kind` keeps only those kinds, a `subsession` row a task and a `dream` platform's a dream.
vi.mock('@/lib/use-session-list', () => ({
  useSessionList: (orgId: string | null | undefined, filters: { kinds?: readonly string[] } = {}) => {
    const kindOf = (row: { subsession?: boolean; platform?: string }) =>
      row.subsession ? 'task' : row.platform === 'dream' ? 'dream' : 'conversation'
    const sessions = orgId
      ? mocks.sessionRows.filter((row) => !filters.kinds || filters.kinds.includes(kindOf(row)))
      : []
    return { sessions, total: sessions.length, isLoading: false }
  }
}))
// The fresh-org bounce is covered by its own logic (lib/onboarding); hold it open here.
vi.mock('@/lib/use-onboarding-redirect', () => ({ useOnboardingRedirect: () => false }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: mocks.agents,
    daemons: mocks.daemons,
    memberSets: mocks.memberSets,
    crons: [],
    allSessions: mocks.allSessions,
    usage24h: null,
    getAgent: () => undefined,
    loading: false,
    members: mocks.members,
    serviceAccounts: []
  })
}))
vi.mock('@/components/console/PlaygroundProvider', () => ({
  usePlayground: () => ({
    openPlayground: mocks.openPlayground,
    pgSend: mocks.pgSend,
    pgSetModel: mocks.pgSetModel,
    pgStageRuntime: mocks.pgStageRuntime,
    pgSetEffort: mocks.pgSetEffort,
    pgSetPermissionPreset: mocks.pgSetPermissionPreset,
    pgAttach: mocks.pgAttach,
    pgDiscard: mocks.pgDiscard
  })
}))
// The button's own behavior is its file's; here it is what the page hands it.
vi.mock('@/components/console/VoiceInputButton', () => ({
  VoiceInputButton: (props: NonNullable<typeof mocks.voice>) => {
    mocks.voice = props
    return null
  },
  VoiceFloat: () => null
}))
vi.mock('@/components/console/ChatWithPicker', () => ({
  ChatWithPicker: (props: NonNullable<typeof mocks.picker> & { agents: { id: string }[] }) => {
    mocks.menus.push({ title: 'Agent', value: props.primaryId, options: props.agents.map((a) => a.id) })
    mocks.picker = props
    return <div data-menu="Agent" />
  }
}))
vi.mock('@/components/console/ComposerMenu', () => ({
  ComposerMenu: (props: { title: string; value: string; options: { value: string }[] }) => {
    mocks.menus.push({ title: props.title, value: props.value, options: props.options.map((o) => o.value) })
    return <div data-menu={props.title} />
  }
}))
vi.mock('@/components/marks', () => ({
  AgentIconView: () => <span />,
  ModelMark: () => <span />,
  PlatformMark: () => <span />,
  LogoMark: () => <span />,
  LoadingState: () => <span>loading</span>,
  Spinner: () => <span />
}))
// prepareWebchatImage needs createImageBitmap/canvas (not in happy-dom); the
// pipeline itself is covered by webchat-image.test.ts.
vi.mock('@/lib/webchat-image', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webchat-image')>()),
  prepareWebchatImage: vi.fn(async () => ({ name: 'shot.webp', mimeType: 'image/webp', data: 'QUJD' }))
}))
vi.mock('@/lib/webchat-file', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webchat-file')>()),
  uploadWebchatFile: mocks.upload
}))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ user: { name: 'Riley Kim', initials: 'RK' }, me: null }) }))
vi.mock('@/components/ui', () => ({ Icon: () => <span /> }))

import HomeView from './HomeView'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLDivElement

const claudeCatalog = {
  models: [
    {
      id: 'claude-sonnet-4-5',
      efforts: [
        { value: 'low', label: 'Low' },
        { value: 'high', label: 'High' }
      ],
      defaultEffort: 'high'
    }
  ],
  permissionModes: [
    { value: 'default', name: 'Default' },
    { value: 'plan', name: 'Plan' }
  ],
  defaultModel: 'claude-sonnet-4-5',
  source: 'acp',
  observedAt: ''
}
const agent = (over: Record<string, unknown> = {}) => ({
  id: 'a1',
  name: 'bot',
  runtime: 'claude',
  model: '',
  reasoning: '',
  permissionMode: '',
  chatActions: 'settings',
  daemon: 'd1',
  status: 'online',
  icon: null,
  ...over
})
const daemon = (over: Record<string, unknown> = {}) => ({
  daemonId: 'd1',
  status: 'online',
  runtimeModels: [
    { runtime: 'claude', models: ['claude-sonnet-4-5'], modelCatalog: claudeCatalog, authRequired: false }
  ],
  ...over
})

const render = async () => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => root.render(<HomeView />))
}

const setFlags = (value: string) => {
  ;(window as unknown as { __AC_ENV?: Record<string, string> }).__AC_ENV = { FEATURE_FLAGS: value }
}

beforeEach(() => {
  mocks.menus = []
  mocks.memberSets = []
  mocks.allSessions = []
  mocks.sessionRows = []
  setFlags('daemon-pool')
  mocks.openPlayground.mockClear()
  mocks.pgSend.mockClear()
  mocks.pgSetModel.mockClear()
  mocks.pgStageRuntime.mockClear()
  mocks.pgSetEffort.mockClear()
  mocks.pgSetPermissionPreset.mockClear()
  mocks.push.mockClear()
  mocks.openCoordinator.mockClear()
  mocks.members = []
  mocks.picker = null
  mocks.stagePendingShare.mockClear()
  mocks.pgAttach.mockClear()
  mocks.pgDiscard.mockClear()
  mocks.openPlayground.mockReset().mockReturnValue('pg_1')
  mocks.voice = null
})
afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
})

const menu = (title: string) => mocks.menus.find((m) => m.title === title)

describe('HomeView run-selectors (catalog-aware)', () => {
  it.each([false, true])('keeps Decision automatic unless a runtime pair is selected (manual=%s)', async (manual) => {
    mocks.agents = [agent({ modelSelection: { decisionId: 'example-decision', rules: [] } })]
    mocks.daemons = [daemon()]
    await render()
    expect(menu('Model')?.value).toBe('By decision')
    expect(menu('Effort')).toBeUndefined()
    expect(menu('Permission')).toBeUndefined()
    if (manual) await act(async () => host.querySelector<HTMLButtonElement>('[data-runtime-choice]')!.click())
    const textarea = host.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Opening request')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => host.querySelector<HTMLButtonElement>('button.sendbtn')!.click())
    expect(mocks.pgSend).toHaveBeenCalled()
    expect(mocks.pgSetModel).not.toHaveBeenCalled()
    if (manual) {
      expect(mocks.pgStageRuntime).toHaveBeenCalledWith('pg_1', { runtime: 'codex', model: 'code-model' })
      // Another runtime than the agent's starts in its auto mode.
      expect(mocks.pgSetPermissionPreset).toHaveBeenCalledWith('pg_1', 'a1', 'agent')
    } else {
      expect(mocks.pgStageRuntime).not.toHaveBeenCalled()
      expect(mocks.pgSetEffort).not.toHaveBeenCalled()
      expect(mocks.pgSetPermissionPreset).not.toHaveBeenCalled()
    }
  })

  it('resolves a blank stored model to the daemon default (shown == what runs)', async () => {
    mocks.agents = [agent({ model: '' })]
    mocks.daemons = [daemon()]
    await render()
    expect(menu('Model')?.value).toBe('claude-sonnet-4-5')
    expect(menu('Effort')?.value).toBe('high') // catalog defaultEffort
    expect(menu('Permission')?.value).toBe('default')
  })

  it('resolves a stored effort the selected model does not offer, and STAGES the resolved value on send', async () => {
    const lowMed = {
      models: [
        {
          id: 'm-lowmed',
          efforts: [
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' }
          ],
          defaultEffort: 'medium'
        }
      ],
      permissionModes: [{ value: 'default', name: 'Default' }],
      defaultModel: 'm-lowmed',
      source: 'acp',
      observedAt: ''
    }
    mocks.agents = [agent({ model: 'm-lowmed', reasoning: 'xhigh' })] // stored xhigh not offered by m-lowmed
    mocks.daemons = [
      daemon({
        runtimeModels: [{ runtime: 'claude', models: ['m-lowmed'], modelCatalog: lowMed, authRequired: false }]
      })
    ]
    await render()
    // Displayed effort is resolved to an offered level, not the phantom `xhigh`.
    expect(menu('Effort')?.value).toBe('medium')
    // …and send stages exactly that (never `xhigh`).
    const ta = host.querySelector('textarea')!
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setValue.call(ta, 'hi')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button.sendbtn')!.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(mocks.pgSetModel).toHaveBeenCalledWith('pg_1', 'a1', 'm-lowmed')
    expect(mocks.pgSetEffort).toHaveBeenCalledWith('pg_1', 'a1', 'medium')
    expect(mocks.pgSend).toHaveBeenCalled()
  })

  it('stages an offered level for blank reasoning when the catalog entry has no defaultEffort', async () => {
    // Phase-2 shape: efforts present, defaultEffort intentionally absent.
    const noDefault = {
      models: [
        {
          id: 'm-nodef',
          efforts: [
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' }
          ]
        }
      ],
      permissionModes: [{ value: 'default', name: 'Default' }],
      defaultModel: 'm-nodef',
      source: 'acp',
      observedAt: ''
    }
    mocks.agents = [agent({ model: 'm-nodef', reasoning: '' })] // blank stored effort
    mocks.daemons = [
      daemon({
        runtimeModels: [{ runtime: 'claude', models: ['m-nodef'], modelCatalog: noDefault, authRequired: false }]
      })
    ]
    await render()
    // Not blank: falls back to the first offered level, so the pill can't claim a level the turn won't run.
    expect(menu('Effort')?.value).toBe('low')
    const ta = host.querySelector('textarea')!
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setValue.call(ta, 'hi')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button.sendbtn')!.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(mocks.pgSetEffort).toHaveBeenCalledWith('pg_1', 'a1', 'low') // displayed == staged
  })

  it('hides Effort/Permission for a runtime with no such vocabulary (opencode)', async () => {
    mocks.agents = [agent({ id: 'a2', runtime: 'opencode', daemon: 'd2' })]
    mocks.daemons = [
      daemon({
        daemonId: 'd2',
        runtimeModels: [
          { runtime: 'opencode', models: ['deepseek/deepseek-v4'], modelCatalog: undefined, authRequired: false }
        ]
      })
    ]
    await render()
    expect(menu('Model')).toBeTruthy()
    expect(menu('Effort')).toBeUndefined()
    expect(menu('Permission')).toBeUndefined()
  })

  it('shows and stages the Codex permission mode the runtime reports', async () => {
    const codexCatalog = {
      models: [{ id: 'gpt-5.6-sol' }],
      permissionModes: [
        { value: 'read-only', name: 'Ask for approval' },
        { value: 'agent', name: 'Approve for me' },
        { value: 'agent-full-access', name: 'Full access' }
      ],
      defaultModel: 'gpt-5.6-sol',
      defaultPermissionMode: 'agent',
      source: 'acp',
      observedAt: ''
    }
    mocks.agents = [
      agent({
        runtime: 'codex',
        model: 'gpt-5.6-sol',
        permissionMode: 'agent'
      })
    ]
    mocks.daemons = [
      daemon({
        runtimeModels: [{ runtime: 'codex', models: ['gpt-5.6-sol'], modelCatalog: codexCatalog, authRequired: false }]
      })
    ]
    await render()
    expect(menu('Permission')).toMatchObject({
      value: 'agent',
      options: ['read-only', 'agent', 'agent-full-access']
    })

    const ta = host.querySelector('textarea')!
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setValue.call(ta, 'hi')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button.sendbtn')!.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(mocks.pgSetPermissionPreset).toHaveBeenCalledWith('pg_1', 'a1', 'agent')
  })
})

describe('HomeView attach', () => {
  it.each(['picker', 'drop', 'paste'])(
    'keeps a mixed %s selection until each upload succeeds or is removed',
    async (method) => {
      mocks.agents = [agent()]
      mocks.daemons = [daemon({ caps: { features: ['file-transfer-v2', 'webchat-upload-previews-v1'] } })]
      window.__AC_ENV = { ...window.__AC_ENV, FILE_TRANSFER_MAX_BYTES: '1048576' }
      mocks.upload
        .mockReset()
        .mockRejectedValueOnce(new Error('Upload interrupted'))
        .mockImplementation(async (_agent: string, file: File) => ({
          uploadId: crypto.randomUUID(),
          name: file.name,
          mimeType: file.type,
          size: file.size,
          sha256: 'A'.repeat(43) + '='
        }))
      await render()
      const files = [
        new File(['image'], 'shot.png', { type: 'image/png' }),
        new File(['report'], 'report.pdf', { type: 'application/pdf' }),
        ...Array.from({ length: 8 }, (_, i) => new File(['text'], `note-${i}.txt`, { type: 'text/plain' }))
      ]
      const input = host.querySelector<HTMLInputElement>('input[type="file"]')!
      expect(input.multiple).toBe(true)
      await act(async () => {
        if (method === 'picker') {
          Object.defineProperty(input, 'files', { value: files })
          input.dispatchEvent(new Event('change', { bubbles: true }))
        } else {
          const event = new Event(method, { bubbles: true, cancelable: true })
          Object.defineProperty(event, method === 'drop' ? 'dataTransfer' : 'clipboardData', {
            value: { files, items: [] }
          })
          host.querySelector('textarea')!.dispatchEvent(event)
        }
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      const send = host.querySelector<HTMLButtonElement>('button.sendbtn')!
      expect(host.querySelectorAll('[data-composer-file]')).toHaveLength(10)
      expect(send.disabled).toBe(true)
      await act(async () => {
        host.querySelector<HTMLButtonElement>('button[aria-label="Retry shot.png"]')!.click()
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(send.disabled).toBe(false)
      expect(host.querySelector('img')?.alt).toBe('shot.png')
      await act(async () => {
        const event = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'dataTransfer', { value: { files: [files[1]], items: [] } })
        host.querySelector('textarea')!.dispatchEvent(event)
      })
      expect(host.textContent).toContain('At most 10 files')
      expect(host.querySelectorAll('[data-composer-file]')).toHaveLength(10)
      await act(async () => {
        send.click()
      })
      const sent = mocks.pgSend.mock.calls[0]?.[7]
      expect(sent).toEqual([
        expect.objectContaining({ name: 'shot.png', preview: expect.objectContaining({ data: 'QUJD' }) }),
        expect.objectContaining({ name: 'report.pdf' }),
        ...files.slice(2).map((file) => expect.objectContaining({ name: file.name }))
      ])
    }
  )

  it('sends an attached image with the first turn (image-only send allowed)', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [daemon()]
    await render()
    const sendBtn = host.querySelector<HTMLButtonElement>('button.sendbtn')!
    expect(sendBtn.disabled).toBe(true) // no text, no image yet
    const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]')!
    await act(async () => {
      Object.defineProperty(fileInput, 'files', { value: [new File(['x'], 'shot.png', { type: 'image/png' })] })
      fileInput.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(host.querySelector('img')).toBeTruthy() // preview chip
    expect(sendBtn.disabled).toBe(false) // image alone enables send
    await act(async () => {
      sendBtn.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    // The image rides pgSend's explicit argument (the session id is minted in the same tick).
    expect(mocks.pgSend).toHaveBeenCalledWith(
      'pg_1',
      'a1',
      '',
      undefined,
      undefined,
      expect.objectContaining({ data: 'QUJD', mimeType: 'image/webp' }),
      undefined,
      []
    )
    expect(host.querySelector('img')).toBeNull() // composer cleared after send
  })
})

describe('HomeView readiness gate', () => {
  it('shows the offline banner when the selected agent’s daemon is not serving', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [daemon({ status: 'offline' })]
    await render()
    expect(host.textContent).toContain('is offline')
  })

  it('shows the no-runtime banner when the daemon runtime requires auth', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [
      daemon({
        runtimeModels: [
          { runtime: 'claude', models: ['claude-sonnet-4-5'], modelCatalog: claudeCatalog, authRequired: true }
        ]
      })
    ]
    await render()
    expect(host.textContent).toContain('No AI runtime is signed in')
  })

  it.each([
    ['microsandbox', true],
    ['srt', false],
    ['host', false]
  ])(
    'requires the image binary only for a strategy that starts the image’s install (%s)',
    async (execution, missing) => {
      mocks.agents = [agent({ execution })]
      mocks.daemons = [
        daemon({
          runtimeModels: [
            {
              runtime: 'claude',
              models: ['claude-sonnet-4-5'],
              modelCatalog: claudeCatalog,
              unavailableReason: 'image-binary-missing'
            }
          ]
        })
      ]
      await render()
      expect(host.textContent?.includes('Binary not installed in image')).toBe(missing)
      expect(host.textContent).not.toContain('No AI runtime is signed in')
    }
  )

  it('reads the image binary from the runtime’s entry for the agent’s strategy when the daemon reports one', async () => {
    mocks.agents = [agent({ execution: 'microsandbox' })]
    mocks.daemons = [
      daemon({
        runtimeModels: [
          {
            runtime: 'claude',
            models: ['claude-sonnet-4-5'],
            modelCatalog: claudeCatalog,
            strategies: { microsandbox: { available: false, unavailableReason: 'the image lacks it' } }
          }
        ]
      })
    ]
    await render()
    expect(host.textContent).toContain('Binary not installed in image')
  })

  it('shows no banner when the selected agent’s daemon is healthy but ANOTHER daemon is not', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [
      daemon(),
      daemon({
        daemonId: 'd2',
        status: 'offline',
        runtimeModels: [
          { runtime: 'claude', models: ['claude-sonnet-4-5'], modelCatalog: claudeCatalog, authRequired: true }
        ]
      })
    ]
    await render()
    expect(host.textContent).not.toContain('is offline')
    expect(host.textContent).not.toContain('No AI runtime is signed in')
  })

  it('defaults past a NOT-ready agentconnect preset to a ready agent (no banner for an unused daemon)', async () => {
    mocks.agents = [agent({ id: 'a-pre', name: 'agentconnect', daemon: 'd2' }), agent({ id: 'a1', name: 'bot' })]
    mocks.daemons = [daemon(), daemon({ daemonId: 'd2', status: 'offline' })]
    await render()
    expect(mocks.menus.find((m) => m.title === 'Agent')?.value).toBe('a1')
    expect(host.textContent).not.toContain('is offline')
  })

  it('still prefers the agentconnect preset when it is ready', async () => {
    mocks.agents = [agent({ id: 'a1', name: 'bot' }), agent({ id: 'a-pre', name: 'agentconnect' })]
    mocks.daemons = [daemon()]
    await render()
    expect(mocks.menus.find((m) => m.title === 'Agent')?.value).toBe('a-pre')
  })
})

// A pool or group agent names no member — `daemon` carries the set sentinel — so resolving its
// daemon BY ID found nothing. Nothing reads as "no runtime reported a login problem", which is why
// such an agent was never blocked and its real model catalog never reached the composer.
describe('HomeView readiness through the placement', () => {
  const onPool = (over: Record<string, unknown> = {}) =>
    agent({ daemon: 'pool', placementKind: 'set', setId: null, placementReady: true, ...over })
  const poolMember = (authRequired: boolean) =>
    daemon({
      daemonId: 'pod-a',
      pool: true,
      memberSetId: 'set-pool',
      name: 'AgentConnect Cloud',
      runtimeModels: [{ runtime: 'claude', models: ['claude-sonnet-4-5'], modelCatalog: claudeCatalog, authRequired }]
    })

  it('blocks a pool agent whose runtime needs a login, and names what it runs on', async () => {
    mocks.agents = [onPool()]
    mocks.daemons = [poolMember(true)]
    await render()
    expect(host.textContent).toContain('No AI runtime is signed in')
    expect(host.textContent).toContain('Kubernetes cluster')
  })

  it('leaves it startable when the pool member is signed in', async () => {
    mocks.agents = [onPool()]
    mocks.daemons = [poolMember(false)]
    await render()
    expect(host.textContent).not.toContain('No AI runtime is signed in')
  })

  it('reads the pool’s own model catalog, not the static fallback', async () => {
    mocks.agents = [onPool({ model: '' })]
    mocks.daemons = [poolMember(false)]
    await render()
    expect(menu('Model')?.value).toBe('claude-sonnet-4-5')
    expect(menu('Effort')?.value).toBe('high')
  })

  it('resolves a GROUP placement to its own member, never to a pool member', async () => {
    mocks.agents = [onPool({ placementKind: 'set', setId: 'set-lab' })]
    mocks.memberSets = [{ setId: 'set-lab', name: 'lab', memberDaemonIds: ['dmn-lab'], agentCount: 1 }]
    mocks.daemons = [
      poolMember(false),
      daemon({
        daemonId: 'dmn-lab',
        memberSetId: 'set-lab',
        name: 'lab-box',
        runtimeModels: [
          { runtime: 'claude', models: ['claude-sonnet-4-5'], modelCatalog: claudeCatalog, authRequired: true }
        ]
      })
    ]
    await render()
    expect(host.textContent).toContain('No AI runtime is signed in')
    expect(host.textContent).toContain('lab')
  })
})

// Agents, daemons and member sets are three independent reads. Readiness depends on all three, so
// the default-agent memo has to as well — a group placement reads as the POOL until its group
// resolves, which is exactly the window in which an auth-blocked agent looks startable.
describe('HomeView default agent across a late member-set read', () => {
  const catalogFor = (authRequired: boolean) => [
    { runtime: 'claude', models: ['claude-sonnet-4-5'], modelCatalog: claudeCatalog, authRequired }
  ]

  it('re-picks the default once the group resolves the preset as auth-blocked', async () => {
    // The preset sits on a group whose member needs a login; another agent on a machine is ready.
    mocks.agents = [
      agent({
        id: 'preset',
        name: 'agentconnect',
        daemon: 'pool',
        placementKind: 'set',
        setId: 'set-lab',
        placementReady: true
      }),
      agent({ id: 'ready', name: 'other', daemon: 'dmn-1' })
    ]
    mocks.daemons = [
      daemon({ daemonId: 'pod-a', pool: true, memberSetId: 'set-pool', runtimeModels: catalogFor(false) }),
      daemon({ daemonId: 'dmn-lab', memberSetId: 'set-lab', runtimeModels: catalogFor(true) }),
      daemon({ daemonId: 'dmn-1', runtimeModels: catalogFor(false) })
    ]
    // Member sets have not landed: the group placement reads as the pool, whose member IS signed
    // in, so the preset looks ready and is chosen.
    await render()
    expect(host.textContent).not.toContain('No AI runtime is signed in')

    // The SAME mount then receives the group list — a re-render, not a remount, because a remount
    // rebuilds the memo and would pass either way.
    mocks.memberSets = [{ setId: 'set-lab', name: 'lab', memberDaemonIds: ['dmn-lab'], agentCount: 1 }]
    await act(async () => root.render(<HomeView />))
    // With the group known the preset is auth-blocked, so the default moves to the ready agent and
    // no banner shows. While `memberSets` was not an input, the stale preset stayed selected.
    expect(host.textContent).not.toContain('No AI runtime is signed in')
  })
})

// Placement actions must open a reachable page even when the pool feature flag is off.
describe('HomeView blocked-banner placement action', () => {
  const blockedOnGroup = () => {
    mocks.agents = [agent({ daemon: 'pool', placementKind: 'set', setId: 'set-lab', placementReady: true })]
    mocks.memberSets = [{ setId: 'set-lab', name: 'lab', memberDaemonIds: ['dmn-lab'], agentCount: 1 }]
    mocks.daemons = [
      daemon({
        daemonId: 'dmn-lab',
        memberSetId: 'set-lab',
        runtimeModels: [
          { runtime: 'claude', models: ['claude-sonnet-4-5'], modelCatalog: claudeCatalog, authRequired: true }
        ]
      })
    ]
  }
  const clickAction = () => {
    const btn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Fix')
    if (!btn) throw new Error('Fix action not rendered')
    act(() => btn.click())
  }

  it('opens the group without feature flags', async () => {
    setFlags('')
    blockedOnGroup()
    await render()
    clickAction()
    expect(mocks.push).toHaveBeenCalledWith('/acme/daemons/groups/set-lab')
  })

  it('falls back to Infra for a pool placement behind the pool flag', async () => {
    setFlags('')
    mocks.agents = [agent({ daemon: 'pool', placementKind: 'set', setId: null, placementReady: true })]
    mocks.daemons = [
      daemon({
        daemonId: 'pod-a',
        pool: true,
        memberSetId: 'set-pool',
        runtimeModels: [
          { runtime: 'claude', models: ['claude-sonnet-4-5'], modelCatalog: claudeCatalog, authRequired: true }
        ]
      })
    ]
    await render()
    clickAction()
    expect(mocks.push).toHaveBeenCalledWith('/acme/daemons')
  })
})

describe('HomeView Recent', () => {
  const row = (over: Record<string, unknown>) => ({
    agentId: 'a1',
    agentName: 'bot',
    platform: 'slack',
    channel: '#eng',
    time: '2m',
    status: 'idle',
    steps: [],
    ...over
  })
  const conversation = row({ id: 's-real', title: 'Release checklist' })
  const task = row({ id: 's-task', title: 'Follow-up check on the release', subsession: true })

  it('leaves tasks out, as All sessions does, while the shared window keeps them', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [daemon()]
    mocks.allSessions = [task, conversation]
    mocks.sessionRows = [task, conversation]
    await render()
    expect(host.textContent).toContain('Release checklist')
    expect(host.textContent).not.toContain('Follow-up check on the release')
  })

  it('leaves memory dream sessions out', async () => {
    const dream = row({ id: 's-dream', title: 'Consolidate memory', platform: 'dream' })
    mocks.agents = [agent()]
    mocks.daemons = [daemon()]
    mocks.allSessions = [dream, conversation]
    mocks.sessionRows = [dream, conversation]
    await render()
    expect(host.textContent).toContain('Release checklist')
    expect(host.textContent).not.toContain('Consolidate memory')
  })
})

// auto-session-mode.md §10: one agent whose daemon reads Auto opens the member's private coordinator with it.
describe('HomeView coordinator entry', () => {
  const autoDaemon = () => daemon({ caps: { features: ['session-mode-auto-v1'] } })
  const sendText = async (text: string) => {
    const ta = host.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, text)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button.sendbtn')!.click()
      await new Promise((r) => setTimeout(r, 0))
    })
  }

  it('sends into the coordinator session it already has, with none of the run choices', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [autoDaemon()]
    mocks.openCoordinator.mockResolvedValueOnce({ conversationId: 'conv-co', sessionId: 'sess-co' })
    await render()
    expect(menu('Model')).toBeUndefined()
    await sendText('fix the retry')
    expect(mocks.openCoordinator).toHaveBeenCalledWith('org-1', 'a1')
    expect(mocks.openPlayground).not.toHaveBeenCalled()
    expect(mocks.pgSetModel).not.toHaveBeenCalled()
    expect(mocks.pgSend).toHaveBeenCalledWith(
      'sess-co',
      'a1',
      'fix the retry',
      'conv-co',
      undefined,
      undefined,
      undefined,
      []
    )
    expect(mocks.push).toHaveBeenCalledWith('/acme/sessions/sess-co')
  })

  it('opens a live session on the coordinator conversation before it has one', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [autoDaemon()]
    await render()
    await sendText('hello')
    expect(mocks.openPlayground).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1' }), undefined, {
      conversationId: 'conv-co',
      coordinator: true
    })
    expect(mocks.pgSend).toHaveBeenCalledWith('pg_1', 'a1', 'hello', 'conv-co', undefined, undefined, undefined, [])
    expect(mocks.push).toHaveBeenCalledWith('/acme/sessions/pg_1')
  })

  it('keeps the draft and retries the coordinator when entry fails, leaving other agents ordinary', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [autoDaemon()]
    mocks.openCoordinator.mockRejectedValueOnce(new Error('409'))
    await render()
    await sendText('hello')
    expect(mocks.openPlayground).not.toHaveBeenCalled()
    expect(mocks.pgSend).not.toHaveBeenCalled()
    expect(host.querySelector('textarea')!.value).toBe('hello')
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Your message is still here')
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click()
    })
    expect(mocks.openPlayground).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1' }), undefined, {
      conversationId: 'conv-co',
      coordinator: true
    })
    expect(mocks.pgSend).toHaveBeenCalledTimes(1)
    expect(host.querySelector('textarea')!.value).toBe('')
    act(() => root.unmount())
    mocks.openCoordinator.mockClear()
    mocks.daemons = [daemon()]
    await render()
    expect(menu('Model')).toBeTruthy()
    await sendText('hello')
    expect(mocks.openCoordinator).not.toHaveBeenCalled()
  })

  it('holds the draft and attachments steady while opening the coordinator', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [autoDaemon()]
    let opened!: (entry: { conversationId: string }) => void
    mocks.openCoordinator.mockImplementationOnce(() => new Promise((resolve) => (opened = resolve)))
    await render()
    await sendText('hello')
    expect(host.querySelector('textarea')!.disabled).toBe(true)
    expect(host.querySelector<HTMLInputElement>('input[type="file"]')!.disabled).toBe(true)
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Attach a file"]')!.disabled).toBe(true)
    await sendText('hello')
    expect(mocks.openCoordinator).toHaveBeenCalledTimes(1)
    expect(mocks.pgSend).not.toHaveBeenCalled()
    expect(host.querySelector('textarea')!.value).toBe('hello')
    await act(async () => opened({ conversationId: 'conv-co' }))
    expect(mocks.pgSend).toHaveBeenCalledTimes(1)
    expect(host.querySelector('textarea')!.value).toBe('')
  })
})

describe('HomeView people', () => {
  const member = (userId: string, name: string, over: Record<string, unknown> = {}) => ({
    userId,
    name,
    email: `${userId}@example.test`,
    picture: null,
    role: 'collaborator',
    isCurrentUser: false,
    joinedAt: '',
    ...over
  })
  const sendText = async (text: string) => {
    const ta = host.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, text)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button.sendbtn')!.click()
      await new Promise((r) => setTimeout(r, 0))
    })
  }

  it('opens an ordinary conversation shared with the people picked, never the coordinator', async () => {
    mocks.agents = [agent({ visibility: 'org' })]
    mocks.daemons = [daemon({ caps: { features: ['session-mode-auto-v1'] } })]
    mocks.members = [member('u-me', 'Riley Kim', { isCurrentUser: true, role: 'owner' }), member('u-sam', 'Sam Lin')]
    await render()
    expect(mocks.picker!.people.map((p) => p.member.userId)).toEqual(['u-sam'])
    await act(async () => mocks.picker!.onTogglePerson('u-sam'))
    expect(menu('Model')).toBeTruthy()
    await sendText('hello')
    expect(mocks.openCoordinator).not.toHaveBeenCalled()
    expect(mocks.openPlayground).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1' }), [], undefined)
    expect(mocks.stagePendingShare).toHaveBeenCalledWith('pg_1', ['u-sam'])
    expect(mocks.pgSend).toHaveBeenCalledWith('pg_1', 'a1', 'hello', undefined, undefined, undefined, undefined, [])
  })

  it('offers only people who can use every agent, and holds the message while a picked one cannot', async () => {
    mocks.agents = [
      agent({ visibility: 'org' }),
      agent({ id: 'a2', name: 'deploy', visibility: 'restricted', sharedWith: ['u-ana'] })
    ]
    mocks.daemons = [daemon()]
    mocks.members = [member('u-sam', 'Sam Lin'), member('u-ana', 'Ana Kim')]
    await render()
    await act(async () => mocks.picker!.onTogglePerson('u-sam'))
    await act(async () => mocks.picker!.onToggleAgent('a2'))
    expect(mocks.picker!.people.map((p) => [p.member.userId, p.cantUse])).toEqual([
      ['u-sam', 'deploy'],
      ['u-ana', undefined]
    ])
    expect(host.textContent).toContain('Sam Lin can’t use deploy.')
    expect(host.querySelector<HTMLButtonElement>('button.sendbtn')!.disabled).toBe(true)
    const remove = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Remove Sam Lin')!
    await act(async () => remove.click())
    expect(host.textContent).not.toContain('can’t use')
    await sendText('ship it')
    expect(mocks.openPlayground).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a1' }),
      [expect.objectContaining({ id: 'a2' })],
      undefined
    )
    expect(mocks.stagePendingShare).toHaveBeenCalledWith('pg_1', [])
  })
})

describe('HomeView dictation', () => {
  const sendText = async (text: string) => {
    const ta = host.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, text)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button.sendbtn')!.click()
      await new Promise((r) => setTimeout(r, 0))
    })
  }
  const openSession = async (): Promise<string | undefined> => {
    let id: string | undefined
    await act(async () => void (id = await mocks.voice!.openSession()))
    return id
  }
  const leave = () => act(async () => root.render(<div />))

  it('opens the conversation Send would open when a clip asks for it, and Send reuses it', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [daemon()]
    await render()
    expect(mocks.voice!.sessionId).toBeUndefined()
    expect(mocks.openPlayground).not.toHaveBeenCalled()
    expect(await openSession()).toBe('pg_1')
    expect(mocks.openPlayground).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1' }), [], undefined)
    expect(mocks.voice!.sessionId).toBe('pg_1')
    expect(await openSession()).toBe('pg_1')
    expect(mocks.openPlayground).toHaveBeenCalledTimes(1)

    await sendText('hello')
    expect(mocks.openPlayground).toHaveBeenCalledTimes(1)
    expect(mocks.pgSend).toHaveBeenCalledWith('pg_1', 'a1', 'hello', undefined, undefined, undefined, undefined, [])
    await leave()
    expect(mocks.pgDiscard).not.toHaveBeenCalled()
  })

  it('discards a conversation it opened when the page is left without sending', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [daemon()]
    await render()
    await openSession()
    await leave()
    expect(mocks.pgDiscard).toHaveBeenCalledWith('pg_1')
  })

  it('discards it as soon as the selection changes, and the next clip opens the new selection\u2019s', async () => {
    mocks.agents = [agent(), agent({ id: 'a2', name: 'deploy' })]
    mocks.daemons = [daemon()]
    await render()
    await openSession()
    mocks.openPlayground.mockReturnValue('pg_2')
    await act(async () => mocks.picker!.onToggleAgent('a2'))
    expect(mocks.pgDiscard).toHaveBeenCalledWith('pg_1')
    expect(mocks.voice!.sessionId).toBeUndefined()
    expect(await openSession()).toBe('pg_2')
    expect(mocks.openPlayground).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'a1' }),
      [expect.objectContaining({ id: 'a2' })],
      undefined
    )
    await sendText('hello')
    expect(mocks.openPlayground).toHaveBeenCalledTimes(2)
    expect(mocks.pgSend.mock.calls[0]![0]).toBe('pg_2')
    expect(mocks.pgDiscard).toHaveBeenCalledTimes(1)
  })

  it('opens nothing for a coordinator that answers after the page is left or the selection changed', async () => {
    mocks.agents = [agent(), agent({ id: 'a2', name: 'deploy' })]
    mocks.daemons = [daemon({ caps: { features: ['session-mode-auto-v1'] } })]
    const answers: Array<(entry: { conversationId: string; sessionId?: string }) => void> = []
    const pending = () =>
      new Promise<{ conversationId: string; sessionId?: string }>((resolve) => answers.push(resolve))
    mocks.openCoordinator.mockImplementationOnce(pending).mockImplementationOnce(pending)
    await render()
    const first = mocks.voice!.openSession()
    await act(async () => mocks.picker!.onToggleAgent('a2'))
    await act(async () => answers[0]!({ conversationId: 'conv-co', sessionId: 'sess-co' }))
    expect(await first).toBeUndefined()
    await act(async () => mocks.picker!.onToggleAgent('a2'))
    const second = mocks.voice!.openSession()
    await leave()
    await act(async () => answers[1]!({ conversationId: 'conv-co' }))
    expect(await second).toBeUndefined()
    expect(mocks.pgAttach).not.toHaveBeenCalled()
    expect(mocks.openPlayground).not.toHaveBeenCalled()
    expect(mocks.pgDiscard).not.toHaveBeenCalled()
  })

  it('attaches the coordinator session the member already has, and leaves it alone', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [daemon({ caps: { features: ['session-mode-auto-v1'] } })]
    mocks.openCoordinator.mockResolvedValueOnce({ conversationId: 'conv-co', sessionId: 'sess-co' })
    await render()
    expect(await openSession()).toBe('sess-co')
    expect(mocks.pgAttach).toHaveBeenCalledWith('sess-co', 'a1', 'conv-co')
    expect(mocks.openPlayground).not.toHaveBeenCalled()
    expect(mocks.voice!.sessionId).toBe('sess-co')
    await leave()
    expect(mocks.pgDiscard).not.toHaveBeenCalled()
  })

  it('reuses the session it opened on a coordinator conversation that had none', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [daemon({ caps: { features: ['session-mode-auto-v1'] } })]
    await render()
    expect(await openSession()).toBe('pg_1')
    expect(mocks.openPlayground).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1' }), undefined, {
      conversationId: 'conv-co',
      coordinator: true
    })
    await sendText('hello')
    expect(mocks.openPlayground).toHaveBeenCalledTimes(1)
    expect(mocks.pgSend).toHaveBeenCalledWith('pg_1', 'a1', 'hello', 'conv-co', undefined, undefined, undefined, [])
    expect(mocks.pgDiscard).not.toHaveBeenCalled()
  })

  it('asks the coordinator again for the next clip when it did not open', async () => {
    mocks.agents = [agent()]
    mocks.daemons = [daemon({ caps: { features: ['session-mode-auto-v1'] } })]
    mocks.openCoordinator.mockRejectedValueOnce(new Error('refused'))
    await render()
    expect(await openSession()).toBeUndefined()
    expect(await openSession()).toBe('pg_1')
    expect(mocks.openCoordinator).toHaveBeenCalledTimes(2)
  })
})
