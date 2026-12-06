// What a notes run may do (notes.md §4.3): its own coordinate, its two tools, and the runtime restrictions it starts with.
import type { ToolDescriptor } from '../tool-schema/descriptor.js'
import { FETCH_ARTIFACT_TOOL, PUBLISH_ARTIFACT_TOOL } from '../mcp/ops/artifacts.js'
import { CLAUDE_HEADLESS_DISALLOWED_TOOLS } from '../runtime-defs/claude-runtime.js'
import { readOnlyExtractionMode } from '../memory/distill.js'

/** The thread segment of a notes run's session, minted once per run. */
export const NOTES_COORDINATE_PREFIX = 'notes:'

/** The coordinate of one notes run's session. */
export function notesCoordinate(runId: string): string {
  return `${NOTES_COORDINATE_PREFIX}${runId}`
}

/** Whether a session's thread segment is a notes run's. */
export function isNotesCoordinate(thread: string | null | undefined): boolean {
  return typeof thread === 'string' && thread.startsWith(NOTES_COORDINATE_PREFIX)
}

/** The only AgentConnect tools a notes run is offered or may call. */
export const NOTES_TOOL_NAMES: ReadonlySet<string> = new Set([FETCH_ARTIFACT_TOOL.name, PUBLISH_ARTIFACT_TOOL.name])

/** A notes run's whole AgentConnect tool set, whatever the session would otherwise get. */
export function notesTools(): ToolDescriptor[] {
  return [FETCH_ARTIFACT_TOOL, PUBLISH_ARTIFACT_TOOL]
}

/** The refusal of any other tool in a notes run, undefined for its own two. */
export function notesToolRefusal(name: string): string | undefined {
  return NOTES_TOOL_NAMES.has(name)
    ? undefined
    : `${name} is not available in a notes run, which may only fetch and publish its own notes`
}

/** Claude Code built-ins a notes run starts without: no shell, no network fetch or search, no sub-agent; Read, Write and Edit stay. */
export const CLAUDE_NOTES_DISALLOWED_TOOLS = [
  ...CLAUDE_HEADLESS_DISALLOWED_TOOLS,
  'Bash',
  'BashOutput',
  'KillShell',
  'WebFetch',
  'WebSearch',
  'NotebookEdit',
  'Task',
  'Agent'
] as const

// The mode that writes files without asking and asks for anything else, which a notes run refuses; verified runtimes only.
const WRITES_FILES_ASKS_REST: Readonly<Record<string, string>> = Object.freeze({
  'claude-acp': 'acceptEdits',
  claude: 'acceptEdits',
  'codex-acp': 'workspace-write',
  codex: 'workspace-write'
})

/** A notes run's permission mode: file writes unasked and every other ask refused, else read-only; undefined leaves the runtime's own. */
export function notesPermissionMode(runtime: string, offered: readonly string[]): string | undefined {
  const writes = Object.prototype.hasOwnProperty.call(WRITES_FILES_ASKS_REST, runtime)
    ? WRITES_FILES_ASKS_REST[runtime]
    : undefined
  if (writes && offered.includes(writes)) return writes
  return readOnlyExtractionMode([...offered], runtime)
}
