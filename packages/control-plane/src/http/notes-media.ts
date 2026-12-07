// A notes source message's media (notes.md §7.3): slices from the owning daemon, assembled, typed by sniffing, never stored.
import { NOTES_SOURCE_MEDIA_MAX_BYTES, type NotesSourceMediaSlice } from '@agentconnect.md/protocol'
import { ProtocolError } from '../domain/errors.js'
import { attachmentDisposition } from './workspace-download.js'

/** A read that ended in the daemon's closed refusal rather than bytes. */
export class NotesMediaRefusal extends Error {
  constructor(readonly reason: Extract<NotesSourceMediaSlice, { refused: string }>['refused']) {
    super(`notes source media refused: ${reason}`)
    this.name = 'NotesMediaRefusal'
  }
}

/** Pull an item slice by slice, proving the slices are one item within the media ceiling. */
export async function assembleNotesMedia(
  read: (offset: number) => Promise<NotesSourceMediaSlice>
): Promise<{ bytes: Buffer; declaredType: string }> {
  const parts: Buffer[] = []
  let offset = 0
  let size = -1
  let declaredType = ''
  do {
    const slice = await read(offset)
    if ('refused' in slice) throw new NotesMediaRefusal(slice.refused)
    if (slice.offset !== offset || slice.size > NOTES_SOURCE_MEDIA_MAX_BYTES) throw invalidSlice()
    if (size < 0) {
      size = slice.size
      declaredType = slice.contentType
    } else if (slice.size !== size || slice.contentType !== declaredType) throw invalidSlice()
    const bytes = Buffer.from(slice.content, 'base64')
    if (bytes.toString('base64') !== slice.content || !bytes.byteLength) throw invalidSlice()
    const next = slice.nextOffset ?? offset + bytes.byteLength
    if (next !== offset + bytes.byteLength || next > size || (slice.nextOffset === undefined && next !== size))
      throw invalidSlice()
    parts.push(bytes)
    offset = next
  } while (offset < size)
  return { bytes: Buffer.concat(parts, size), declaredType }
}

/** The image type the bytes themselves show, among the raster formats a browser renders inertly; never SVG or HTML. */
export function sniffImageType(bytes: Buffer): string | undefined {
  const starts = (sig: number[], at = 0) => sig.every((b, i) => bytes[at + i] === b)
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (starts([0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61)
    return 'image/gif'
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp'
  if (starts([0x42, 0x4d]) && bytes.length >= 26) return 'image/bmp'
  return undefined
}

/** The headers an item is served with: an image only as its sniffed type, anything else as an opaque attachment. */
export function notesMediaHeaders(bytes: Buffer, declaredType: string, messageId: string): Record<string, string> {
  const image = sniffImageType(bytes)
  const base = messageId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'media'
  const name = declaredType === 'audio/amr' ? `${base}.amr` : base
  return {
    'content-type': image ?? 'application/octet-stream',
    'content-disposition': image ? 'inline' : attachmentDisposition(name),
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cache-control': 'private, no-store'
  }
}

function invalidSlice(): ProtocolError {
  return new ProtocolError('BAD_PAYLOAD', 'daemon returned an invalid media slice')
}
