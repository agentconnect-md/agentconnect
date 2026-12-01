import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { measureZip, readZipEntries, ZipTooLargeError } from './zip-guard'

const LIMITS = { maxEntries: 100, maxBytes: 1024 * 1024 }

async function zip(files: Record<string, Uint8Array | string>, compression: 'STORE' | 'DEFLATE' = 'DEFLATE') {
  const archive = new JSZip()
  for (const [name, body] of Object.entries(files)) archive.file(name, body)
  return archive.generateAsync({ type: 'uint8array', compression })
}

describe('readZipEntries', () => {
  it('lists every entry with its method and where it starts', async () => {
    const entries = readZipEntries(await zip({ 'a.txt': 'alpha', 'b.txt': 'beta' }))
    expect(entries).toHaveLength(2)
    expect(entries!.every((entry) => entry.method === 8)).toBe(true)
    expect(entries![0]!.offset).toBe(0)
    expect(entries![1]!.offset).toBeGreaterThan(entries![0]!.compressedSize)
    expect(entries!.map((entry) => entry.name)).toEqual(['a.txt', 'b.txt'])
  })

  it('reads a container that ends in a comment', async () => {
    const archive = new JSZip().file('a.txt', 'alpha')
    const bytes = await archive.generateAsync({ type: 'uint8array', comment: 'a trailing comment' })
    expect(readZipEntries(bytes)).toHaveLength(1)
  })

  it('names an entry as its local header does, which is the name a parser extracts it under', async () => {
    const bytes = await zip({ 'aaaaaaaaaaaaaaaaaaaaa.txt': 'alpha' }, 'STORE')
    // The directory's copy of the name is rewritten; the local header keeps the real one.
    const directory = bytes.lastIndexOf(0x61)
    bytes[directory] = 0x62
    expect(readZipEntries(bytes)![0]!.name).toBe('aaaaaaaaaaaaaaaaaaaaa.txt')
    expect(Object.keys((await JSZip.loadAsync(bytes)).files)).toEqual(['aaaaaaaaaaaaaaaaaaaaa.txt'])
  })

  it('answers null when the local header and the directory disagree on the method or the size', async () => {
    const stored = await zip({ 'a.txt': 'alpha' }, 'STORE')
    // The local header at offset 0 claims deflate where the directory says stored.
    const method = stored.slice()
    new DataView(method.buffer).setUint16(8, 8, true)
    expect(readZipEntries(method)).toBeNull()
    const size = stored.slice()
    new DataView(size.buffer).setUint32(18, 1, true)
    expect(readZipEntries(size)).toBeNull()
    expect(readZipEntries(stored)).toHaveLength(1)
  })

  it.each([
    ['empty bytes', new Uint8Array()],
    ['text', new TextEncoder().encode('this is not a container, only some text that is long enough')]
  ])('answers null for %s', (_, bytes) => expect(readZipEntries(bytes)).toBeNull())

  // Where the end record starts, and a copy of the container to rewrite.
  const endOf = (bytes: Uint8Array): { view: DataView; end: number } => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let end = bytes.byteLength - 22
    while (view.getUint32(end, true) !== 0x06054b50) end -= 1
    return { view, end }
  }

  it.each([
    ['none', 0],
    ['fewer', 1],
    ['more', 3]
  ])('answers null when the end record counts %s of the two records a parser would read', async (_, count) => {
    const bytes = await zip({ 'a.txt': 'alpha', 'b.txt': 'beta' })
    const { view, end } = endOf(bytes)
    view.setUint16(end + 8, count, true)
    view.setUint16(end + 10, count, true)
    expect(readZipEntries(bytes)).toBeNull()
    // The parser this guards still reads both entries of such a container.
    expect(Object.keys((await JSZip.loadAsync(bytes)).files)).toHaveLength(2)
  })

  it('answers null when the directory does not run exactly to the end record', async () => {
    const bytes = await zip({ 'a.txt': 'alpha' })
    const prefixed = new Uint8Array(bytes.byteLength + 16)
    prefixed.set(bytes, 16)
    expect(readZipEntries(prefixed)).toBeNull()
    const { view, end } = endOf(bytes)
    view.setUint32(end + 12, view.getUint32(end + 12, true) - 1, true)
    expect(readZipEntries(bytes)).toBeNull()
  })

  it('answers null for a container that names another disk or a ZIP64 directory', async () => {
    const disk = await zip({ 'a.txt': 'alpha' })
    endOf(disk).view.setUint16(endOf(disk).end + 4, 1, true)
    expect(readZipEntries(disk)).toBeNull()
    const zip64 = await zip({ 'a.txt': 'alpha' })
    endOf(zip64).view.setUint32(endOf(zip64).end + 16, 0xffffffff, true)
    expect(readZipEntries(zip64)).toBeNull()
  })

  it('answers null for a directory cut short', async () => {
    const bytes = await zip({ 'a.txt': 'alpha', 'b.txt': 'beta' })
    const cut = bytes.slice()
    // Break the second directory entry's signature.
    const second = cut.lastIndexOf(0x50, cut.length - 23)
    cut[second] = 0
    expect(readZipEntries(cut)).toBeNull()
  })
})

describe('measureZip', () => {
  it('counts what stored and deflated entries hold', async () => {
    expect(await measureZip(await zip({ 'a.txt': 'alpha', 'b.txt': 'x'.repeat(5000) }), LIMITS)).toBe(5005)
    expect(await measureZip(await zip({ 'a.txt': 'alpha' }, 'STORE'), LIMITS)).toBe(5)
  })

  it('refuses a container that inflates past the limit, however small it is', async () => {
    const bomb = await zip({ 'word/document.xml': new Uint8Array(4 * 1024 * 1024) })
    expect(bomb.byteLength).toBeLessThan(16 * 1024)
    await expect(measureZip(bomb, LIMITS)).rejects.toBeInstanceOf(ZipTooLargeError)
  })

  it('refuses many entries that pass the limit together', async () => {
    const files = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`part${i}.xml`, new Uint8Array(200 * 1024)]))
    await expect(measureZip(await zip(files), LIMITS)).rejects.toBeInstanceOf(ZipTooLargeError)
  })

  it('refuses more entries than the limit', async () => {
    const files = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`${i}.txt`, 'x']))
    await expect(measureZip(await zip(files), LIMITS)).rejects.toBeInstanceOf(ZipTooLargeError)
  })

  it('does not take the directory at its word for a size', async () => {
    const bomb = await zip({ 'word/document.xml': new Uint8Array(4 * 1024 * 1024) })
    const view = new DataView(bomb.buffer, bomb.byteOffset, bomb.byteLength)
    // The directory's uncompressed size, rewritten to claim one byte.
    let at = bomb.byteLength - 22
    while (view.getUint32(at, true) !== 0x06054b50) at -= 1
    view.setUint32(view.getUint32(at + 16, true) + 24, 1, true)
    await expect(measureZip(bomb, LIMITS)).rejects.toBeInstanceOf(ZipTooLargeError)
  })

  it('refuses a bomb whose end record claims no entries, which a parser would still inflate', async () => {
    const bomb = await zip({ 'word/document.xml': new Uint8Array(4 * 1024 * 1024) })
    const view = new DataView(bomb.buffer, bomb.byteOffset, bomb.byteLength)
    let end = bomb.byteLength - 22
    while (view.getUint32(end, true) !== 0x06054b50) end -= 1
    view.setUint16(end + 8, 0, true)
    view.setUint16(end + 10, 0, true)
    await expect(measureZip(bomb, LIMITS)).rejects.toThrow('not a readable ZIP')
    const read = await (await JSZip.loadAsync(bomb)).file('word/document.xml')!.async('uint8array')
    expect(read.byteLength).toBe(4 * 1024 * 1024)
  })

  it('rejects bytes that are no container', async () => {
    await expect(measureZip(new TextEncoder().encode('not a zip'), LIMITS)).rejects.toThrow('not a readable ZIP')
  })

  it('rejects an entry whose header or data lies outside the container', async () => {
    const bytes = await zip({ 'a.txt': 'alpha' })
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let at = bytes.byteLength - 22
    while (view.getUint32(at, true) !== 0x06054b50) at -= 1
    const record = view.getUint32(at + 16, true)
    // The directory and the local header agree on a size that runs past the end.
    const sized = bytes.slice()
    new DataView(sized.buffer).setUint32(record + 20, bytes.byteLength, true)
    new DataView(sized.buffer).setUint32(18, bytes.byteLength, true)
    await expect(measureZip(sized, LIMITS)).rejects.toThrow('outside itself')
    view.setUint32(record + 42, bytes.byteLength, true)
    await expect(measureZip(bytes, LIMITS)).rejects.toThrow('not a readable ZIP')
  })
})
