// A model on loopback speaking the Anthropic Messages and OpenAI Responses streams: it keeps every request, and in a meeting's session asks for each tool in `force`, offered or not.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync, zstdDecompressSync } from 'node:zlib'

/** `namespace` is how Codex names an MCP server's tool. */
export type ForcedCall = { name: string; namespace?: string; input: Record<string, unknown> | string }
export type ModelRequest = { inCall: boolean; tools: string[]; results: string[]; body: string }

const ANSWER = 'It was merged.'

export async function startFakeModel(force: ForcedCall[]) {
  const requests: ModelRequest[] = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const encoding = req.headers['content-encoding']
      const raw = Buffer.concat(chunks)
      const body = (
        encoding === 'zstd' ? zstdDecompressSync(raw) : encoding === 'gzip' ? gunzipSync(raw) : raw
      ).toString()
      const turn = req.method === 'POST' && /\/(messages|responses)(\?|$)/.test(req.url ?? '')
      if (!turn) {
        res.writeHead(req.url?.includes('count_tokens') ? 200 : 404, { 'content-type': 'application/json' })
        return res.end('{"input_tokens":1}')
      }
      const parsed = JSON.parse(body)
      const history = parsed.messages ?? parsed.input
      const inCall = body.includes('<transcript-')
      const results = toolResults(history)
      requests.push({ inCall, tools: (parsed.tools ?? []).flatMap(toolNames), results, body })
      const n = results.length
      const call = inCall ? force[n] : undefined
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = (type: string, data: object) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      if (parsed.messages) anthropicTurn(event, parsed.model, call, n)
      else responsesTurn(event, call, n)
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    stop: () => {
      server.closeAllConnections()
      return new Promise((resolve) => server.close(resolve))
    }
  }
}

type Send = (type: string, data: object) => void

function anthropicTurn(event: Send, model: string, call: ForcedCall | undefined, n: number): void {
  event('message_start', {
    message: {
      id: `msg_${Math.random()}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      usage: { input_tokens: 1, output_tokens: 1 }
    }
  })
  event('content_block_start', {
    index: 0,
    content_block: call
      ? { type: 'tool_use', id: `toolu_${n}`, name: call.name, input: {} }
      : { type: 'text', text: '' }
  })
  event('content_block_delta', {
    index: 0,
    delta: call
      ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) }
      : { type: 'text_delta', text: ANSWER }
  })
  event('content_block_stop', { index: 0 })
  event('message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } })
  event('message_stop', {})
}

function responsesTurn(event: Send, call: ForcedCall | undefined, n: number): void {
  const id = `resp_${Math.random()}`
  event('response.created', { response: { id } })
  const asked = {
    id: `item_${n}`,
    call_id: `call_${n}`,
    name: call?.name,
    ...(call?.namespace ? { namespace: call.namespace } : {})
  }
  const item = !call
    ? { type: 'message', id: 'item', role: 'assistant', content: [{ type: 'output_text', text: ANSWER }] }
    : typeof call.input === 'string'
      ? { type: 'custom_tool_call', ...asked, input: call.input }
      : { type: 'function_call', ...asked, arguments: JSON.stringify(call.input) }
  event('response.output_item.done', { output_index: 0, item })
  event('response.completed', { response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })
}

const toolNames = (tool: { type?: string; name?: string; tools?: { name: string }[] }): string[] =>
  tool.type === 'namespace' ? tool.tools!.map((t) => `${tool.name}.${t.name}`) : [tool.name ?? tool.type!]

function toolResults(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(toolResults)
  if (typeof value !== 'object' || value === null) return []
  const item = value as Record<string, unknown>
  if (item.type === 'tool_result') return [JSON.stringify(item.content)]
  if (typeof item.type === 'string' && item.type.endsWith('_output')) return [JSON.stringify(item.output)]
  return Object.values(item).flatMap(toolResults)
}
