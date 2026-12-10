// The MCP provider OAuth popup lands on this page, which hands the outcome to the console that opened it.
export const MCP_OAUTH_RETURN_PATH = '/oauth/mcp'
export const MCP_OAUTH_MESSAGE = 'mcp-provider-oauth'

// The CP's closed `McpOauthResultCode` set (control-plane mcp-oauth/service.ts).
export const MCP_OAUTH_RESULTS = [
  'connected',
  'state_invalid',
  'browser_mismatch',
  'issuer_mismatch',
  'authorization_denied',
  'exchange_failed',
  'no_refresh_token',
  'superseded'
] as const
export type McpOauthResult = (typeof MCP_OAUTH_RESULTS)[number]

export function isMcpOauthResult(value: unknown): value is McpOauthResult {
  return typeof value === 'string' && (MCP_OAUTH_RESULTS as readonly string[]).includes(value)
}
