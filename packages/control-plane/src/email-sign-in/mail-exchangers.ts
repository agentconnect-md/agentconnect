/** Reads a domain's mail exchangers from DNS (email-link-sign-in.md §4); nothing connects to them. */
import { Resolver } from 'node:dns/promises'

/** The longest one lookup may take, whatever the resolver's own retries add up to. */
export const MAIL_EXCHANGER_LOOKUP_MS = 3000

// Names no public mail is delivered to; a caller must not have a cluster's resolver asked about its own.
const SPECIAL_USE = /\.(?:local|localhost|internal|invalid|example|test|onion|arpa|home|lan|corp|intranet|private)$/

// A resolver of its own, so giving up on one lookup cancels no other.
async function resolveMx(domain: string): Promise<{ exchange: string }[]> {
  const resolver = new Resolver({ timeout: 1000, tries: 2 })
  const deadline = setTimeout(() => resolver.cancel(), MAIL_EXCHANGER_LOOKUP_MS)
  try {
    return await resolver.resolveMx(domain)
  } finally {
    clearTimeout(deadline)
  }
}

/** None where the domain is special-use, does not exist or has no MX record; a throw where the resolver could not say. */
export async function mailExchangersOf(
  domain: string,
  resolve: (domain: string) => Promise<{ exchange: string }[]> = resolveMx
): Promise<string[]> {
  if (SPECIAL_USE.test(domain)) return []
  try {
    return (await resolve(domain)).map((record) => record.exchange)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOTFOUND' || code === 'ENODATA') return []
    throw err
  }
}
