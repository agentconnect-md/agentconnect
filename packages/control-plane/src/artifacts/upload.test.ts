import { describe, expect, it } from 'vitest'
import { ArtifactManifest, ArtifactTitle } from '@agentconnect.md/protocol'
import { uploadContent, uploadPath } from './upload.js'

const file = (fileName: string, mediaType?: string) =>
  uploadContent({ fileName, bytes: 1, sha256: 'a'.repeat(64), ...(mediaType ? { mediaType } : {}) })

describe('an uploaded file as a manifest', () => {
  it('keeps an ordinary name, and always gives a path and title the wire accepts', () => {
    expect(uploadPath('Q3 plan.pdf')).toBe('Q3 plan.pdf')
    expect(uploadPath('a/b\\c\n.txt')).toBe('a_b_c_.txt')
    const long = `${'报告'.repeat(200)}.docx`
    for (const name of ['.git', '..', '   ', '\ud800.txt', 'e\u0301.md', long, `${'x'.repeat(400)}.tar`]) {
      const { title, manifest } = file(name)
      expect(ArtifactManifest.safeParse(manifest).success, name).toBe(true)
      expect(ArtifactTitle.safeParse(title).success, name).toBe(true)
    }
    expect(uploadPath('.git')).toBe('file')
    expect(uploadPath(long).endsWith('.docx')).toBe(true)
    expect(file(long).title.endsWith('.docx')).toBe(true)
  })

  it('types a file by its name first, and by the browser only when the name says nothing', () => {
    expect(file('page.HTML', 'text/plain').manifest.files[0]?.mediaType).toBe('text/html')
    expect(file('main.ts', 'video/mp2t').manifest.files[0]?.mediaType).toBe('text/plain')
    expect(file('data.csv', 'application/vnd.ms-excel').manifest.files[0]?.mediaType).toBe('text/csv')
    expect(file('clip.mov', 'video/quicktime').manifest.files[0]?.mediaType).toBe('video/quicktime')
    expect(file('blob').manifest.files[0]?.mediaType).toBe('application/octet-stream')
  })
})
