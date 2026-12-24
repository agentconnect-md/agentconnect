import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { decodeFrames, encodeFrame, type IpcRequest, type IpcResponse } from './ipc.js'
import { AskRequired, type AskAnswer, type AskPort } from './ask.js'
import { authorizeSessionPublication, executeTool, type OpsDeps, type SessionContext } from './ops.js'
import { boundWrittenTopics } from './ops/memory.js'
import type { ToolDescriptor } from '../tool-schema/descriptor.js'
import type { Logger } from '../log.js'
import { isWindowsNamedPipe } from '../paths.js'

export interface McpControlDeps extends OpsDeps {
  socketPath: string
  log?: Logger
}

/** The per-call ask port: the host's answers from an earlier round, and nothing else — the daemon never initiates toward the bridge. */
function askPortFor(answers: Record<string, AskAnswer> | undefined): AskPort {
  return { answer: (key) => answers?.[key] }
}

/**
 * The daemon-hosted half of MCP. It owns all tool logic, the registry of live
 * sessions, and the Unix-domain socket the `mcp-bridge` subprocesses connect to.
 * "The MCP server is the daemon itself" — the bridge is only a stdio↔socket pipe.
 */
export class McpControlServer {
  private server?: net.Server
  private readonly sessions = new Map<string, SessionContext>()
  private readonly conns = new Set<net.Socket>()

  constructor(private deps: McpControlDeps) {}

  /**
   * Register a session's tool set and return an opaque token. The token is
   * embedded in the bridge's env at `session/new`; the bridge presents it on
   * every IPC request so we can resolve the channel/thread/agent binding.
   */
  register(ctx: SessionContext): string {
    const token = randomBytes(18).toString('base64url')
    this.sessions.set(token, ctx)
    return token
  }

  unregister(token: string): void {
    this.sessions.delete(token)
  }

  // Automatic output can address only a registered session's own conversation, with its current write authority.
  async authorizeConversationOutput(
    binding: Pick<SessionContext, 'agentId' | 'platform' | 'channel' | 'thread' | 'transportScope' | 'integrationId'>,
    target = binding.channel
  ): Promise<void> {
    const ctx = [...this.sessions.values()].find(
      (entry) =>
        entry.agentId === binding.agentId &&
        entry.platform === binding.platform &&
        entry.channel === binding.channel &&
        entry.thread === binding.thread &&
        entry.integrationId === binding.integrationId &&
        entry.transportScope === binding.transportScope
    )
    if (!ctx) throw new Error('No registered session authorizes this task output')
    await authorizeSessionPublication(
      ctx,
      'task workspace output',
      {
        kind: 'conversation',
        platform: ctx.platform,
        integrationId: ctx.integrationId,
        channel: target
      },
      this.deps
    )
  }

  /** Memory topics this session wrote through the bound memory tools. A dream checks
   *  its staged files against this: anything else got there some other way. */
  writtenMemoryTopics(token: string): string[] {
    const ctx = this.sessions.get(token)
    return ctx ? boundWrittenTopics(ctx) : []
  }

  async start(): Promise<void> {
    if (this.server) return
    const path = this.deps.socketPath
    const namedPipe = isWindowsNamedPipe(path)
    if (!namedPipe) {
      const dir = dirname(path)
      // 0700 dir + 0600 socket confines the control socket to the daemon's uid.
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      try {
        chmodSync(dir, 0o700)
      } catch {
        /* best-effort on platforms without POSIX modes */
      }
      rmSync(path, { force: true })
    }

    const server = net.createServer((socket) => this.onConnection(socket))
    this.server = server
    await new Promise<void>((resolve, reject) => {
      const onStartupError = (err: Error) => reject(err)
      server.once('error', onStartupError)
      server.listen(path, () => {
        server.off('error', onStartupError)
        // Keep a persistent handler so a post-startup server error is logged,
        // not thrown as an uncaught 'error' that takes the daemon down.
        server.on('error', (err) => this.deps.log?.error(`mcp: control server error: ${err.message}`))
        resolve()
      })
    })
    if (!namedPipe) {
      try {
        chmodSync(path, 0o600)
      } catch {
        /* best-effort */
      }
    }
    this.deps.log?.info(`mcp: control socket listening at ${path}`)
  }

  private onConnection(socket: net.Socket): void {
    socket.setEncoding('utf8')
    this.conns.add(socket)
    let buf = ''
    socket.on('data', (chunk: string) => {
      buf += chunk
      const { messages, rest } = decodeFrames<IpcRequest>(buf, (line) =>
        this.deps.log?.debug(`mcp: dropping malformed frame: ${line.slice(0, 120)}`)
      )
      buf = rest
      for (const req of messages) void this.handle(req, socket)
    })
    socket.on('error', (err) => this.deps.log?.debug(`mcp: socket error: ${err.message}`))
    socket.on('close', () => this.conns.delete(socket))
  }

  private async handle(req: IpcRequest, socket: net.Socket): Promise<void> {
    const reply = (res: IpcResponse) => {
      if (!socket.destroyed) socket.write(encodeFrame(res))
    }
    const ctx = this.sessions.get(req.token)
    if (!ctx) return reply({ id: req.id, ok: false, error: 'unknown or expired session token' })
    // THE structural guard for #1965: a tool can only mint an ask through this port, and the port exists only when THIS request declared a form-capable host — so an old in-sandbox bridge, which sends no `ask`, can never receive a marker it would JSON.stringify straight to the model.
    const askPort = req.op === 'callTool' && req.ask?.form === true ? askPortFor(req.askAnswers) : undefined
    try {
      if (req.op === 'listTools') {
        reply({ id: req.id, ok: true, result: { tools: ctx.tools as ToolDescriptor[] } })
        return
      }
      // Deps, NOT a SessionContext spread: `mcp/ops/memory.ts` keys its provenance ledger by the context IDENTITY from the sessions map, so a per-call copy would orphan it.
      const callId = req.op === 'callTool' && typeof req.callId === 'string' ? req.callId.slice(0, 256) : undefined
      const deps =
        askPort || callId
          ? { ...this.deps, ...(askPort ? { ask: askPort } : {}), ...(callId ? { callId } : {}) }
          : this.deps
      const result = await executeTool(ctx, req.name, req.args ?? {}, deps)
      reply({ id: req.id, ok: true, result })
    } catch (err) {
      if (err instanceof AskRequired) {
        if (!askPort) {
          this.deps.log?.error(`mcp: ${req.op === 'callTool' ? req.name : req.op} asked with no ask port`)
          return reply({ id: req.id, ok: false, error: 'this tool cannot ask on this connection' })
        }
        return reply({ id: req.id, ok: true, result: { mcpAsk: err.ask } })
      }
      reply({ id: req.id, ok: false, error: (err as Error).message })
    }
  }

  /** Run a tool a member approved for a meeting (google-meeting-service.md §8.5): outside any turn, and not asked about again. */
  async runApproved(
    ctx: SessionContext,
    name: string,
    args: Record<string, unknown>,
    canRun: () => boolean
  ): Promise<unknown> {
    const { meetingGate: _gate, ...deps } = this.deps
    return await executeTool(ctx, name, args, { ...deps, canRun })
  }

  async stop(): Promise<void> {
    this.sessions.clear()
    const server = this.server
    if (!server) return
    this.server = undefined
    // Destroy any still-open bridge connections so server.close()'s callback
    // fires promptly instead of waiting on a socket that may outlive us.
    for (const s of this.conns) s.destroy()
    this.conns.clear()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    if (!isWindowsNamedPipe(this.deps.socketPath)) rmSync(this.deps.socketPath, { force: true })
  }
}
