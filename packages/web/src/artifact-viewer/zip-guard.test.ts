import JSZip from 'jszip'
import { CFB } from 'xlsx'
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
    // Break the second directory entry's signature; a lone 0x50 can also be a byte of its timestamp.
    const { view, end } = endOf(cut)
    let second = end - 4
    while (view.getUint32(second, true) !== 0x02014b50) second -= 1
    cut[second] = 0
    expect(readZipEntries(cut)).toBeNull()
  })
})

describe('measureZip', () => {
  it('counts what stored and deflated entries hold', async () => {
    expect((await measureZip(await zip({ 'a.txt': 'alpha', 'b.txt': 'x'.repeat(5000) }), LIMITS)).inflated).toBe(5005)
    expect((await measureZip(await zip({ 'a.txt': 'alpha' }, 'STORE'), LIMITS)).inflated).toBe(5)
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

describe('the container a parser is given', () => {
  const endOf = (bytes: Uint8Array): { view: DataView; end: number } => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let end = bytes.byteLength - 22
    while (view.getUint32(end, true) !== 0x06054b50) end -= 1
    return { view, end }
  }
  const filesOf = async (bytes: Uint8Array): Promise<Record<string, string>> => {
    const archive = await JSZip.loadAsync(bytes)
    const files: Record<string, string> = {}
    for (const [name, entry] of Object.entries(archive.files)) if (!entry.dir) files[name] = await entry.async('string')
    return files
  }

  it('holds the same entries, deflated and stored, with nothing after its end record', async () => {
    const files = {
      'word/document.xml': '<w:document/>'.repeat(200),
      'docProps/名称.xml': 'unicode name',
      'empty.txt': ''
    }
    for (const compression of ['DEFLATE', 'STORE'] as const) {
      const { container } = await measureZip(await zip(files, compression), LIMITS)
      expect(await filesOf(container)).toEqual(files)
      const { view, end } = endOf(container)
      expect(end).toBe(container.byteLength - 22)
      expect(view.getUint16(end + 20, true)).toBe(0)
    }
  })

  it('states the sizes that were measured and carries no extra field, whatever the file said', async () => {
    const original = await zip({ 'a.txt': 'x'.repeat(3000) })
    const { view, end } = endOf(original)
    // The directory claims the entry inflates to 2 GB, as a parser that sizes a buffer from it would believe.
    view.setUint32(view.getUint32(end + 16, true) + 24, 0x7fffffff, true)
    const { container } = await measureZip(original, LIMITS)
    const written = new DataView(container.buffer)
    const record = written.getUint32(endOf(container).end + 16, true)
    expect(written.getUint32(record + 24, true)).toBe(3000)
    expect(written.getUint32(22, true)).toBe(3000)
    expect([
      written.getUint16(28, true),
      written.getUint16(record + 30, true),
      written.getUint16(record + 32, true)
    ]).toEqual([0, 0, 0])
    expect(await filesOf(container)).toEqual({ 'a.txt': 'x'.repeat(3000) })
  })

  it('refuses records that share one entry’s bytes, which would be written out as a copy each', async () => {
    const original = await zip({ 'a.txt': 'x'.repeat(4000) }, 'STORE')
    const { view, end } = endOf(original)
    const directory = view.getUint32(end + 16, true)
    const record = original.subarray(directory, end)
    // The one directory record three times over, each naming the same local entry.
    const out = new Uint8Array(directory + 3 * record.byteLength + 22)
    out.set(original.subarray(0, directory), 0)
    for (let copy = 0; copy < 3; copy += 1) out.set(record, directory + copy * record.byteLength)
    out.set(original.subarray(end, end + 22), directory + 3 * record.byteLength)
    const tail = new DataView(out.buffer)
    const newEnd = directory + 3 * record.byteLength
    tail.setUint16(newEnd + 8, 3, true)
    tail.setUint16(newEnd + 10, 3, true)
    tail.setUint32(newEnd + 12, 3 * record.byteLength, true)
    expect(readZipEntries(out)).toHaveLength(3)
    await expect(measureZip(out, LIMITS)).rejects.toThrow('same bytes under several entries')
  })

  it('leaves out a second directory hidden in the comment, which SheetJS would read in place of the measured one', async () => {
    const real = await zip({ 'real.txt': 'measured' }, 'STORE')
    const hidden = await zip({ 'hidden.txt': 'never measured' }, 'STORE')
    // The hidden container comes first; the real one follows, shifted, with a 20-byte comment that is an end record for the hidden directory.
    const shift = hidden.byteLength
    const out = new Uint8Array(shift + real.byteLength + 20)
    out.set(hidden, 0)
    out.set(real, shift)
    const view = new DataView(out.buffer)
    const realEnd = shift + endOf(real).end
    const directory = view.getUint32(realEnd + 16, true) + shift
    view.setUint32(realEnd + 16, directory, true)
    view.setUint32(directory + 42, view.getUint32(directory + 42, true) + shift, true)
    view.setUint16(realEnd + 20, 20, true)
    const fake = realEnd + 22
    const hiddenEnd = endOf(hidden)
    out.set(hidden.subarray(hiddenEnd.end, hiddenEnd.end + 20), fake)

    // SheetJS finds the comment's record first and lists the hidden entry; the guard measures the real one.
    expect(CFB.read(out, { type: 'array' }).FullPaths.join()).toContain('hidden.txt')
    expect(readZipEntries(out)!.map((entry) => entry.name)).toEqual(['real.txt'])
    const { container } = await measureZip(out, LIMITS)
    expect(CFB.read(container, { type: 'array' }).FullPaths.join()).toContain('real.txt')
    expect(CFB.read(container, { type: 'array' }).FullPaths.join()).not.toContain('hidden.txt')
    expect(await filesOf(container)).toEqual({ 'real.txt': 'measured' })
  })
})
