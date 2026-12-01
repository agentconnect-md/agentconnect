import { describe, expect, it } from 'vitest'
import { entryFile } from './entry-file'

const ORIGIN = 'https://a0123456789abcdef0123456789abcdefr1.example-usercontent.net'

describe('entryFile', () => {
  it.each([
    ['?kind=pdf&file=%2Freport.pdf', '/report.pdf'],
    ['?file=%2Fdocs%2Fa%2520b.pdf', '/docs/a%20b.pdf'],
    ['?file=%2Fa%2F..%2Fb.pdf', '/b.pdf']
  ])('reads %j as %j', (search, path) => expect(entryFile(search, ORIGIN)).toBe(path))

  it.each([
    '',
    '?file=',
    '?file=report.pdf',
    '?file=%2F%2Fevil.example.test%2Fx.pdf',
    '?file=https%3A%2F%2Fevil.example.test%2Fx.pdf',
    '?file=%2F__ac%2Fshim',
    '?file=%2F__ac%2Fviewer%2Fb1%2Findex.html'
  ])('refuses %j', (search) => expect(entryFile(search, ORIGIN)).toBeNull())
})
