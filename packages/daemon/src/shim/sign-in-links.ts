import { existsSync, lstatSync, realpathSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

/** The JSON list of HOME-relative sign-in links a launch with its own credential drops; the shim consumes it before the spawn. */
export const DROP_SIGN_IN_LINKS_ENV = 'AC_DROP_SIGN_IN_LINKS'

/** Unlink the links the launch names under its HOME; a link is never followed, and only a link goes. Answers the paths unlinked. */
export function dropSignInLinks(env: Record<string, string>): string[] {
  const raw = env[DROP_SIGN_IN_LINKS_ENV]
  delete env[DROP_SIGN_IN_LINKS_ENV]
  const home = env.HOME?.trim()
  if (!raw || !home || !existsSync(home)) return []
  let names: unknown
  try {
    names = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(names)) return []
  const root = realpathSync(home)
  const dropped: string[] = []
  for (const name of names) {
    if (typeof name !== 'string') continue
    const path = resolve(root, name)
    if (!inside(root, path) || !existsSync(dirname(path)) || !inside(root, realpathSync(dirname(path)))) continue
    try {
      if (!lstatSync(path).isSymbolicLink()) continue
      unlinkSync(path)
      dropped.push(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return dropped
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
