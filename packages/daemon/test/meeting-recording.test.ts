// A meeting's whole-call recording on disk (meeting-notetaker.md §6): appended in order, private, read capped, and deleted when unneeded.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MeetingRecordings } from '../src/meetings/recording.js'

const A = '00000000-0000-4000-8000-00000000000a'
const B = '00000000-0000-4000-8000-00000000000b'

let root: string | undefined
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
})

function recordings() {
  root = mkdtempSync(join(tmpdir(), 'ac-recordings-'))
  const dir = join(root, 'meetings', 'recordings')
  const warnings: string[] = []
  const infos: string[] = []
  const held = new MeetingRecordings({
    dir: () => dir,
    log: { info: (m) => infos.push(m), warn: (m) => warnings.push(m) }
  })
  return { held, dir, warnings, infos }
}

describe('MeetingRecordings', () => {
  it('appends pieces in order to one file per meeting, in a private directory', () => {
    const { held, dir } = recordings()
    held.append(A, Buffer.from('head'))
    held.append(A, Buffer.from('-1'))
    held.append(A, Buffer.alloc(0))
    held.append(A, Buffer.from('-2'))
    expect(readFileSync(join(dir, `${A}.webm`), 'utf8')).toBe('head-1-2')
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700)
      expect(statSync(join(dir, `${A}.webm`)).mode & 0o777).toBe(0o600)
    }
    expect(held.size(A)).toBe(8)
    expect(held.size(B)).toBeUndefined()
  })

  it('reads a recording within the cap, and says how large one over it is', () => {
    const { held } = recordings()
    held.append(A, Buffer.from('0123456789'))
    expect(held.read(A, 10)).toEqual({ bytes: Buffer.from('0123456789') })
    expect(held.read(A, 9)).toEqual({ tooLarge: 10 })
    expect(held.read(B, 10)).toBeUndefined()
  })

  it('takes only a meetingId, never a path', () => {
    const { held, dir } = recordings()
    held.append('../escape', Buffer.from('x'))
    held.append(`${A}/../x`, Buffer.from('x'))
    expect(held.size('../escape')).toBeUndefined()
    expect(() => statSync(dir)).toThrow()
  })

  it('stops writing a meeting after a failed append, with one warning', () => {
    const { held, warnings } = recordings()
    // A file where the directory belongs makes every append fail.
    writeFileSync(join(root!, 'meetings'), 'not a directory')
    held.append(A, Buffer.from('one'))
    held.append(A, Buffer.from('two'))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(`${A} recording not written`)
    expect(held.size(A)).toBeUndefined()
  })

  it('deletes one recording, and one that is not there is fine', () => {
    const { held } = recordings()
    held.append(A, Buffer.from('x'))
    held.remove(A)
    held.remove(A)
    held.remove('not-an-id')
    expect(held.size(A)).toBeUndefined()
  })

  it('sweeps the recordings no meeting keeps, leaving other files and those it cannot ask about', async () => {
    const { held, dir, infos } = recordings()
    held.append(A, Buffer.from('a'))
    held.append(B, Buffer.from('b'))
    const C = '00000000-0000-4000-8000-00000000000c'
    held.append(C, Buffer.from('c'))
    writeFileSync(join(dir, 'notes.txt'), 'other')
    const asked: string[] = []
    const removed = await held.sweep(async (meetingId) => {
      asked.push(meetingId)
      if (meetingId === C) throw new Error('store closed')
      return meetingId === A
    })
    expect(removed).toBe(1)
    expect(asked.sort()).toEqual([A, B, C])
    expect([held.size(A), held.size(B), held.size(C)]).toEqual([1, undefined, 1])
    expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('other')
    expect(infos).toEqual(['meetings: deleted 1 recording(s) no meeting is owed notes for'])
  })

  it('sweeps nothing before the first recording', async () => {
    const { held } = recordings()
    expect(await held.sweep(async () => false)).toBe(0)
  })
})
