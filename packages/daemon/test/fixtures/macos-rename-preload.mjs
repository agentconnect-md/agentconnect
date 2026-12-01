// Preloaded into the skill mutation helper: renames a directory as macOS does, and injects the fault AC_TEST_FAULT names.
import fs from 'node:fs'

const { lstat, open, rename } = fs.promises
const errno = (code, text, syscall, path, dest) =>
  Object.assign(new Error(`${code}: ${text}, ${syscall} '${path}'${dest ? ` -> '${dest}'` : ''}`), {
    code,
    syscall,
    path
  })

fs.promises.rename = async (from, to) => {
  const stat = await lstat(from)
  // XNU checks write access on the directory being renamed itself; Linux only does so when it changes parent.
  if (process.env.AC_TEST_FAULT === 'rename' || (stat.isDirectory() && !(stat.mode & 0o200))) {
    throw errno('EACCES', 'permission denied', 'rename', from, to)
  }
  return rename(from, to)
}

fs.promises.open = async (path, flags, mode) => {
  if (process.env.AC_TEST_FAULT === 'write' && typeof flags === 'number' && flags & fs.constants.O_CREAT) {
    throw errno('EIO', 'i/o error', 'open', path)
  }
  return open(path, flags, mode)
}
