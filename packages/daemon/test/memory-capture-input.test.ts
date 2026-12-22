import { expect, it } from 'vitest'
import { MAX_CAPTURE_INPUT_BYTES, captureInputFromBlocks } from '../src/memory/capture-input.js'

it('bounds the capture input to the newest delivered text and ignores non-text blocks', () => {
  const input = captureInputFromBlocks([
    { type: 'text', text: 'x'.repeat(MAX_CAPTURE_INPUT_BYTES) },
    { type: 'image', data: 'secret-image-bytes', mimeType: 'image/png' },
    { type: 'text', text: 'NEWEST USER INSTRUCTION' }
  ] as any)
  expect(Buffer.byteLength(input)).toBeLessThanOrEqual(MAX_CAPTURE_INPUT_BYTES)
  expect(input).toContain('NEWEST USER INSTRUCTION')
  expect(input).not.toContain('secret-image-bytes')
})
