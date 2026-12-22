import {
  MEMORY_ENTRY_TOOLS,
  MEMORY_ENTRY_WRITE_TOOLS,
  MEMORY_LAYER_PROPERTY,
  MEMORY_READ_LAYER_SENTENCE,
  MEMORY_WRITE_LAYER_SENTENCE
} from './entries/tools.js'
import { obj, type ToolDescriptor } from '../tool-schema/descriptor.js'

/** Refusal when `layer: "person"` is asked on a turn that is not one person's alone. */
export const MEMORY_PERSON_LAYER_REFUSED =
  'layer "person" reaches only the memory of the one person asking, and this turn has more than one person or nobody behind it. Omit layer to use this conversation\'s memory.'

/** Refusal of `layer: "shared"` on a round no person started, from a conversation that does not write the shared layer itself. */
export const MEMORY_SHARED_LAYER_NEEDS_PERSON =
  'layer "shared" is refused: no person started this round, and this conversation\'s content stays in its own layer. Omit layer to keep it here; if it should be shared with everyone, ask the person, and save it on their turn if they say so.'

/** Refusal of `layer: "shared"` on every round of a conversation known to hold people from outside the organization. */
export const MEMORY_SHARED_LAYER_EXTERNAL =
  'layer "shared" is refused: this conversation includes people from outside the organization, so nothing said here is added to the memory everyone shares, and nothing was saved. Omit layer to keep it in this conversation; to share it with everyone, someone can ask in an internal channel.'

/** The agent's long-term memory tools, for EVERY agent: `<agent-root>/memory/` with a `MEMORY.md` index plus topic files. */
export const MEMORY_TOOLS: ToolDescriptor[] = [
  ...MEMORY_ENTRY_TOOLS,
  ...MEMORY_ENTRY_WRITE_TOOLS,
  {
    name: 'readMemory',
    description:
      'Compatibility file reader for the index, linked files, and legacy sessions. Prefer listMemoryEntries/getMemoryEntry for topic entries when available. ' +
      'Read one of your memory files. Omit `path` (or pass "MEMORY.md") to read the index; pass a topic file name ' +
      '(e.g. "deploys.md") to read that topic. The index is already shown to you at the start of each session (you ' +
      'do NOT need to read it first) — use this to pull the detail behind an index entry, or the current contents of ' +
      'a file before editing it. Also accepts a `[[name]]` link exactly as it appears in a memory body. The result ' +
      'carries `links` (memories this one points to) and `backlinks` (memories pointing at it), each with its ' +
      'description — follow one by reading it. Those fields are NOT part of the file: never write them back. ' +
      MEMORY_READ_LAYER_SENTENCE,
    inputSchema: obj({
      path: {
        type: 'string',
        description: 'Memory file name (e.g. "deploys.md"), or a "[[name]]" link. Defaults to the MEMORY.md index.'
      },
      layer: MEMORY_LAYER_PROPERTY
    })
  },
  {
    name: 'writeMemory',
    description:
      'Compatibility file writer. For ordinary topic changes, first check describeMemoryEntries and prefer its supported createMemoryEntry/updateMemoryEntry/deleteMemoryEntry operations with current refs and revisions. Never use this tool to bypass a denied, conflicting, or ambiguous unified mutation. Keep this path for legacy file/index operations, unsupported homes, and explicitly bound extraction/Dream workflows. ' +
      'Save durable facts across sessions (conventions, decisions, who to ask, things you had to re-learn). Omit ' +
      '`path` to target the MEMORY.md index; pass a topic file name (e.g. "deploys.md") for a topic. Keep the INDEX ' +
      'short — a scannable list linking to topic files (e.g. "- [deploys](deploys.md) — how we ship"); put the detail ' +
      'in the topic files. Flat directory — no subfolders in the path.\n' +
      'Two modes:\n' +
      '• `content` — create a file or fully replace it.\n' +
      '• `oldString` + `newString` — targeted edit. Copy `oldString` verbatim from a fresh `readMemory` result, or ' +
      "decode exactly one layer of the injected boundary's documented XML character references first. Never source " +
      'it from surrounding session context (for example workspace or git status). It must occur exactly once; include ' +
      'enough file context to make it unique. If unsure, or retrying after a write or failed replace, call `readMemory` ' +
      'first. Pass `newString: ""` to delete. Prefer this mode for existing files so you do not resend the whole file. ' +
      'Provide exactly one mode. ' +
      MEMORY_WRITE_LAYER_SENTENCE,
    inputSchema: obj({
      path: {
        type: 'string',
        description: 'Memory file name (e.g. "deploys.md"). Defaults to the MEMORY.md index. No subdirectories.'
      },
      content: {
        type: 'string',
        description: 'Full-write mode: the entire new file contents (Markdown). Replaces the file.'
      },
      oldString: {
        type: 'string',
        description: 'Edit mode: exact text to replace; must occur exactly once in the target memory file.'
      },
      newString: { type: 'string', description: 'Edit mode: the replacement text ("" to delete the matched text).' },
      layer: MEMORY_LAYER_PROPERTY
    })
  }
]

/** The memory tool names — used to strip them for a `native`-memory agent, which uses the runtime's own memory. */
export const MEMORY_TOOL_NAMES = new Set(MEMORY_TOOLS.map((t) => t.name))
