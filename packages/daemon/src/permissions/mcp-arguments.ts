// An MCP call's arguments as an approval card shows them; a leaf module, so the renderers can import it without a cycle.
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk/unstable'

/** One `key=value` line per set argument, its whitespace collapsed and its value cut at `valueCap`. */
export function mcpArgumentLines(args: Record<string, unknown>, valueCap: number): string[] {
  return Object.entries(args)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => {
      const value = (typeof v === 'string' ? v : (JSON.stringify(v) ?? '')).replace(/\s+/g, ' ').trim()
      return `${k}=${value.length > valueCap ? `${value.slice(0, valueCap - 1)}…` : value}`
    })
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** An MCP call's arguments: codex-acp's `{server, tool, arguments}`, else the input itself when the runtime marks the call as MCP. */
export function mcpCallArguments(
  toolCall: RequestPermissionRequest['toolCall'] | undefined
): Record<string, unknown> | undefined {
  const raw = toolCall?.rawInput
  if (!isRecord(raw)) return undefined
  if (typeof raw.server === 'string' && typeof raw.tool === 'string')
    return isRecord(raw.arguments) ? raw.arguments : undefined
  // Claude Code's request keeps only `_meta.claudeCode.mcpServer` (mcp-tool-permissions.md §12.1); qwen-code names it in `_meta.toolName`.
  const meta = toolCall?._meta
  const claude = isRecord(meta) && isRecord(meta.claudeCode) ? meta.claudeCode : undefined
  if (isRecord(claude?.mcpServer)) return raw
  const name = claude?.toolName ?? (isRecord(meta) ? meta.toolName : undefined)
  return typeof name === 'string' && name.startsWith('mcp__') ? raw : undefined
}
