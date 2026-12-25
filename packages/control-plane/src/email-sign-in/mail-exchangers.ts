/** Reads a domain's mail exchangers from DNS (email-link-sign-in.md §4); nothing connects to them. */
import { Resolver } from 'node:dns/promises'

const resolver = new Resolver({ timeout: 2000, tries: 2 })

/** None where the domain does not exist or has no MX record; a throw where the resolver could not say. */
export async function mailExchangersOf(
  domain: string,
  resolveMx: (domain: string) => Promise<{ exchange: string }[]> = (name) => resolver.resolveMx(name)
): Promise<string[]> {
  try {
    return (await resolveMx(domain)).map((record) => record.exchange)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOTFOUND' || code === 'ENODATA') return []
    throw err
  }
}
