import { ProtocolError } from '../domain/errors.js'
import { NoConnection } from '../orchestrator/outbound.js'
import { ConnectionClosed } from '../ws/registry.js'

/** Whether the daemon could not be asked, or did not answer; anything else is the Control Plane's to report. */
export const daemonUnreachable = (err: unknown): boolean =>
  err instanceof NoConnection ||
  err instanceof ConnectionClosed ||
  err instanceof ProtocolError ||
  (err instanceof Error && err.message === 'connection closed')
