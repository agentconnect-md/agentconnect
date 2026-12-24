// The agent's workspace in a call where internal information is allowed (google-meeting-service.md §8.5 "The workspace"): prepared in the background, and what each round is told of it.

/** An agent's workspace as its in-call session opens it. */
export interface CallWorkspace {
  cwd: string
  /** The rest of a checkout the working directory is only part of, and the agent's other repositories. */
  directories: readonly { path: string; repository?: string }[]
  /** What a sandbox opens for it. */
  roots: readonly string[]
  /** The agent's own directory rather than a clone of the session's, so nothing may be able to change it. */
  inPlace: boolean
}

/** What a round works in and is told; `failed` is why the workspace could not be prepared. */
export type CallPlace =
  | { at: 'empty'; why: 'off' | 'preparing' | 'unreadable'; failed?: string }
  | { at: 'workspace'; workspace: CallWorkspace }

export interface CallWorkspacesPort {
  /** Prepare the agent's workspace for this session; undefined when it cannot be read there. */
  prepare(agentId: string, sessionKey: string): Promise<CallWorkspace | undefined>
  /** Whether a prepared one is still there. */
  present(agentId: string, sessionKey: string, workspace: CallWorkspace): Promise<boolean>
  /** Delete what {@link prepare} made for the session, also while it still runs. */
  discard(agentId: string, sessionKey: string): Promise<void>
  /** Why a preparation failed, as a person may read it. */
  reason(agentId: string, error: unknown): string
}

interface Entry {
  agentId: string
  state: 'preparing' | 'unreadable' | { failed: string } | CallWorkspace
  /** Settles once the preparation did. */
  settled: Promise<void>
  used?: boolean
}

export class CallWorkspaces {
  private readonly entries = new Map<string, Entry>()
  /** Workspaces being deleted, which a new preparation waits for. */
  private readonly going = new Map<string, Promise<void>>()

  constructor(private readonly port: CallWorkspacesPort) {}

  /** Start preparing a session's workspace, once. */
  prepare(agentId: string, sessionKey: string): void {
    if (this.entries.has(sessionKey)) return
    const entry: Entry = { agentId, state: 'preparing', settled: Promise.resolve() }
    this.entries.set(sessionKey, entry)
    entry.settled = (this.going.get(sessionKey) ?? Promise.resolve())
      .then(async () => {
        if (this.entries.get(sessionKey) === entry)
          entry.state = (await this.port.prepare(agentId, sessionKey)) ?? 'unreadable'
      })
      .catch((error: unknown) => {
        entry.state = { failed: this.port.reason(agentId, error) }
      })
  }

  /** Where a round works now; a workspace not yet asked for is started, unless the round was cut and {@link drop} may already have run. */
  async place(agentId: string, sessionKey: string, current: () => boolean): Promise<CallPlace> {
    const entry = this.entries.get(sessionKey)
    const ready = entry && openOf(entry)
    if (ready && !entry.used) {
      // It may have waited long for its first question.
      if (await this.port.present(agentId, sessionKey, ready).catch(() => false)) entry.used = true
      else if (this.entries.get(sessionKey) === entry) this.entries.delete(sessionKey)
    }
    if (!current()) return { at: 'empty', why: 'off' }
    this.prepare(agentId, sessionKey)
    const { state } = this.entries.get(sessionKey)!
    if (state === 'preparing' || state === 'unreadable') return { at: 'empty', why: state }
    return 'failed' in state
      ? { at: 'empty', why: 'unreadable', failed: state.failed }
      : { at: 'workspace', workspace: state }
  }

  /** The workspace turned out not to be safe to read where it is. */
  unreadable(sessionKey: string): void {
    const entry = this.entries.get(sessionKey)
    if (entry) entry.state = 'unreadable'
  }

  /** Delete a session's workspace; resolves once it is gone and nothing prepares it any more. */
  async drop(agentId: string, sessionKey: string): Promise<void> {
    const entry = this.entries.get(sessionKey)
    this.entries.delete(sessionKey)
    const before = this.going.get(sessionKey)
    if (!entry) return await before
    const going = (async () => {
      await before
      await this.port.discard(agentId, sessionKey)
      if (entry.state !== 'preparing') return
      await entry.settled
      // Again, for what the preparation still wrote.
      await this.port.discard(agentId, sessionKey)
    })()
      .catch(() => undefined)
      .finally(() => {
        if (this.going.get(sessionKey) === going) this.going.delete(sessionKey)
      })
    this.going.set(sessionKey, going)
    await going
  }

  /** The sessions of an agent that hold a workspace, which no sweep may take. */
  keysOf(agentId: string): string[] {
    return [...this.entries].filter(([, entry]) => entry.agentId === agentId).map(([key]) => key)
  }
}

const openOf = (entry: Entry): CallWorkspace | undefined =>
  typeof entry.state === 'object' && 'cwd' in entry.state ? entry.state : undefined

/** What a round's message says of the working directory. */
export function workspaceLine(place: CallPlace): string {
  if (place.at === 'empty')
    switch (place.why) {
      case 'off':
        return 'Your working directory is empty.'
      case 'preparing':
        return 'Your working directory is empty: your workspace, with the code in it, is still being prepared. Asked about it, say that it is not ready yet.'
      case 'unreadable':
        return 'Your working directory is empty: your workspace cannot be read in this meeting. Asked about what is in it, say so.'
    }
  const { directories, inPlace } = place.workspace
  const beside = directories.map(({ path, repository }) => (repository ? `${path} (${repository})` : path))
  return [
    `Your working directory is your workspace${inPlace ? '' : ', a copy made for this meeting'}. It holds code and files; documents, memory, channels and pull requests are read with your tools instead. Change nothing in it.`,
    ...(beside.length > 0 ? [`Beside it you can read ${beside.join(', ')}.`] : [])
  ].join(' ')
}
