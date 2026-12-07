// Notes source media assembly and the headers it is served with (notes.md §7.3).
import { describe, expect, it } from 'vitest'
import { NOTES_SOURCE_MEDIA_MAX_BYTES, type NotesSourceMediaSlice } from '@agentconnect.md/protocol'
import { ProtocolError } from '../domain/errors.js'
import { assembleNotesMedia, NotesMediaRefusal, notesMediaHeaders, sniffImageType } from './notes-media.js'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0])
const GIF = Buffer.from('GIF89a....')
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])
const BMP = Buffer.concat([Buffer.from('BM'), Buffer.alloc(30)])

function slicer(bytes: Buffer, step: number, contentType = 'image/png') {
  return async (offset: number): Promise<NotesSourceMediaSlice> => {
    const end = Math.min(bytes.length, offset + step)
    return {
      size: bytes.length,
      contentType,
      offset,
      content: bytes.subarray(offset, end).toString('base64'),
      ...(end < bytes.length ? { nextOffset: end } : {})
    }
  }
}

describe('assembleNotesMedia', () => {
  it('joins slices into the item with its declared type', async () => {
    const bytes = Buffer.from('0123456789abcdef')
    const out = await assembleNotesMedia(slicer(bytes, 5, 'audio/amr'))
    expect(out.bytes.equals(bytes)).toBe(true)
    expect(out.declaredType).toBe('audio/amr')
  })

  it('surfaces a refusal and rejects slices that are not one item', async () => {
    await expect(assembleNotesMedia(async () => ({ refused: 'not_found' }))).rejects.toBeInstanceOf(NotesMediaRefusal)
    const bytes = Buffer.from('0123456789')
    const read = slicer(bytes, 4)
    const shifted = async (offset: number) => ({ ...(await read(offset)), offset: offset + 1 })
    await expect(assembleNotesMedia(shifted)).rejects.toBeInstanceOf(ProtocolError)
    let calls = 0
    const resized = async (offset: number) => {
      const s = await read(offset)
      return calls++ ? { ...s, size: 11 } : s
    }
    await expect(assembleNotesMedia(resized)).rejects.toBeInstanceOf(ProtocolError)
    const short = async () => ({ size: 10, contentType: 'x/y', offset: 0, content: 'AAAA' })
    await expect(assembleNotesMedia(short)).rejects.toBeInstanceOf(ProtocolError)
    const huge = async () => ({
      size: NOTES_SOURCE_MEDIA_MAX_BYTES + 1,
      contentType: 'x/y',
      offset: 0,
      content: 'AAAA'
    })
    await expect(assembleNotesMedia(huge)).rejects.toBeInstanceOf(ProtocolError)
  })
})

describe('notes media headers', () => {
  it('sniffs the raster image types and nothing else', () => {
    expect([PNG, JPEG, GIF, WEBP, BMP].map(sniffImageType)).toEqual([
      'image/png',
      'image/jpeg',
      'image/gif',
      'image/webp',
      'image/bmp'
    ])
    expect(sniffImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined()
    expect(sniffImageType(Buffer.from('<html><script>1</script>'))).toBeUndefined()
  })

  it('serves a sniffed image inline whatever was declared, and anything else as an opaque attachment', () => {
    const image = notesMediaHeaders(PNG, 'application/octet-stream', 'm1')
    expect(image).toMatchObject({
      'content-type': 'image/png',
      'content-disposition': 'inline',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store'
    })
    const svg = notesMediaHeaders(Buffer.from('<svg/>'), 'image/png', 'm/../"x"')
    expect(svg['content-type']).toBe('application/octet-stream')
    expect(svg['content-disposition']).toBe('attachment; filename="m_..__x_"; filename*=UTF-8\'\'m_..__x_')
    expect(notesMediaHeaders(Buffer.from('#!AMR'), 'audio/amr', 'v1')['content-disposition']).toContain('v1.amr')
  })
})
