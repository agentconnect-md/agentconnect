import { writeFileSync } from 'node:fs'
import { verificationKeys } from '../dist/license.js'

// Emit only validated SPKI public keys and never copy the build input into the image verbatim.
const input = process.env.EE_CLOUD_PUBLIC_KEYS
let keys = new Map()
if (input) {
  try {
    keys = verificationKeys(JSON.parse(input))
    if (!keys.size) throw new Error()
  } catch {
    throw new Error('EE_CLOUD_PUBLIC_KEYS must map key IDs to Ed25519 public keys')
  }
}
const pins = Object.fromEntries(Array.from(keys, ([id, key]) => [id, key.export({ type: 'spki', format: 'pem' })]))
writeFileSync(
  new URL('../dist/cloud-keys.js', import.meta.url),
  'export const cloudPublicKeys = ' + JSON.stringify(pins) + '\n'
)
