import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DROP_SIGN_IN_LINKS_ENV, dropSignInLinks } from '../src/shim/sign-in-links.js'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A machine's sign-ins and a session HOME linking them, as an executor seeds every session HOME. */
function seededHome() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sign-in-links-')))
  roots.push(root)
  const machine = join(root, 'machine')
  const home = join(root, 'session-home')
  mkdirSync(join(machine, '.codex'), { recursive: true })
  mkdirSync(join(machine, '.qoder', '.auth'), { recursive: true })
  mkdirSync(join(home, '.codex'), { recursive: true })
  mkdirSync(join(home, '.qoder'), { recursive: true })
  writeFileSync(join(machine, '.codex', 'auth.json'), 'machine-login')
  symlinkSync(join(machine, '.codex', 'auth.json'), join(home, '.codex', 'auth.json'))
  symlinkSync(join(machine, '.qoder', '.auth'), join(home, '.qoder', '.auth'))
  return { machine, home }
}

describe('dropSignInLinks', () => {
  it('unlinks the named links under HOME, files and directories alike, and consumes the variable', () => {
    const { machine, home } = seededHome()
    const env = { HOME: home, [DROP_SIGN_IN_LINKS_ENV]: JSON.stringify(['.codex/auth.json', '.qoder/.auth']) }
    expect(dropSignInLinks(env)).toEqual([join(home, '.codex', 'auth.json'), join(home, '.qoder', '.auth')])
    expect(existsSync(join(home, '.codex', 'auth.json'))).toBe(false)
    expect(existsSync(join(home, '.qoder', '.auth'))).toBe(false)
    // The machine's own sign-ins stay.
    expect(readFileSync(join(machine, '.codex', 'auth.json'), 'utf8')).toBe('machine-login')
    expect(existsSync(join(machine, '.qoder', '.auth'))).toBe(true)
    expect(env).not.toHaveProperty(DROP_SIGN_IN_LINKS_ENV)
  })

  it('changes nothing without the variable', () => {
    const { home } = seededHome()
    expect(dropSignInLinks({ HOME: home })).toEqual([])
    expect(lstatSync(join(home, '.codex', 'auth.json')).isSymbolicLink()).toBe(true)
  })

  it('leaves a regular file, a path outside HOME and a malformed list alone', () => {
    const { machine, home } = seededHome()
    rmSync(join(home, '.codex', 'auth.json'))
    writeFileSync(join(home, '.codex', 'auth.json'), 'own')
    expect(
      dropSignInLinks({
        HOME: home,
        [DROP_SIGN_IN_LINKS_ENV]: JSON.stringify(['.codex/auth.json', '../machine/.codex/auth.json'])
      })
    ).toEqual([])
    expect(readFileSync(join(home, '.codex', 'auth.json'), 'utf8')).toBe('own')
    expect(existsSync(join(machine, '.codex', 'auth.json'))).toBe(true)
    expect(dropSignInLinks({ HOME: home, [DROP_SIGN_IN_LINKS_ENV]: 'not json' })).toEqual([])
  })
})
