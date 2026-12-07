import {
  ARTIFACT_MAX_BYTES,
  ARTIFACT_MAX_FILES,
  ARTIFACT_PATH_MAX_BYTES,
  ArtifactMediaType
} from '@agentconnect.md/protocol'
import { describe, expect, it } from 'vitest'
import {
  MOBILE_HOST_MAX_BYTES,
  MOBILE_HOST_MAX_FILES,
  MOBILE_HOST_MAX_PATH,
  MOBILE_HOST_MEDIA_TYPE_RE,
  readNativeMessage
} from './mobile-host-protocol'

const ID = '0B6D1D55-5F43-4C8E-9A51-2F0A8F5B1C3D'
const SHA = 'a'.repeat(64)
const file = (path: string, mediaType = 'text/html') => ({ path, bytes: 12, mediaType, sha256: SHA })

function open(overrides: Record<string, unknown> = {}) {
  return {
    v: 1,
    id: 'h1',
    t: 'open',
    artifactId: ID,
    title: 'Report',
    revision: {
      number: 3,
      manifest: { entry: 'index.html', files: [file('index.html'), file('a/b.css', 'text/css')] }
    },
    formFactor: 'phone',
    lang: 'zh-Hans-CN',
    theme: 'dark',
    ...overrides
  }
}

const read = (data: unknown) => readNativeMessage(data)

describe('readNativeMessage', () => {
  it('reads an open reply, normalizing the id and defaulting the path to the entry', () => {
    expect(read(open())).toEqual({
      kind: 'reply',
      reply: {
        v: 1,
        id: 'h1',
        t: 'open',
        artifactId: ID.toLowerCase(),
        title: 'Report',
        revision: {
          number: 3,
          manifest: { entry: 'index.html', files: [file('index.html'), file('a/b.css', 'text/css')] }
        },
        formFactor: 'phone',
        lang: 'zh-Hans-CN',
        theme: 'dark',
        path: null,
        notes: false
      }
    })
  })

  it('keeps only the fields it knows, so a message cannot name a content domain', () => {
    const reply = read(open({ contentDomain: 'attacker.example', path: '/docs/a.html?x=1' }))
    expect(reply?.kind).toBe('reply')
    expect(reply).not.toHaveProperty('reply.contentDomain')
    expect(reply).toHaveProperty('reply.path', '/docs/a.html?x=1')
  })

  it.each([
    ['a non-uuid artifact id', { artifactId: '../x' }],
    ['an empty title', { title: '' }],
    ['a huge title', { title: 'x'.repeat(513) }],
    ['an unknown form factor', { formFactor: 'tablet' }],
    ['an unknown theme', { theme: 'sepia' }],
    ['a malformed language', { lang: 'en_US<script>' }],
    ['a reserved path', { path: '/__ac/shim' }],
    ['a path on another origin', { path: '//attacker.example/' }],
    ['a revision zero', { revision: { number: 0, manifest: { entry: 'index.html', files: [file('index.html')] } } }],
    [
      'an entry outside the files',
      { revision: { number: 1, manifest: { entry: 'x.html', files: [file('index.html')] } } }
    ],
    ['no files', { revision: { number: 1, manifest: { entry: 'index.html', files: [] } } }],
    [
      'duplicate paths',
      { revision: { number: 1, manifest: { entry: 'index.html', files: [file('index.html'), file('index.html')] } } }
    ],
    ['a parent segment', { revision: { number: 1, manifest: { entry: '../x', files: [file('../x')] } } }],
    ['an absolute path', { revision: { number: 1, manifest: { entry: '/x', files: [file('/x')] } } }],
    ['a backslash', { revision: { number: 1, manifest: { entry: 'a\\b', files: [file('a\\b')] } } }],
    ['a negative size', { revision: { number: 1, manifest: { entry: 'a', files: [{ ...file('a'), bytes: -1 }] } } }],
    [
      'a malformed digest',
      { revision: { number: 1, manifest: { entry: 'a', files: [{ ...file('a'), sha256: 'zz' }] } } }
    ],
    [
      'a media type with a line break',
      { revision: { number: 1, manifest: { entry: 'a', files: [file('a', 'text/html\n; x=1')] } } }
    ],
    [
      'too many files',
      {
        revision: {
          number: 1,
          manifest: {
            entry: 'f0',
            files: Array.from({ length: MOBILE_HOST_MAX_FILES + 1 }, (_, i) => file(`f${i}`))
          }
        }
      }
    ]
  ])('ignores an open with %s', (_name, overrides) => {
    expect(read(open(overrides))).toBeNull()
  })

  it('reads a signed URL, and ignores one that is not http(s) or too long', () => {
    const signed = { v: 1, id: 's2', t: 'signed', url: 'https://store.example.test/a?X-Amz-Signature=1' }
    expect(read(signed)).toEqual({ kind: 'reply', reply: signed })
    expect(read({ ...signed, url: 'javascript:alert(1)' })).toBeNull()
    expect(read({ ...signed, url: 'data:text/html,x' })).toBeNull()
    expect(read({ ...signed, url: `https://store.example.test/${'a'.repeat(8192)}` })).toBeNull()
  })

  it('reads a refusal with a plain code only', () => {
    expect(read({ v: 1, id: 's2', t: 'error', code: 'ARTIFACT_NOT_FOUND' })).toEqual({
      kind: 'reply',
      reply: { v: 1, id: 's2', t: 'error', code: 'ARTIFACT_NOT_FOUND' }
    })
    expect(read({ v: 1, id: 's2', t: 'error', code: '<b>' })).toBeNull()
  })

  it('tells another contract version apart from a malformed message', () => {
    expect(read({ v: 2, id: 'h1', t: 'open' })).toEqual({ kind: 'version', id: 'h1' })
    expect(read({ v: '1', id: 'h1' })).toEqual({ kind: 'version', id: 'h1' })
    expect(read({ id: 'h1', t: 'open' })).toBeNull()
    expect(read(null)).toBeNull()
    expect(read('{"v":1}')).toBeNull()
    expect(read([{ v: 1 }])).toBeNull()
    expect(read({ v: 1, t: 'signed', url: 'https://store.example.test/a' })).toBeNull()
    expect(read({ v: 1, id: 'h1', t: 'hello' })).toBeNull()
  })
})

describe('the limits the page restates', () => {
  it('match what the CP admits at publish', () => {
    expect(MOBILE_HOST_MAX_FILES).toBe(ARTIFACT_MAX_FILES)
    expect(MOBILE_HOST_MAX_BYTES).toBe(ARTIFACT_MAX_BYTES)
    expect(MOBILE_HOST_MAX_PATH).toBe(ARTIFACT_PATH_MAX_BYTES)
    for (const mediaType of [
      'text/html',
      'application/x-foo!#$&^',
      'text/x-c++src',
      'text/html; charset=utf-8',
      'text',
      '-x/y',
      'a/b/c',
      `a/${'b'.repeat(260)}`
    ])
      expect([mediaType, MOBILE_HOST_MEDIA_TYPE_RE.test(mediaType) && mediaType.length <= 255]).toEqual([
        mediaType,
        ArtifactMediaType.safeParse(mediaType).success
      ])
  })

  it('reads a media type the CP admits, parameters excepted', () => {
    for (const mediaType of ['application/vnd.ms-excel', 'text/x-c++src', 'application/x-foo!#$&^'])
      expect(
        read(open({ revision: { number: 1, manifest: { entry: 'a', files: [file('a', mediaType)] } } }))
      ).not.toBeNull()
  })
})
