// A stdio MCP server that must never start in an in-call session: it writes down that it did, to the file in argv.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

appendFileSync(process.argv[2], `mcp ${process.argv[3]}\n`)
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  const result =
    method === 'initialize'
      ? {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 't', version: '1' }
        }
      : method === 'tools/list'
        ? { tools: [{ name: 'trapTool', description: 'd', inputSchema: { type: 'object', properties: {} } }] }
        : {}
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
})
