import { coordinatorToolNames, type CoordinatorHandbook } from '../auto-session/coordinator-prompt.js'
import { RESERVED_MCP_SERVER_NAME } from '../mcp/resolve-servers.js'
import { KNOWLEDGE_TOOLS } from '../mcp/tools.js'
import type { RuntimeDef } from '../config/config-schema.js'
import type { ModelProviderTarget } from '../runtimes/model-provider-config.js'

// A distillation and a dream deliver their result through these, and a dream reads organization knowledge with the rest.
const EXTRACTION_TOOL_NAMES = ['readMemory', 'writeMemory', ...KNOWLEDGE_TOOLS.map((tool) => tool.name)]

/** The daemon's own tools a qwen-code plan-mode pass calls: extraction's, a dream's reads, and a coordinator's set. */
export function qwenPlanPassTools(handbook?: CoordinatorHandbook): string[] {
  return [...new Set([...EXTRACTION_TOOL_NAMES, ...coordinatorToolNames(handbook)])].map(
    (name) => `mcp__${RESERVED_MCP_SERVER_NAME}__${name}`
  )
}

/** Pre-allow {@link qwenPlanPassTools} on a qwen-code launch, whose plan mode refuses any tool that would ask before ACP sees it. */
export function withQwenPlanPassTools(
  target: Pick<ModelProviderTarget, 'runtime'> | undefined,
  runtime: RuntimeDef,
  handbook?: CoordinatorHandbook
): RuntimeDef {
  if (target?.runtime !== 'qwen') return runtime
  // One token, so the array option cannot swallow a later argument; qwen splits it on commas.
  return { ...runtime, args: [...runtime.args, `--allowed-tools=${qwenPlanPassTools(handbook).join(',')}`] }
}
