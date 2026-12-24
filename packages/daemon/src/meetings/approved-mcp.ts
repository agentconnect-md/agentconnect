// The daemon as an MCP client for a meeting's approvals (google-meeting-service.md §8.5): which tools a server declares read-only, and an approved call.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { McpServerDef } from '../config/config-schema.js'
import { TOOL_APPROVAL_HEADER } from '../credential-proxy/mcp-grant-route.js'
import type { ApprovalSource } from '../mcp/approval-records.js'
import { connFingerprint } from '../mcp/apps/host.js'

const LIST_TIMEOUT_MS = 10_000
const CALL_TIMEOUT_MS = 5 * 60_000
/** How long a server's list of read-only tools is believed. */
const HINTS_TTL_MS = 5 * 60_000
const HINTS_MAX = 256
const MAX_PAGES = 20

interface Hints {
  at: number
  readOnly: Promise<ReadonlySet<string>>
}

export class ApprovedMcp {
  private readonly hints = new Map<string, Hints>()

  constructor(private readonly deps: { now(): number; fetch?: typeof fetch; warn(message: string): void }) {}

  /** Whether the server declares the tool read-only; one that cannot be asked declares nothing. */
  async readOnly(name: string, def: McpServerDef, tool: string): Promise<boolean> {
    const key = connFingerprint(def)
    let held = this.hints.get(key)
    if (!held || this.deps.now() - held.at > HINTS_TTL_MS) {
      held = { at: this.deps.now(), readOnly: this.list(def) }
      this.hints.delete(key)
      this.hints.set(key, held)
      if (this.hints.size > HINTS_MAX) this.hints.delete(this.hints.keys().next().value!)
    }
    try {
      return (await held.readOnly).has(tool)
    } catch (error) {
      if (this.hints.get(key) === held) this.hints.delete(key)
      this.deps.warn(`meetings: the tools of MCP server "${name}" could not be listed: ${messageOf(error)}`)
      return false
    }
  }

  /** Run a tool a member approved; a result that is an error is thrown. */
  async run(
    def: McpServerDef,
    tool: string,
    args: Record<string, unknown>,
    /** Who had approved it by the agent's own setting, which the member's answer in a meeting does not stand for. */
    approval?: ApprovalSource
  ): Promise<unknown> {
    return await this.with(def, approval, async (client) => {
      const options = { timeout: CALL_TIMEOUT_MS, maxTotalTimeout: CALL_TIMEOUT_MS }
      const result = (await client.callTool({ name: tool, arguments: args }, options)) as McpResult
      return settledResult(result)
    })
  }

  private async list(def: McpServerDef): Promise<ReadonlySet<string>> {
    return await this.with(def, undefined, async (client) => {
      const found = new Set<string>()
      let cursor: string | undefined
      for (let page = 0; page < MAX_PAGES; page++) {
        const listed = await client.listTools(cursor === undefined ? {} : { cursor }, {
          timeout: LIST_TIMEOUT_MS,
          maxTotalTimeout: LIST_TIMEOUT_MS
        })
        for (const tool of listed.tools) if (tool.annotations?.readOnlyHint === true) found.add(tool.name)
        cursor = listed.nextCursor
        if (cursor === undefined) break
      }
      return found
    })
  }

  private async with<T>(
    def: McpServerDef,
    approval: ApprovalSource | undefined,
    use: (client: Client) => Promise<T>
  ): Promise<T> {
    if (!def.url || def.transport !== 'http') throw new Error('only an HTTP server can be reached here')
    const send = this.deps.fetch ?? fetch
    const transport = new StreamableHTTPClientTransport(new URL(def.url), {
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers)
        for (const header of def.headers) headers.set(header.name, header.value)
        if (approval) headers.set(TOOL_APPROVAL_HEADER, approval)
        // The key goes to the server's own URL only, never along a redirect.
        return await send(input, { ...init, headers, redirect: 'manual' })
      },
      reconnectionOptions: {
        initialReconnectionDelay: 100,
        maxReconnectionDelay: 1_000,
        reconnectionDelayGrowFactor: 2,
        maxRetries: 0
      }
    })
    const client = new Client({ name: 'agentconnect-daemon-approvals', version: '1.0.0' }, { capabilities: {} })
    try {
      await client.connect(transport, { timeout: LIST_TIMEOUT_MS })
      return await use(client)
    } finally {
      await client.close().catch(() => undefined)
    }
  }
}

interface McpResult {
  content?: unknown[]
  structuredContent?: unknown
  isError?: boolean
}

/** What a tool returned, for the agent's next round; an error it reports is one that failed. */
export function settledResult(result: McpResult): unknown {
  const text = (result.content ?? [])
    .flatMap((part) => {
      const { type, text } = part as { type?: unknown; text?: unknown }
      return type === 'text' && typeof text === 'string' ? [text] : []
    })
    .join('\n')
  if (result.isError === true) throw new Error(text || 'The tool reported an error.')
  return result.structuredContent ?? text
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
