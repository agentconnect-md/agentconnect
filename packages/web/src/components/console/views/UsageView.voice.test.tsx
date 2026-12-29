// @vitest-environment happy-dom

// webchat-voice-input.md §5.2: the Usage page shows what dictation ran, as two numbers, and nothing where none did.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UsageDto } from '@/lib/api'

const base: UsageDto = {
  from: '2026-10-01T00:00:00.000Z',
  to: '2026-10-30T00:00:00.000Z',
  totals: { sessions: 0, totalTokens: 0, costAmount: '0', costCurrency: 'USD' },
  agents: [],
  models: [],
  sources: [],
  series: { bucket: 'day', points: [] }
}
let usage: UsageDto = base

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams('range=d30')
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({
    orgPath: (path: string) => `/example-org${path}`,
    activeOrg: { id: 'org-1' },
    orgs: [{ id: 'org-1' }],
    loading: false,
    error: null
  })
}))
vi.mock('@/lib/data-context', () => ({ useConsoleData: () => ({ agents: [] }) }))
vi.mock('@/lib/api', async (original) => ({
  ...(await original<typeof import('@/lib/api')>()),
  fetchUsage: vi.fn(async () => usage)
}))
// The Computers section fetches for itself and is not what this test reads.
vi.mock('@/components/console/ComputerUsageSection', () => ({ default: () => null }))
// The chart has no size to lay out in the test environment, and is not what this test reads.
vi.mock('recharts', () => {
  const none = () => null
  return { Bar: none, BarChart: none, Legend: none, ResponsiveContainer: none, Tooltip: none, XAxis: none }
})

const UsageView = (await import('./UsageView')).default

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | undefined
let host: HTMLDivElement | undefined

afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
})

async function mount(dto: UsageDto): Promise<Element | null> {
  usage = dto
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root?.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <UsageView />
      </SWRConfig>
    )
  })
  await act(async () => {})
  return document.querySelector('[data-voice-input-usage]')
}

describe('UsageView, voice input', () => {
  it('shows the minutes transcribed and the clips dictated', async () => {
    const section = await mount({ ...base, voiceInput: { calls: 12, billedSeconds: 754 } })
    expect(section?.querySelector('h2')?.textContent).toBe('Voice inputCounted by UTC day')
    expect(section?.querySelector('.statlbl')?.textContent).toBe('Minutes transcribed')
    expect(section?.querySelector('.statval')?.textContent).toBe('12.6')
    expect(section?.textContent).toContain('12 clips dictated')
  })

  it('names one clip in the singular', async () => {
    const section = await mount({ ...base, voiceInput: { calls: 1, billedSeconds: 30 } })
    expect(section?.textContent).toContain('1 clip dictated')
    expect(section?.querySelector('.statval')?.textContent).toBe('0.5')
  })

  it('shows nothing where no clip was dictated, or the Control Plane reports no count', async () => {
    expect(await mount({ ...base, voiceInput: { calls: 0, billedSeconds: 0 } })).toBeNull()
    await act(async () => root?.unmount())
    host?.remove()
    expect(await mount(base)).toBeNull()
  })
})
