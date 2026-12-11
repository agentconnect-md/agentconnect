// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStep } from '@/lib/data'
import type { SessionMessageDto } from '@/lib/api'
import { useCoordinatorTaskCalls } from './use-coordinator-task-calls'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const fetchBody = vi.hoisted(() => vi.fn<(session: string, call: string) => Promise<string>>())
vi.mock('@/lib/api', () => ({ fetchToolBody: fetchBody }))
const container = document.createElement('div')
let root = createRoot(container)
function View({
  session = 'coordinator',
  steps = [],
  rows = []
}: {
  session?: string
  steps?: SessionStep[]
  rows?: SessionMessageDto[]
}) {
  const calls = useCoordinatorTaskCalls(true, session, 'agent', rows, steps)
  return <div>{JSON.stringify([...calls])}</div>
}
const step = (id: string, status = 'in_progress'): SessionStep => ({
  kind: 'tool',
  text: 'sendMessage',
  turnId: 'turn',
  agentId: 'agent',
  toolCallId: id,
  toolStatus: status
})
const body = (post: string) =>
  JSON.stringify({ toolCallId: post, rawInput: { action: 'delegateTask', messageId: `msg-${post}`, title: post } })
async function show(props: Parameters<typeof View>[0]) {
  await act(async () => {
    root.render(<View {...props} />)
  })
}
afterEach(() => {
  act(() => root.unmount())
  root = createRoot(container)
  fetchBody.mockReset()
})
describe('coordinator creation reads', () => {
  it('reads inline evidence on the first render, before effects run', () => {
    const html = renderToStaticMarkup(<View steps={[{ ...step('a'), toolBody: JSON.parse(body('a')) }]} />)
    expect(html).toContain('starting')
    expect(fetchBody).not.toHaveBeenCalled()
  })
  it('correlates out-of-order bodies independently and reuses a read across other live updates', async () => {
    let resolveA!: (body: string) => void
    fetchBody.mockImplementation((_session, id) =>
      id === 'a'
        ? new Promise((resolve) => {
            resolveA = resolve
          })
        : Promise.resolve(body('b'))
    )
    await show({ steps: [step('a'), step('b')] })
    expect(container.textContent).toContain('b')
    await act(async () => resolveA(body('a')))
    expect(JSON.parse(container.textContent!)).toHaveLength(2)
    await show({ steps: [step('a'), step('b'), { kind: 'done', text: 'Other output', turnId: 'turn' }] })
    expect(fetchBody).toHaveBeenCalledTimes(2)
  })
  it('does not read another participant or completed history without inline bodies', async () => {
    await show({
      steps: [
        { ...step('foreign'), toolSessionId: 'other' },
        { ...step('foreign-agent'), agentId: 'other' }
      ],
      rows: [
        {
          kind: 'tool',
          sender: 'agent',
          text: 'sendMessage',
          toolCallId: 'old',
          toolStatus: 'completed'
        } as SessionMessageDto
      ]
    })
    expect(fetchBody).not.toHaveBeenCalled()
    expect(container.textContent).toBe('[]')
  })
  it('discards stale session reads and avoids synthetic session requests', async () => {
    let resolve!: (body: string) => void
    fetchBody.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    await show({ steps: [step('a')] })
    await show({ session: 'pg_new', steps: [step('b')] })
    await act(async () => resolve(body('a')))
    expect(container.textContent).toBe('[]')
    expect(fetchBody).toHaveBeenCalledTimes(1)
  })
})
