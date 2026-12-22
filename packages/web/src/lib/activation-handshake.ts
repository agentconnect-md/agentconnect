// The two-phase handshake that lets an activation link redeem ONLY under an
// identity established for that link (waitlist activation, app/activate/[token]).
//
// Why two phases: the page signs the browser's existing session out before
// redeeming, and needs to know, after the round trip, that it may now redeem. A
// single marker written before the sign-out is not proof of anything — the sign-out
// can fail, or another tab can pick the marker up — and consuming it would redeem
// under the residual identity, the exact bug this flow exists to prevent.
//
// So:
//   1. `beginActivation(token)` records an INTENT ("a sign-out for this token is
//      starting"). An intent authorizes nothing; a page that finds only an intent
//      starts the sign-out over.
//   2. `promoteActivationProof()` runs in the OIDC callback, i.e. only after a
//      sign-in actually completed, and turns the intent into PROOF.
//   3. `claimActivationProof(token)` consumes the proof (once) and is the only
//      thing that authorizes a redemption.
//
// `abandonActivation()` drops the intent when the sign-out never happened, so a
// later unrelated sign-in cannot be promoted into proof for this link.

import { clearFlowState, takeFlowState, writeFlowState } from '@/lib/flow-state'

/**
 * Record the intent to re-authenticate for `token`, immediately before starting
 * the sign-out. Returns false when the intent could not be stored at all — the
 * caller must then fail closed rather than redeem under the current session.
 */
export function beginActivation(token: string): boolean {
  // Any proof lying around belongs to an earlier attempt; it must not survive into
  // this one (it would authorize a redemption this sign-out has not earned yet).
  clearFlowState('activate.fresh')
  return writeFlowState('activate.pending', token)
}

/** Forget the intent — the sign-out did not happen, so nothing may be promoted. */
export function abandonActivation(): void {
  clearFlowState('activate.pending')
}

// Proof identifies the link AND the identity that was established for it. A
// browser's OIDC tokens live in browser-wide localStorage, so another tab can sign
// in as a different account between promotion and redemption; without the subject,
// proof for link L would authorize redeeming L as whoever happens to be signed in
// — and a bearer (email-less) link accepts any verified identity.
// JSON rather than a delimiter: neither the link token nor an OIDC subject has a
// guaranteed alphabet, and a delimiter that appeared inside one of them would let a
// single (token, subject) pair be spelled two ways.
const proofFor = (token: string, subject: string): string => JSON.stringify([token, subject])

/**
 * Turn a pending intent into proof for `subject`, the identity that just signed in.
 * Called from the OIDC callback page, so proof exists only when a sign-in actually
 * completed. No intent ⇒ no-op (an ordinary console sign-in must never mint
 * activation proof). No subject ⇒ no-op: unattributable proof authorizes nothing.
 */
export function promoteActivationProof(subject: string | undefined): void {
  const pending = takeFlowState('activate.pending')
  if (pending && subject) writeFlowState('activate.fresh', proofFor(pending, subject))
}

/**
 * Consume the proof for `token` + `subject`. True only when a sign-in completed for
 * THIS link AND the identity signed in now is the one it completed as — the sole
 * authorization to redeem. Always consumes the proof, so a stale or mismatched one
 * cannot be replayed by a later visit.
 */
export function claimActivationProof(token: string, subject: string | undefined): boolean {
  const claimed = takeFlowState('activate.fresh')
  return subject !== undefined && claimed === proofFor(token, subject)
}
