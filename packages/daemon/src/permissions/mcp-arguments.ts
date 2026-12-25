// Keep MCP argument extraction and formatting independent of the card renderers to avoid import cycles.
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk/unstable'

type ToolCall = RequestPermissionRequest['toolCall']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** An MCP call's arguments: the input of a call the runtime marks as MCP, else codex-acp's `{server, tool, arguments}`. */
export function mcpCallArguments(toolCall: ToolCall | undefined): Record<string, unknown> | undefined {
  const input = toolCall?.rawInput
  if (!isRecord(input)) return undefined
  // Metadata first, so a marked tool whose own arguments are named `server` and `tool` is not read as codex's envelope.
  if (markedAsMcp(toolCall?._meta)) return input
  if (typeof input.server === 'string' && typeof input.tool === 'string')
    return isRecord(input.arguments) ? input.arguments : undefined
  return undefined
}

// Claude Code keeps only `_meta.claudeCode.mcpServer` (mcp-tool-permissions.md §12.1); qwen-code names the tool in `_meta.toolName`.
function markedAsMcp(meta: unknown): boolean {
  if (!isRecord(meta)) return false
  const claude = isRecord(meta.claudeCode) ? meta.claudeCode : undefined
  if (isRecord(claude?.mcpServer)) return true
  const name = claude?.toolName ?? meta.toolName
  return typeof name === 'string' && name.startsWith('mcp__')
}

/** One `key=value` line per set argument, on one line and cut at `valueCap`. */
export function mcpArgumentLines(args: Record<string, unknown>, valueCap: number): string[] {
  return Object.entries(args)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${cut(oneLine(value), valueCap)}`)
}

const oneLine = (value: unknown): string =>
  (typeof value === 'string' ? value : (JSON.stringify(value) ?? '')).replace(/\s+/g, ' ').trim()

const cut = (text: string, cap: number): string => (text.length > cap ? `${text.slice(0, cap - 1)}…` : text)
