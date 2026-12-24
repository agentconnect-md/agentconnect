// The daemon's entry from source, for a runtime that starts its MCP bridge with plain node.
import { register } from 'tsx/esm/api'

register()
await import('../../src/index.ts')
