import { describe, expect, it } from 'vitest'
import { riskyFiles } from './risky-download'

const kinds = (...paths: string[]) => riskyFiles(paths.map((path) => ({ path }))).map((f) => f.kind)

describe('riskyFiles', () => {
  it.each([
    ['setup.exe', 'program'],
    ['Setup.MSI', 'installer'],
    ['app.apk', 'installer'],
    ['run.ps1', 'script'],
    ['disk.dmg', 'diskImage'],
    ['Invoice.pdf.lnk', 'shortcut'],
    ['budget.xlsm', 'macroOffice'],
    ['photos.tar.gz', 'archive'],
    ['trick.exe. .', 'program'],
    ['out/dir/tool.jar', 'program']
  ])('names %s as %s', (path, kind) => expect(kinds(path)).toEqual([kind]))

  it('leaves documents, images and names without an extension alone', () => {
    expect(kinds('plan.pdf', 'sheet.xlsx', 'logo.svg', 'README', 'exe', 'index.html')).toEqual([])
  })

  it('warns about a script file on its own, not about the scripts of a site', () => {
    expect(kinds('update.js')).toEqual(['script'])
    expect(kinds('index.html', 'app.js')).toEqual([])
    expect(riskyFiles([{ path: 'index.html' }, { path: 'files/setup.exe' }])).toEqual([
      { name: 'setup.exe', extension: 'exe', kind: 'program' }
    ])
  })
})
