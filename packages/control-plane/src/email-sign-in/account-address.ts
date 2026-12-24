/** Which account a sign-in link is for (email-link-sign-in.md §6): an address that is only one of an account's verified sign-in methods' leads to that account, not to a new one. */

export interface AccountAddressDeps {
  /** Whether some account's own address is this one. */
  holdsPrimaryEmail(email: string): Promise<boolean>
  /** The subjects recorded with this address among their verified sign-in methods' addresses, two at most. */
  subjectsWithLinkedEmail(email: string): Promise<string[]>
  /** The subject as the identity service has it now, read past every cache: its own address and the addresses its linked sign-in methods verify, lower-cased. Null when it is gone. */
  accountNow(subject: string): Promise<{ primaryEmail: string | null; verified: string[] } | null>
}

/** The address the identity service signs in for a link asked for `email` (lower-cased): the asked one, unless exactly one account holds it only through a verified sign-in method, and that account has an address of its own. */
export async function signInAddressFor(deps: AccountAddressDeps, email: string): Promise<string> {
  // An account whose own address this is comes first, whatever else carries the address.
  if (await deps.holdsPrimaryEmail(email)) return email
  const subjects = await deps.subjectsWithLinkedEmail(email)
  // Several accounts: there is no telling whose link this is.
  if (subjects.length !== 1) return email
  // Asked again of the identity service, in one read: the record is what the account's last sign-in saw, and a method may have been unlinked since.
  const account = await deps.accountNow(subjects[0]!)
  if (!account?.verified.includes(email)) return email
  // A token names an account by its own address; an account without one cannot be reached this way.
  return account.primaryEmail ?? email
}
