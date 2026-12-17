// One-time sign-in tickets (§9.1): 32 random bytes to the runner, only their SHA-256 in the database.
import { createHash, randomBytes } from 'node:crypto'

/** The cookie the runner sets on the IdP's host. */
export const TICKET_COOKIE = 'ac_meeting_ticket'

export const ticketHash = (ticket: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(createHash('sha256').update(ticket, 'utf8').digest())

export function newTicket(): { ticket: string; hash: Uint8Array<ArrayBuffer> } {
  const ticket = randomBytes(32).toString('base64url')
  return { ticket, hash: ticketHash(ticket) }
}
