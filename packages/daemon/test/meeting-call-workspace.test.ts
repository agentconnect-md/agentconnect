// The agent's workspace for a call (google-meeting-service.md §8.5 "The workspace"): prepared once in the background, deleted with the call, and what each round is told of it.
import { describe, expect, it, vi } from 'vitest'
import { CallWorkspaces, workspaceLine, type CallWorkspace } from '../src/meetings/call-workspace.js'

const CLONE: CallWorkspace = { cwd: '/clone', directories: [], roots: ['/clone'], inPlace: false }
const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}
const settle = async () => await new Promise((done) => setImmediate(done))

function harness(prepare: () => Promise<CallWorkspace | undefined>) {
  const port = {
    prepare: vi.fn(prepare),
    present: vi.fn(async () => true),
    discard: vi.fn(async () => {}),
    reason: (_agentId: string, error: unknown) => (error as Error).message
  }
  return { port, workspaces: new CallWorkspaces(port) }
}

describe('a call’s workspace', () => {
  it('is prepared once, and no round waits for it', async () => {
    const made = deferred<CallWorkspace>()
    const { port, workspaces } = harness(() => made.promise)
    workspaces.prepare('a', 'k')
    expect(await workspaces.place('a', 'k', () => true)).toEqual({ at: 'empty', why: 'preparing' })
    made.resolve(CLONE)
    await settle()
    expect(await workspaces.place('a', 'k', () => true)).toEqual({ at: 'workspace', workspace: CLONE })
    expect(port.prepare).toHaveBeenCalledOnce()
    expect([workspaces.keysOf('a'), workspaces.keysOf('b')]).toEqual([['k'], []])
  })

  it('is not read where the runtime could change it, and says why when it failed', async () => {
    const unreadable = harness(async () => undefined).workspaces
    unreadable.prepare('a', 'k')
    await settle()
    expect(await unreadable.place('a', 'k', () => true)).toEqual({ at: 'empty', why: 'unreadable' })
    const failed = harness(async () => {
      throw new Error('no such repository')
    }).workspaces
    failed.prepare('a', 'k')
    await settle()
    expect(await failed.place('a', 'k', () => true)).toEqual({
      at: 'empty',
      why: 'unreadable',
      failed: 'no such repository'
    })
  })

  it('is prepared again when it was gone before its first question', async () => {
    const { port, workspaces } = harness(async () => CLONE)
    workspaces.prepare('a', 'k')
    await settle()
    port.present.mockResolvedValueOnce(false)
    expect(await workspaces.place('a', 'k', () => true)).toEqual({ at: 'empty', why: 'preparing' })
    await settle()
    expect(await workspaces.place('a', 'k', () => true)).toMatchObject({ at: 'workspace' })
    await workspaces.place('a', 'k', () => true)
    expect([port.prepare.mock.calls.length, port.present.mock.calls.length]).toEqual([2, 2])
  })

  it('is deleted with the call, again after a preparation still running, and before the next one', async () => {
    const made = deferred<CallWorkspace>()
    const { port, workspaces } = harness(() => made.promise)
    workspaces.prepare('a', 'k')
    await settle()
    const gone = workspaces.drop('a', 'k')
    await settle()
    expect([port.discard.mock.calls.length, workspaces.keysOf('a')]).toEqual([1, []])
    workspaces.prepare('a', 'k')
    await settle()
    expect(port.prepare).toHaveBeenCalledOnce()
    made.resolve(CLONE)
    await gone
    await settle()
    expect([port.discard.mock.calls.length, port.prepare.mock.calls.length]).toEqual([2, 2])
  })

  it('is not prepared again by a round that was cut while it looked whether the workspace is still there', async () => {
    const { port, workspaces } = harness(async () => CLONE)
    workspaces.prepare('a', 'k')
    await settle()
    const there = deferred<boolean>()
    port.present.mockReturnValueOnce(there.promise)
    let current = true
    const placed = workspaces.place('a', 'k', () => current)
    current = false
    await workspaces.drop('a', 'k')
    there.resolve(false)
    expect(await placed).toEqual({ at: 'empty', why: 'off' })
    await settle()
    expect([port.prepare.mock.calls.length, workspaces.keysOf('a')]).toEqual([1, []])
  })
})

describe('what a round is told', () => {
  it('names the repositories beside it, and a copy only where it is one', () => {
    const directories = [{ path: '/r' }, { path: '/lib', repository: 'example-org/lib' }]
    const line = workspaceLine({ at: 'workspace', workspace: { ...CLONE, directories } })
    expect(line).toContain('a copy made for this meeting')
    expect(line).toContain('Beside it you can read /r, /lib (example-org/lib).')
    expect(workspaceLine({ at: 'workspace', workspace: { ...CLONE, inPlace: true } })).not.toContain('copy')
  })
})
