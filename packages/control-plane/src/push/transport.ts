// The PushTransport port (mobile-push.md §3.3): one provider message to one device, answered in the worker's vocabulary.
import type { PushMessage, PushPlatform, PushProvider } from './model.js'

export interface PushDeviceAddress {
  provider: PushProvider
  platform: PushPlatform
  appId: string
  apnsEnvironment: 'sandbox' | 'production' | null
  /** The opened provider token; never logged. */
  token: string
}

export type PushSendResult =
  | { status: 'sent' }
  /** The token is gone or not this sender's: the device row is deleted. */
  | { status: 'unregistered' }
  /** Throttled or unavailable: retried with backoff, honouring `retryAfterMs`. */
  | { status: 'retry'; retryAfterMs?: number }
  /** The credentials or configuration are wrong: the transport pauses and the row is kept. */
  | { status: 'credentials'; message: string }
  /** The provider refused this one message: it is dropped. */
  | { status: 'rejected'; message: string }

export interface PushTransport {
  readonly provider: PushProvider
  /** Whether a registration for this app may be accepted (§7.1). */
  accepts(appId: string): boolean
  send(device: PushDeviceAddress, message: PushMessage, expiresAt: Date): Promise<PushSendResult>
  /** Release held connections at shutdown. */
  close?(): void
}
