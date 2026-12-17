// @vitest-environment happy-dom

// Labels and pending copy are product promises: a native-memory agent has no per-session gate (docs/product-conventions.md).
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

const put = vi.hoisted(() => vi.fn())
vi.mock(import('@/lib/api'), async (importOriginal) => ({ ...(await importOriginal()), putSessionVisibility: put }))
vi.mock('@/components/marks', () => ({ Spinner: () => <span data-testid="spinner" /> }))
vi.mock('@/components/ui', () => ({
  Icon: () => <span data-testid="icon" />,
  Button: ({ children, ...rest }: { children?: React.ReactNode }) => <button {...rest}>{children}</button>
}))

import { SessionVisibilityControl } from './SessionVisibilityControl'

let root: Root | undefined
let container: HTMLDivElement | undefined

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

describe('SessionVisibilityControl', () => {
  it('holds the fail-closed audience in place while session access is loading', async () => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(
        <SessionVisibilityControl
          sessionId="pending-session"
          visibility="private"
          canChange={false}
          loading
          onChanged={() => {}}
        />
      )
    })
    expect(container.textContent).toContain('Private')
    expect(container.querySelector('[data-testid="spinner"]')).not.toBeNull()
    expect(container.querySelector<HTMLElement>('[aria-label="Session visibility: Private (loading)"]')?.title).toBe(
      'Setting up session access'
    )
    expect(container.querySelector('button')).toBeNull()
  })

  it('shows the agent’s editors as a fixed audience, never a choice', async () => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(<SessionVisibilityControl sessionId="mail-1" visibility="editors" canChange onChanged={() => {}} />)
    })
    expect(container.textContent).toContain('People who can edit this agent')
    expect(container.querySelector<HTMLElement>('[title]')?.title).toBe(
      'Only people who can edit this agent can see this session.'
    )
    expect(container.querySelector('button')).toBeNull()
  })

  it('shows a schedule’s audience as fixed, and organization owners once it has no schedule', async () => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(
        <SessionVisibilityControl
          sessionId="run-1"
          visibility="schedule"
          scheduleAudience="selected"
          canChange
          onChanged={() => {}}
        />
      )
    })
    expect(container.textContent).toContain('People who can see this schedule')
    expect(container.querySelector('button')).toBeNull()
    await act(async () => {
      root?.render(
        <SessionVisibilityControl sessionId="run-1" visibility="schedule" canChange={false} onChanged={() => {}} />
      )
    })
    expect(container.textContent).toContain('Organization owners')
    expect(container.querySelector<HTMLElement>('[title]')?.title).toBe(
      'Only organization owners can see this session.'
    )
  })

  it('closes its menu on Escape from the trigger without letting the key reach a dialog around it', async () => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(<SessionVisibilityControl sessionId="acp-1" visibility="org" canChange onChanged={() => {}} />)
    })
    const trigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!
    await act(async () => trigger.click())
    expect(document.querySelector('[role="menu"]')).toBeTruthy()
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => void trigger.dispatchEvent(escape))
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(escape.defaultPrevented).toBe(true)
  })

  it('makes the session private at once, with no confirmation', async () => {
    put.mockResolvedValue({ visibility: 'private', state: 'pending', sharedWith: [] })
    const onChanged = vi.fn()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(<SessionVisibilityControl sessionId="acp-1" visibility="org" canChange onChanged={onChanged} />)
    })
    const everyone = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Everyone')
    expect(everyone?.title).toBe('Everyone in your organization can see this session.')
    await act(async () => everyone?.click())
    expect(document.body.textContent).toContain('Only you can see this session.')
    const privateButton = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Private'))
    await act(async () => privateButton?.click())
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(put).toHaveBeenCalledWith('acp-1', 'private')
    expect(onChanged).toHaveBeenCalledWith({ visibility: 'private', state: 'pending', sharedWith: [] })
  })

  it.each([
    [
      'promises the memory boundary on an ordinary (gated) agent',
      false,
      'Waiting for the daemon to confirm. Memory capture stops once it acknowledges.'
    ],
    ['withholds that promise on a native-memory agent', true, 'Waiting for the daemon to confirm the change']
  ])('%s while the change is pending', async (_, nativeMemory, title) => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(
        <SessionVisibilityControl
          sessionId="acp-1"
          visibility="private"
          state="pending"
          canChange
          nativeMemory={nativeMemory}
          onChanged={() => {}}
        />
      )
    })
    expect(container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.title).toBe(title)
  })

  it.each([
    ['feishu', 'Feishu'],
    ['lark', 'Lark']
  ] as const)('labels a settled %s external audience as %s members', async (feishuRegion, brand) => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(
        <SessionVisibilityControl
          sessionId="acp-1"
          visibility="external"
          externalProvider="feishu"
          externalResolution="settled"
          feishuRegion={feishuRegion}
          canChange={false}
          onChanged={() => {}}
        />
      )
    })
    expect(container.textContent).toContain(`${brand} members`)
    expect(container.querySelector('span')?.title).toBe('Anyone who can access the conversation can see this session.')
  })

  it.each([
    ['slack', 'Slack members', 'Anyone who can access the channel can see this session.'],
    ['github', 'GitHub members', 'Anyone who can access the repository can see this session.']
  ] as const)('explains the settled %s audience on hover', async (externalProvider, label, title) => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(
        <SessionVisibilityControl
          sessionId="acp-1"
          visibility="external"
          externalProvider={externalProvider}
          externalResolution="settled"
          canChange={false}
          onChanged={() => {}}
        />
      )
    })
    expect(container.textContent).toContain(label)
    expect(container.querySelector('span')?.title).toBe(title)
  })

  it.each([
    ['org', 'Everyone', 'Everyone in your organization can see this session.'],
    ['private', 'Private', 'Only you can see this session.']
  ] as const)('keeps the read-only %s audience tooltip concise', async (visibility, label, title) => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(
        <SessionVisibilityControl sessionId="acp-1" visibility={visibility} canChange={false} onChanged={() => {}} />
      )
    })
    expect(container.textContent).toContain(label)
    expect(container.querySelector('span')?.title).toBe(title)
  })
})
