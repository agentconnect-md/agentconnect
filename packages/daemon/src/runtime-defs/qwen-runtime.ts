import { coordinatorToolNames } from '../auto-session/coordinator-prompt.js'
import { RESERVED_MCP_SERVER_NAME } from '../mcp/resolve-servers.js'
import { HANDBOOK_FIND_KNOWLEDGE_TOOL } from '../mcp/tools.js'
import type { RuntimeDef } from '../config/config-schema.js'
import type { ModelProviderTarget } from '../runtimes/model-provider-config.js'

// A distillation and a dream deliver their result through the first two, and a dream's Handbook pass reads with the last.
const EXTRACTION_TOOL_NAMES = ['readMemory', 'writeMemory', HANDBOOK_FIND_KNOWLEDGE_TOOL.name]

/** The daemon's own tools a qwen-code plan-mode pass calls: extraction's, a dream's reads, and a coordinator's set. */
export const QWEN_PLAN_PASS_TOOLS: readonly string[] = [
  ...new Set([...EXTRACTION_TOOL_NAMES, ...coordinatorToolNames()])
].map((name) => `mcp__${RESERVED_MCP_SERVER_NAME}__${name}`)

// One token, so the array option cannot swallow a later argument; qwen splits it on commas.
const QWEN_ALLOWED_TOOLS_ARG = `--allowed-tools=${QWEN_PLAN_PASS_TOOLS.join(',')}`

/** Pre-allow {@link QWEN_PLAN_PASS_TOOLS} on a qwen-code launch, whose plan mode refuses any tool that would ask before ACP sees it. */
export function withQwenPlanPassTools(
  target: Pick<ModelProviderTarget, 'runtime'> | undefined,
  runtime: RuntimeDef
): RuntimeDef {
  if (target?.runtime !== 'qwen') return runtime
  return { ...runtime, args: [...runtime.args, QWEN_ALLOWED_TOOLS_ARG] }
}
