import { describe, expect, it } from 'vitest'
import { parseDelimited, sniffSeparator } from './delimited'

const parse = (text: string, separator = ',', maxRows = 100): string[][] => parseDelimited(text, separator, maxRows)

describe('parseDelimited', () => {
  it('splits rows and fields and leaves every value as written', () => {
    expect(parse('name,qty,note\nSmith,007,=1+1\n@cmd,1e3,2024-01-02\n')).toEqual([
      ['name', 'qty', 'note'],
      ['Smith', '007', '=1+1'],
      ['@cmd', '1e3', '2024-01-02']
    ])
  })

  it('reads quoted fields with separators, doubled quotes and line breaks in them', () => {
    expect(parse('"Smith, J","say ""hi""","two\nlines"\r\n"",x\r\n')).toEqual([
      ['Smith, J', 'say "hi"', 'two\nlines'],
      ['', 'x']
    ])
  })

  it('takes a file that opens like another format as the fields it is', () => {
    expect(parse('<table><tr><td>hello</td></tr></table>,literal')).toEqual([
      ['<table><tr><td>hello</td></tr></table>', 'literal']
    ])
    expect(parse('ID,name\n1,alpha')).toEqual([
      ['ID', 'name'],
      ['1', 'alpha']
    ])
    expect(parse('{\\rtf1 x},y')).toEqual([['{\\rtf1 x}', 'y']])
  })

  it('keeps empty fields and rows, and no row for a final line break', () => {
    expect(parse('a,,c\n,\n\nlast')).toEqual([['a', '', 'c'], ['', ''], [''], ['last']])
    expect(parse('a\n')).toEqual([['a']])
    expect(parse('')).toEqual([])
  })

  it('reads every kind of line ending, and a quote inside an unquoted field as text', () => {
    expect(parse('a,b\rc,d\r\ne,f\ng"h,i')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
      ['e', 'f'],
      ['g"h', 'i']
    ])
  })

  it('takes an unclosed quote to the end of the file', () => {
    expect(parse('a,"open\nstill open')).toEqual([['a', 'open\nstill open']])
  })

  it('splits on tabs alone when told to, and stops at the row limit', () => {
    expect(parse('a,b\tc\n1\t2', '\t')).toEqual([
      ['a,b', 'c'],
      ['1', '2']
    ])
    expect(parse('1\n2\n3\n4\n5', ',', 3)).toEqual([['1'], ['2'], ['3']])
  })
})

describe('sniffSeparator', () => {
  it.each([
    ['a,b,c\n1,2,3', ','],
    ['a;b;c\n1;2;3', ';'],
    ['a\tb\tc', '\t'],
    ['a|b|c', '|'],
    ['"x;y;z",b,c', ','],
    ['single', ','],
    ['', ',']
  ])('reads %j as separated by %j', (text, separator) => expect(sniffSeparator(text)).toBe(separator))
})
