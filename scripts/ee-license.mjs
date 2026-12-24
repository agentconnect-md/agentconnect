import { copyFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = process.cwd()
if (dirname(dir) !== fileURLToPath(new URL('../packages', import.meta.url)) || !basename(dir).startsWith('ee-')) {
  throw new Error('Run this command from an enterprise package')
}
copyFileSync(new URL('../LICENSE.enterprise', import.meta.url), 'LICENSE')
