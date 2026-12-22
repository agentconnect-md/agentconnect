import type { ContentBlock } from '@agentclientprotocol/sdk/unstable'

/** A capture's input comes from delivered user/peer text, never old memory or tool output. */
export const MAX_CAPTURE_INPUT_BYTES = 16 * 1024

function utf8Tail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text)
  if (bytes.length <= maxBytes) return text
  // The leading replacement character is a codepoint the byte cut split.
  return bytes
    .subarray(bytes.length - maxBytes)
    .toString('utf8')
    .replace(/^\uFFFD+/, '')
}

/** The bounded text of a turn's own content blocks. */
export function captureInputFromBlocks(blocks: ContentBlock[]): string {
  const text = blocks
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .filter(Boolean)
    .join('\n\n')
    .trim()
  return utf8Tail(text, MAX_CAPTURE_INPUT_BYTES)
}
