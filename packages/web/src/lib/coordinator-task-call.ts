import type { ToolBody } from './api'

export interface CoordinatorTaskCall {
  messageId: string
  title: string
  phase: 'starting' | 'created'
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function isCoordinatorSendMessage(title: string): boolean {
  return /^(?:(?:mcp__)?agentconnect(?:__|[.:/]\s*))?sendMessage$/.test(title.trim())
}

function succeeded(value: unknown, depth = 0): boolean {
  if (depth > 3) return false
  const result = object(value)
  if (!result || result.isError === true) return false
  if ('ok' in result) return result.ok === true && typeof result.taskId === 'string'
  return Array.isArray(result.content) && result.content.some((part) => succeeded(object(part)?.text, depth + 1))
}

// Only the action and its visible source message survive; background instructions never become card content.
export function coordinatorTaskCall(title: string, body: ToolBody): CoordinatorTaskCall | undefined {
  if (!isCoordinatorSendMessage(title) || body.truncated) return undefined
  const input = object(body.rawInput)
  if (
    input?.action !== 'delegateTask' ||
    typeof input.messageId !== 'string' ||
    !input.messageId.startsWith('msg-') ||
    typeof input.title !== 'string'
  )
    return undefined
  const phase =
    body.status === 'in_progress' || body.status === 'running'
      ? 'starting'
      : body.status === 'completed' && succeeded(body.rawOutput)
        ? 'created'
        : undefined
  return phase ? { messageId: input.messageId.slice(4), title: input.title, phase } : undefined
}
